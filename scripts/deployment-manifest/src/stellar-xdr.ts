import { base64 } from '@scure/base';
import { STRKEY_ACCOUNT, STRKEY_CONTRACT, encodeStrkey } from './ids.js';

/**
 * Just enough of the Stellar XDR to read a contract instance ledger entry: its
 * executable and its instance storage. Values come back as tagged objects; only
 * addresses are turned into strkeys.
 */
export type ScVal =
  | { type: 'bool'; value: boolean }
  | { type: 'void' }
  | { type: 'error'; value: [number, number] }
  | { type: 'u32' | 'i32'; value: number }
  | {
      type: 'u64' | 'i64' | 'timepoint' | 'duration' | 'u128' | 'i128' | 'u256' | 'i256';
      value: bigint;
    }
  | { type: 'bytes'; value: Uint8Array }
  | { type: 'string' | 'symbol'; value: string }
  | { type: 'vec'; value: ScVal[] | null }
  | { type: 'map'; value: Array<[ScVal, ScVal]> | null }
  | { type: 'address'; value: string }
  | { type: 'instance'; value: ContractInstance }
  | { type: 'ledgerKeyInstance' }
  | { type: 'ledgerKeyNonce'; value: bigint };

export interface ContractInstance {
  /** `0x`-prefixed wasm hash, or null for a Stellar Asset Contract. */
  wasmHash: string | null;
  storage: Array<[ScVal, ScVal]>;
}

const SCV = [
  'bool',
  'void',
  'error',
  'u32',
  'i32',
  'u64',
  'i64',
  'timepoint',
  'duration',
  'u128',
  'i128',
  'u256',
  'i256',
  'bytes',
  'string',
  'symbol',
  'vec',
  'map',
  'address',
  'instance',
  'ledgerKeyInstance',
  'ledgerKeyNonce',
] as const;

const LEDGER_ENTRY_CONTRACT_DATA = 6;

class Reader {
  private at = 0;
  constructor(private bytes: Uint8Array) {}

  private take(n: number): Uint8Array {
    if (this.at + n > this.bytes.length) throw new Error('XDR ends early');
    const out = this.bytes.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }

  u32(): number {
    const b = this.take(4);
    return ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
  }

  i32(): number {
    return this.u32() | 0;
  }

  bigUnsigned(bytes: number): bigint {
    let v = 0n;
    for (const b of this.take(bytes)) v = (v << 8n) | BigInt(b);
    return v;
  }

  bigSigned(bytes: number): bigint {
    const v = this.bigUnsigned(bytes);
    const top = 1n << BigInt(bytes * 8 - 1);
    return v >= top ? v - (top << 1n) : v;
  }

  fixed(n: number): Uint8Array {
    return this.take(n);
  }

  opaque(): Uint8Array {
    const len = this.u32();
    const out = this.take(len);
    this.take((4 - (len % 4)) % 4);
    return out;
  }

  bool(): boolean {
    const v = this.u32();
    if (v > 1) throw new Error(`bad XDR bool ${v}`);
    return v === 1;
  }

  address(): string {
    const kind = this.u32();
    if (kind === 0) {
      const keyType = this.u32();
      if (keyType !== 0) throw new Error(`unsupported public key type ${keyType}`);
      return encodeStrkey(this.fixed(32), STRKEY_ACCOUNT);
    }
    if (kind === 1) return encodeStrkey(this.fixed(32), STRKEY_CONTRACT);
    throw new Error(`unsupported SCAddress type ${kind}`);
  }

  map(): Array<[ScVal, ScVal]> {
    const n = this.u32();
    const entries: Array<[ScVal, ScVal]> = [];
    for (let i = 0; i < n; i++) entries.push([this.scVal(), this.scVal()]);
    return entries;
  }

  instance(): ContractInstance {
    const executable = this.u32();
    let wasmHash: string | null = null;
    if (executable === 0) wasmHash = `0x${Buffer.from(this.fixed(32)).toString('hex')}`;
    else if (executable !== 1) throw new Error(`unsupported contract executable ${executable}`);
    const storage = this.bool() ? this.map() : [];
    return { wasmHash, storage };
  }

  scVal(): ScVal {
    const tag = this.u32();
    const type = SCV[tag];
    switch (type) {
      case 'bool':
        return { type, value: this.bool() };
      case 'void':
      case 'ledgerKeyInstance':
        return { type };
      case 'error':
        return { type, value: [this.i32(), this.u32()] };
      case 'u32':
        return { type, value: this.u32() };
      case 'i32':
        return { type, value: this.i32() };
      case 'u64':
      case 'timepoint':
      case 'duration':
        return { type, value: this.bigUnsigned(8) };
      case 'i64':
        return { type, value: this.bigSigned(8) };
      case 'ledgerKeyNonce':
        return { type, value: this.bigSigned(8) };
      case 'u128':
        return { type, value: this.bigUnsigned(16) };
      case 'i128':
        return { type, value: this.bigSigned(16) };
      case 'u256':
        return { type, value: this.bigUnsigned(32) };
      case 'i256':
        return { type, value: this.bigSigned(32) };
      case 'bytes':
        return { type, value: this.opaque() };
      case 'string':
      case 'symbol':
        return { type, value: new TextDecoder().decode(this.opaque()) };
      case 'vec': {
        if (!this.bool()) return { type, value: null };
        const n = this.u32();
        const items: ScVal[] = [];
        for (let i = 0; i < n; i++) items.push(this.scVal());
        return { type, value: items };
      }
      case 'map':
        return { type, value: this.bool() ? this.map() : null };
      case 'address':
        return { type, value: this.address() };
      case 'instance':
        return { type, value: this.instance() };
      default:
        throw new Error(`unsupported SCVal type ${tag}`);
    }
  }

  /** LedgerEntryData for a ContractDataEntry: ext, contract, key, durability, val. */
  contractData(): ScVal {
    const entryType = this.u32();
    if (entryType !== LEDGER_ENTRY_CONTRACT_DATA) {
      throw new Error(`expected a contract data entry, got ledger entry type ${entryType}`);
    }
    if (this.u32() !== 0) throw new Error('unsupported contract data extension');
    this.address();
    this.scVal();
    this.u32();
    return this.scVal();
  }
}

/** The executable and instance storage of a contract instance entry (LedgerEntryData XDR, base64). */
export function decodeInstanceEntry(xdrBase64: string): ContractInstance {
  const val = new Reader(base64.decode(xdrBase64)).contractData();
  if (val.type !== 'instance')
    throw new Error(`instance entry holds ${val.type}, not a contract instance`);
  return val.value;
}

/** The name in a `#[contracttype]` enum unit variant key, `Vec[Symbol(name)]`, or null. */
export function variantName(key: ScVal): string | null {
  if (key.type !== 'vec' || key.value?.length !== 1) return null;
  const [symbol] = key.value;
  return symbol.type === 'symbol' ? symbol.value : null;
}

/**
 * A `#[contracttype]` enum unit variant as a storage key: `Vec[Symbol(name)]`.
 * Returns the value stored under it, or undefined.
 */
export function storedUnderVariant(instance: ContractInstance, variant: string): ScVal | undefined {
  return instance.storage.find(([k]) => variantName(k) === variant)?.[1];
}
