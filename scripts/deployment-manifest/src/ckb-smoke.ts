import { ckbHashHex, fromHex } from './hash.js';
import type { Contract, Deployment } from './manifest.js';
import { serializeScript } from './record/ckb.js';

/**
 * Read-only smoke test of the CKB script cells a deployment record points at.
 *
 * For every contract in the record it asks the chain whether the code cell is
 * still live and whether its data still hashes to the recorded artifact hash.
 * It cannot sign or spend: the only RPC methods it will send are the two in
 * READ_ONLY_METHODS, and it holds no key.
 */

/** The only methods the smoke may send. Both read chain state and change nothing. */
export const READ_ONLY_METHODS: ReadonlySet<string> = new Set(['get_block_hash', 'get_live_cell']);

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_ATTEMPTS = 3;

export type FindingKind =
  | 'wrong-network' // the RPC serves a different chain than the record
  | 'missing' // no such cell on the chain
  | 'spent' // the cell existed but has been consumed, so it can no longer be used as a cell dep
  | 'hash-mismatch' // the live cell's data no longer hashes to the recorded artifact hash
  | 'id-mismatch' // the live cell's code hash / type script hash is not the recorded id
  | 'malformed' // the RPC answered, but not with a usable reply
  | 'network'; // no usable reply because of the network or the server

export interface Finding {
  kind: FindingKind;
  /** Record file, JSON pointer and cell, so the failing entry can be found at once. */
  reference: string;
  message: string;
}

export interface SmokeResult {
  findings: Finding[];
  /** Names of the contracts that were checked and matched the chain. */
  passed: string[];
}

export interface RpcOptions {
  timeoutMs?: number;
  attempts?: number;
  fetchImpl?: typeof fetch;
  /** Waits between attempts. Replaced in tests so they do not sleep. */
  sleep?: (ms: number) => Promise<void>;
}

export interface SmokeOptions extends RpcOptions {
  rpcUrl: string;
  /** Path of the record as it should appear in messages, e.g. deployments/ckb/ckb-testnet.json. */
  recordFile: string;
}

/** An RPC call that produced no usable answer, and why. */
export class RpcFailure extends Error {
  constructor(
    readonly kind: 'network' | 'malformed',
    message: string,
  ) {
    super(message);
    this.name = 'RpcFailure';
  }
}

const HEX32 = /^0x[0-9a-f]{64}$/i;
const HEX_BYTES = /^0x(?:[0-9a-f]{2})*$/i;
const HASH_TYPES = ['data', 'data1', 'data2', 'type'] as const;

const malformed = (message: string) => new RpcFailure('malformed', message);

const isAbort = (err: unknown) =>
  err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');

function describeNetworkError(err: unknown, timeoutMs: number): string {
  if (isAbort(err)) return `no reply within ${timeoutMs} ms`;
  const cause = err instanceof Error ? (err as { cause?: { code?: string } }).cause : undefined;
  const message = err instanceof Error ? err.message : String(err);
  return cause?.code ? `${message} (${cause.code})` : message;
}

/**
 * One JSON-RPC call. Every request has a timeout. A network error, a timeout,
 * a 429 or a 5xx is retried a bounded number of times; a reply that arrived but
 * cannot be used is not, because asking again will not change it.
 */
export async function ckbRpc(
  url: string,
  method: string,
  params: unknown,
  options: RpcOptions = {},
): Promise<unknown> {
  if (!READ_ONLY_METHODS.has(method)) {
    throw new Error(`refusing to call ${method}: the CKB smoke only reads chain state`);
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  let lastNetworkError = 'no attempt was made';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await sleep(1000 * 2 ** (attempt - 2));

    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'wraith-ckb-smoke' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      lastNetworkError = describeNetworkError(err, timeoutMs);
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      lastNetworkError = `HTTP ${res.status}`;
      continue;
    }
    if (!res.ok) throw malformed(`HTTP ${res.status} from the RPC`);

    let body: unknown;
    try {
      body = await res.json();
    } catch (err) {
      if (isAbort(err)) {
        lastNetworkError = describeNetworkError(err, timeoutMs);
        continue;
      }
      throw malformed('the reply is not valid JSON');
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw malformed('the reply is not a JSON-RPC object');
    }
    const reply = body as { result?: unknown; error?: unknown };
    if (reply.error !== undefined) {
      throw malformed(`JSON-RPC error: ${JSON.stringify(reply.error).slice(0, 160)}`);
    }
    if (!('result' in reply)) throw malformed('the reply has no "result"');
    return reply.result;
  }
  throw new RpcFailure(
    'network',
    `${method} on ${url} got no usable reply after ${attempts} attempts (${lastNetworkError})`,
  );
}

interface Script {
  code_hash: string;
  hash_type: (typeof HASH_TYPES)[number];
  args: string;
}

interface LiveCell {
  status: 'live' | 'dead' | 'unknown';
  data?: Uint8Array;
  type?: Script | null;
}

function parseScript(value: unknown): Script {
  const script = value as Partial<Script> | null;
  if (
    typeof script !== 'object' ||
    script === null ||
    typeof script.code_hash !== 'string' ||
    !HEX32.test(script.code_hash) ||
    !HASH_TYPES.includes(script.hash_type as Script['hash_type']) ||
    typeof script.args !== 'string' ||
    !HEX_BYTES.test(script.args)
  ) {
    throw malformed("the cell's type script is not a valid script");
  }
  return script as Script;
}

/** Checks a get_live_cell result is what the CKB RPC documents, or says exactly why not. */
export function parseLiveCell(result: unknown): LiveCell {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    throw malformed('get_live_cell returned something that is not an object');
  }
  const { status, cell } = result as { status?: unknown; cell?: unknown };
  if (status !== 'live' && status !== 'dead' && status !== 'unknown') {
    throw malformed(`get_live_cell status is ${JSON.stringify(status)}, not live, dead or unknown`);
  }
  if (status !== 'live') return { status };

  if (typeof cell !== 'object' || cell === null) {
    throw malformed('get_live_cell says the cell is live but returned no cell');
  }
  const { data, output } = cell as { data?: { content?: unknown }; output?: { type?: unknown } };
  if (typeof data?.content !== 'string' || !HEX_BYTES.test(data.content)) {
    throw malformed('the live cell has no valid data.content (expected 0x-prefixed hex bytes)');
  }
  if (typeof output !== 'object' || output === null) {
    throw malformed('the live cell has no output');
  }
  return {
    status,
    data: fromHex(data.content),
    type: output.type === null || output.type === undefined ? null : parseScript(output.type),
  };
}

const outPoint = (c: Contract) => `${c.ckb!.cellDep.txHash}:${c.ckb!.cellDep.index}`;

/** Fails before any request when the record cannot be smoke-tested at all. */
export function assertSmokable(record: Deployment): void {
  if (record.chain !== 'ckb') throw new Error(`record is for chain "${record.chain}", not ckb`);
  if (typeof record.networkId !== 'string' || !HEX32.test(record.networkId)) {
    throw new Error('record has no valid networkId (the genesis block hash)');
  }
  if (!Array.isArray(record.contracts) || record.contracts.length === 0) {
    throw new Error('record has no contracts to check');
  }
  record.contracts.forEach((c, i) => {
    const dep = c.ckb?.cellDep;
    if (
      !dep ||
      typeof dep.txHash !== 'string' ||
      !HEX32.test(dep.txHash) ||
      !Number.isInteger(dep.index) ||
      dep.index < 0
    ) {
      throw new Error(`contracts[${i}] ("${c.name}") has no valid ckb.cellDep`);
    }
    if (!HASH_TYPES.includes(c.ckb!.hashType)) {
      throw new Error(`contracts[${i}] ("${c.name}") has an unknown ckb.hashType`);
    }
  });
}

export async function smokeCkbRecord(
  record: Deployment,
  options: SmokeOptions,
): Promise<SmokeResult> {
  assertSmokable(record);
  const findings: Finding[] = [];
  const passed: string[] = [];
  const networkRef = `${options.recordFile}#/networkId`;
  const failure = (err: unknown, reference: string, what: string): Finding => {
    if (!(err instanceof RpcFailure)) throw err;
    return {
      kind: err.kind,
      reference,
      message:
        err.kind === 'network'
          ? `${what}: ${err.message}. This is a network or server problem, not a problem with the record.`
          : `${what}: the RPC answered with something unusable: ${err.message}.`,
    };
  };

  // Everything below is meaningless against the wrong chain, so check that first.
  try {
    const genesis = await ckbRpc(options.rpcUrl, 'get_block_hash', ['0x0'], options);
    if (typeof genesis !== 'string' || !HEX32.test(genesis)) {
      throw malformed(`get_block_hash returned ${JSON.stringify(genesis)}, not a block hash`);
    }
    if (genesis.toLowerCase() !== record.networkId.toLowerCase()) {
      findings.push({
        kind: 'wrong-network',
        reference: networkRef,
        message: `the RPC at ${options.rpcUrl} serves genesis ${genesis.toLowerCase()}, but the record is for ${record.networkId}. No cell was checked.`,
      });
    }
  } catch (err) {
    findings.push(failure(err, networkRef, 'could not read the genesis block hash'));
  }
  if (findings.length) return { findings, passed };

  for (const [i, contract] of record.contracts.entries()) {
    const reference = `${options.recordFile}#/contracts/${i}`;
    const label = `"${contract.name}" (cell ${outPoint(contract)})`;
    const dep = contract.ckb!.cellDep;
    let cell: LiveCell;
    try {
      const result = await ckbRpc(
        options.rpcUrl,
        'get_live_cell',
        [{ tx_hash: dep.txHash, index: `0x${dep.index.toString(16)}` }, true],
        options,
      );
      cell = parseLiveCell(result);
    } catch (err) {
      const finding = failure(err, reference, `${label}: get_live_cell failed`);
      findings.push(finding);
      if (finding.kind === 'network') {
        const left = record.contracts.length - i - 1;
        if (left > 0) {
          findings.push({
            kind: 'network',
            reference: options.recordFile,
            message: `${left} further cell(s) were not checked because the RPC is unreachable.`,
          });
        }
        break;
      }
      continue;
    }

    if (cell.status === 'unknown') {
      findings.push({
        kind: 'missing',
        reference,
        message: `${label} is not on the chain: the RPC reports it as unknown. The record points at a code cell that does not exist on this network.`,
      });
      continue;
    }
    if (cell.status === 'dead') {
      findings.push({
        kind: 'spent',
        reference,
        message: `${label} has been spent, so it can no longer be used as a cell dep. The record is stale or the cell was consumed.`,
      });
      continue;
    }

    const dataHash = ckbHashHex(cell.data!);
    if (dataHash !== contract.artifactHash.value.toLowerCase()) {
      findings.push({
        kind: 'hash-mismatch',
        reference,
        message: `${label} is live but its data hashes to ${dataHash}; the record has ${contract.artifactHash.value}. The deployed code is not the recorded artifact.`,
      });
      continue;
    }

    let liveId: string;
    try {
      if (contract.ckb!.hashType === 'type') {
        if (!cell.type)
          throw malformed('the cell has no type script, but the record uses hashType "type"');
        liveId = ckbHashHex(serializeScript(cell.type));
      } else {
        liveId = dataHash;
      }
    } catch (err) {
      findings.push(failure(err, reference, `${label}: could not derive the script id`));
      continue;
    }
    if (liveId !== contract.id.toLowerCase()) {
      findings.push({
        kind: 'id-mismatch',
        reference,
        message: `${label} is live and its data matches, but its script id is ${liveId}; the record has ${contract.id}.`,
      });
      continue;
    }
    passed.push(contract.name);
  }
  return { findings, passed };
}

/**
 * Exit status for a set of findings, most serious first:
 *   0  every cell is live and matches its record
 *   1  the record disagrees with the chain (wrong network, missing, spent, stale or different hash)
 *   3  the RPC answered with something unusable
 *   2  no usable reply because of the network or the server
 */
export function exitCodeFor(findings: Finding[]): number {
  if (findings.length === 0) return 0;
  const kinds = new Set(findings.map((f) => f.kind));
  if (
    ['wrong-network', 'missing', 'spent', 'hash-mismatch', 'id-mismatch'].some((k) =>
      kinds.has(k as FindingKind),
    )
  ) {
    return 1;
  }
  return kinds.has('malformed') ? 3 : 2;
}
