import { base64 } from '@scure/base';
import { sha256Hex } from '../hash.js';
import type { Contract } from '../manifest.js';
import { UPGRADEABLE_LOADER } from '../solana-address.js';
import { isoFromSeconds, jsonRpc } from './rpc.js';

interface ParsedAccount<T> {
  value: { owner: string; data: { parsed: { info: T } } } | null;
}

export const solanaNetworkId = (rpc: string) => jsonRpc<string>(rpc, 'getGenesisHash', []);

/**
 * The program ELF as `solana-verify get-program-hash` hashes it: trailing zero
 * padding removed. The loader pads the ProgramData account to its allocated size,
 * so the same ELF reads back with however many zeros the deployment reserved.
 */
export function normalizeProgramElf(raw: Uint8Array): Uint8Array {
  let end = raw.length;
  while (end > 0 && raw[end - 1] === 0) end--;
  return raw.subarray(0, end);
}

export interface ProgramAccount {
  programData: string;
  slot: number;
  authority: string | null;
  /** The ProgramData account's ELF bytes, as stored (zero-padded). */
  elf: Uint8Array;
}

/** Read an upgradeable program and its ProgramData account. */
export async function readProgramAccount(rpc: string, programId: string): Promise<ProgramAccount> {
  const program = await jsonRpc<ParsedAccount<{ programData: string }>>(rpc, 'getAccountInfo', [
    programId,
    { encoding: 'jsonParsed' },
  ]);
  if (!program.value) throw new Error(`program ${programId} not found`);
  if (program.value.owner !== UPGRADEABLE_LOADER) {
    throw new Error(`${programId} is not owned by the upgradeable BPF loader`);
  }
  const programData = program.value.data.parsed.info.programData;
  const data = await jsonRpc<
    ParsedAccount<{ slot: number; authority: string | null; data: [string, string] }>
  >(rpc, 'getAccountInfo', [programData, { encoding: 'jsonParsed' }]);
  if (!data.value) throw new Error(`program data ${programData} not found`);
  const info = data.value.data.parsed.info;
  return {
    programData,
    slot: info.slot,
    authority: info.authority ?? null,
    elf: base64.decode(info.data[0]),
  };
}

export async function recordSolanaProgram(
  rpc: string,
  name: string,
  programId: string,
): Promise<Omit<Contract, 'version' | 'sourceCommit'>> {
  let account: ProgramAccount;
  try {
    account = await readProgramAccount(rpc, programId);
  } catch (err) {
    throw new Error(`${name}: ${(err as Error).message}`);
  }
  const blockTime = await jsonRpc<number | null>(rpc, 'getBlockTime', [account.slot]).catch(
    () => null,
  );

  return {
    name,
    id: programId,
    artifactHash: { algorithm: 'sha256', value: sha256Hex(normalizeProgramElf(account.elf)) },
    deployment: {
      height: account.slot,
      txHash: null,
      deployer: account.authority,
      timestamp: blockTime === null ? null : isoFromSeconds(blockTime),
    },
    solana: { programData: account.programData, upgradeAuthority: account.authority },
  };
}
