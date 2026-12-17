import { base58 } from '@scure/base';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';

export const UPGRADEABLE_LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';

const P = 2n ** 255n - 19n;
const mod = (a: bigint) => ((a % P) + P) % P;

function pow(base: bigint, exp: bigint): bigint {
  let result = 1n;
  let b = mod(base);
  for (let e = exp; e > 0n; e >>= 1n) {
    if (e & 1n) result = (result * b) % P;
    b = (b * b) % P;
  }
  return result;
}

const inv = (a: bigint) => pow(a, P - 2n);
const D = mod(-121665n * inv(121666n));

/**
 * Whether 32 bytes decompress to an ed25519 point, as curve25519-dalek's
 * `CompressedEdwardsY::decompress` decides it (the check Solana uses to reject
 * a program-derived address). y is read little-endian without the sign bit and
 * is a valid coordinate when (y² - 1) / (d·y² + 1) is a square mod p.
 */
export function isOnCurve(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) throw new Error(`expected 32 bytes, got ${bytes.length}`);
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
  const yy = mod(y * y);
  const x2 = mod((yy - 1n) * inv(mod(D * yy + 1n)));
  return x2 === 0n || pow(x2, (P - 1n) / 2n) === 1n;
}

const PDA_MARKER = utf8ToBytes('ProgramDerivedAddress');

/** `Pubkey::find_program_address`: the first bump, from 255 down, whose address is off the curve. */
export function findProgramAddress(seeds: Uint8Array[], programId: string): string {
  const program = base58.decode(programId);
  for (let bump = 255; bump >= 0; bump--) {
    const parts = [...seeds, Uint8Array.of(bump), program, PDA_MARKER];
    const buf = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      buf.set(p, at);
      at += p.length;
    }
    const candidate = sha256(buf);
    if (!isOnCurve(candidate)) return base58.encode(candidate);
  }
  throw new Error(`no program address found for ${programId}`);
}

/** The ProgramData account the upgradeable loader keeps a program's ELF in. */
export const programDataAddress = (programId: string) =>
  findProgramAddress([base58.decode(programId)], UPGRADEABLE_LOADER);
