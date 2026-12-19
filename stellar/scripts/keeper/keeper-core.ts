/**
 * Wraith Names TTL keeper - core logic.
 *
 * Everything that touches the network goes through the `KeeperRpc` interface so
 * the flow can be tested deterministically with a fake RPC (see keeper.test.ts).
 *
 * The keeper fails closed: if names cannot be enumerated, a TTL cannot be read,
 * or an extend transaction cannot be submitted, `runKeeper` throws a
 * `KeeperError` and the CLI exits nonzero. It never reports success for work it
 * did not do.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';

export const MAX_BULK_RENEW_BATCH_SIZE = 20; // Matches BULK_LIMIT in stellar/wraith-names/src/lib.rs
export const DEFAULT_BATCH_SIZE = MAX_BULK_RENEW_BATCH_SIZE;
export const DEFAULT_THRESHOLD_LEDGERS = 17_280; // ~1 day at 5s/ledger
export const DEFAULT_EXTEND_TO_LEDGERS = 518_400; // ~30 days at 5s/ledger
export const BASE_TX_FEE_STROOPS = 100; // 0.00001 XLM per Stellar transaction
export const ESTIMATED_RESOURCE_FEE_PER_NAME_STROOPS = 200; // 0.00002 XLM per name extended
export const STROOPS_PER_XLM = 10_000_000;
export const LEDGERS_PER_YEAR = 6_307_200; // 365 * 86,400 / 5s per ledger

export class KeeperError extends Error {
  constructor(
    public readonly stage: 'config' | 'enumeration' | 'ttl-read' | 'submission',
    message: string,
    public readonly report?: KeeperReport,
  ) {
    super(message);
    this.name = 'KeeperError';
  }
}

export class RpcSubmissionError extends Error {
  constructor(
    message: string,
    /** True only when sendTransaction accepted the transaction onto the network. */
    public readonly submitted: boolean,
    public readonly txHash?: string,
  ) {
    super(message);
    this.name = 'RpcSubmissionError';
  }
}

/**
 * A contract event, already decoded from XDR to plain values.
 *
 * `register`, `update` and `release` carry the plaintext name. `bulk` is the aggregate
 * `bulk_reg` event of `bulk_register`, which carries only sha256 name hashes (hex).
 */
export type DecodedEvent =
  | { ledger: number; kind: 'register' | 'update' | 'release'; name: string }
  | { ledger: number; kind: 'bulk'; hashes: string[] };

export interface EventPage {
  events: DecodedEvent[];
  /** Opaque cursor for the next page, or undefined when exhausted. */
  cursor?: string;
  /** Oldest ledger the RPC still serves events for. */
  oldestLedger: number;
  latestLedger: number;
}

export interface KeeperRpc {
  getLatestLedger(): Promise<number>;
  /** Page through register/update/release events from `startLedger`. */
  getNameEvents(startLedger: number, cursor?: string): Promise<EventPage>;
  /** liveUntilLedgerSeq of the persistent Name(hash) entry, or null if no live entry. */
  getNameLiveUntil(nameHash: string): Promise<number | null>;
  /**
   * Submit extend_name_ttl(name, extendTo) and wait for it to land. Returns the tx hash.
   * `extendTo` is a TTL in ledgers counted from the current ledger (not a ledger sequence).
   */
  extendName(name: string, extendTo: number): Promise<string>;
  /**
   * Optional bounded atomic batch renewal via `bulk_renew(names, extendTo)`.
   * Contract enforces `names.length <= MAX_BULK_RENEW_BATCH_SIZE` (20) and reverts
   * the entire batch if any name is missing or retired.
   */
  bulkRenew?(names: string[], extendTo: number): Promise<string>;
}

export interface KeeperOptions {
  /** Extend names whose remaining TTL (ledgers) is below this. */
  threshold: number;
  /** TTL, in ledgers from now, to extend to (relative, not an absolute ledger). */
  extendTo: number;
  dryRun: boolean;
  /** Maximum names per `bulk_renew` transaction (1..MAX_BULK_RENEW_BATCH_SIZE). Defaults to 20. */
  batchSize?: number;
  /** First ledger to read events from (e.g. the contract deployment ledger). */
  startLedger?: number;
  /** Names from an off-chain index (e.g. the indexer), merged with events. */
  indexedNames?: string[];
}

export interface NameStatus {
  name: string;
  liveUntil: number;
  remaining: number;
  atRisk: boolean;
}

export interface NameExtensionOutcome {
  name: string;
  status: 'extended' | 'failed';
  mode: 'bulk' | 'single';
  txHash?: string;
  error?: string;
}

export interface KeeperReport {
  latestLedger: number;
  total: number;
  atRisk: number;
  batchSize: number;
  effectiveBatchSize: number;
  transactionsAttempted: number;
  transactionsSubmitted: number;
  transactionsSucceeded: number;
  operationsAttempted: number;
  operationsSucceeded: number;
  extended: { name: string; txHash: string }[];
  failed: { name: string; error: string }[];
  outcomes: NameExtensionOutcome[];
  dryRun: boolean;
}

export interface CostEstimateInput {
  namesCount: number;
  batchSize?: number;
  threshold?: number;
  extendTo?: number;
  baseTxFeeStroops?: number;
  resourceFeePerNameStroops?: number;
}

export interface CostEstimate {
  namesCount: number;
  batchSize: number;
  transactionsPerCycle: number;
  bulkTransactionsPerCycle: number;
  singleTransactionsPerCycle: number;
  operationsPerCycle: number;
  cycleIntervalLedgers: number;
  cyclesPerYear: number;
  txFeeStroopsPerCycle: number;
  resourceFeeStroopsPerCycle: number;
  totalStroopsPerCycle: number;
  totalXlmPerCycle: number;
  costPerNamePerCycleXlm: number;
  annualTotalXlm: number;
  annualCostPerNameXlm: number;
}

export function estimateKeeperCost(input: CostEstimateInput): CostEstimate {
  const {
    namesCount,
    batchSize = DEFAULT_BATCH_SIZE,
    threshold = DEFAULT_THRESHOLD_LEDGERS,
    extendTo = DEFAULT_EXTEND_TO_LEDGERS,
    baseTxFeeStroops = BASE_TX_FEE_STROOPS,
    resourceFeePerNameStroops = ESTIMATED_RESOURCE_FEE_PER_NAME_STROOPS,
  } = input;

  if (!Number.isInteger(namesCount) || namesCount < 0) {
    throw new KeeperError('config', `namesCount must be a non-negative integer, got ${namesCount}`);
  }
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BULK_RENEW_BATCH_SIZE) {
    throw new KeeperError(
      'config',
      `batch-size must be an integer between 1 and ${MAX_BULK_RENEW_BATCH_SIZE}, got ${batchSize}`,
    );
  }
  if (!Number.isInteger(threshold) || threshold <= 0) {
    throw new KeeperError('config', `threshold must be a positive integer, got ${threshold}`);
  }
  if (!Number.isInteger(extendTo) || extendTo <= threshold) {
    throw new KeeperError(
      'config',
      `extend-to (${extendTo}) must be an integer greater than threshold (${threshold})`,
    );
  }
  if (!Number.isFinite(baseTxFeeStroops) || baseTxFeeStroops < 0) {
    throw new KeeperError('config', `baseTxFeeStroops must be a non-negative finite number, got ${baseTxFeeStroops}`);
  }
  if (!Number.isFinite(resourceFeePerNameStroops) || resourceFeePerNameStroops < 0) {
    throw new KeeperError(
      'config',
      `resourceFeePerNameStroops must be a non-negative finite number, got ${resourceFeePerNameStroops}`,
    );
  }

  const transactionsPerCycle = namesCount === 0 ? 0 : Math.ceil(namesCount / batchSize);
  const bulkTransactionsPerCycle =
    batchSize === 1
      ? 0
      : Math.floor(namesCount / batchSize) + (namesCount % batchSize > 1 ? 1 : 0);
  const singleTransactionsPerCycle = transactionsPerCycle - bulkTransactionsPerCycle;
  const operationsPerCycle = namesCount;
  const txFeeStroopsPerCycle = transactionsPerCycle * baseTxFeeStroops;
  const resourceFeeStroopsPerCycle = operationsPerCycle * resourceFeePerNameStroops;
  const totalStroopsPerCycle = txFeeStroopsPerCycle + resourceFeeStroopsPerCycle;
  const totalXlmPerCycle = totalStroopsPerCycle / STROOPS_PER_XLM;
  const costPerNamePerCycleXlm = namesCount === 0 ? 0 : totalXlmPerCycle / namesCount;
  const cycleIntervalLedgers = extendTo - threshold;
  const cyclesPerYear = LEDGERS_PER_YEAR / cycleIntervalLedgers;
  const annualTotalXlm = totalXlmPerCycle * cyclesPerYear;
  const annualCostPerNameXlm = namesCount === 0 ? 0 : annualTotalXlm / namesCount;

  return {
    namesCount,
    batchSize,
    transactionsPerCycle,
    bulkTransactionsPerCycle,
    singleTransactionsPerCycle,
    operationsPerCycle,
    cycleIntervalLedgers,
    cyclesPerYear,
    txFeeStroopsPerCycle,
    resourceFeeStroopsPerCycle,
    totalStroopsPerCycle,
    totalXlmPerCycle,
    costPerNamePerCycleXlm,
    annualTotalXlm,
    annualCostPerNameXlm,
  };
}

export function nameHash(name: string): string {
  return createHash('sha256').update(Buffer.from(name, 'utf8')).digest('hex');
}

export function validateOptions(o: KeeperOptions): void {
  if (!Number.isInteger(o.threshold) || o.threshold <= 0) {
    throw new KeeperError('config', `threshold must be a positive integer, got ${o.threshold}`);
  }
  if (!Number.isInteger(o.extendTo) || o.extendTo <= o.threshold) {
    throw new KeeperError(
      'config',
      `extend-to (${o.extendTo}) must be an integer greater than threshold (${o.threshold})`,
    );
  }
  if (
    o.batchSize !== undefined &&
    (!Number.isInteger(o.batchSize) || o.batchSize < 1 || o.batchSize > MAX_BULK_RENEW_BATCH_SIZE)
  ) {
    throw new KeeperError(
      'config',
      `batch-size must be an integer between 1 and ${MAX_BULK_RENEW_BATCH_SIZE}, got ${o.batchSize}`,
    );
  }
  if (o.startLedger !== undefined && (!Number.isInteger(o.startLedger) || o.startLedger < 0)) {
    throw new KeeperError('config', `start-ledger must be a non-negative integer, got ${o.startLedger}`);
  }
  if (o.startLedger === undefined && !(o.indexedNames && o.indexedNames.length > 0)) {
    throw new KeeperError(
      'config',
      'no name source configured: pass --start-ledger (event scan) and/or --index-file',
    );
  }
}

/**
 * Build the set of live names. Events are replayed in order (register/update add,
 * release removes); indexed names are merged in afterwards. If the event scan was
 * requested but the RPC no longer holds events back to `startLedger`, the history
 * is incomplete and we refuse to continue rather than silently skip names.
 *
 * `bulk_register` publishes a per-name `register` event for every name and then one
 * aggregate `bulk_reg` event with only the name hashes. The aggregate is used as a
 * cross-check: every hash it lists must be matched by a name learned from events or
 * the index, otherwise a name exists that this run cannot extend (extend_name_ttl takes
 * the name, not its hash), so the run fails instead of reporting success.
 */
export async function enumerateNames(rpc: KeeperRpc, o: KeeperOptions): Promise<string[]> {
  const names = new Set<string>();
  const bulkHashes = new Set<string>();

  if (o.startLedger !== undefined) {
    let cursor: string | undefined;
    let first = true;
    try {
      do {
        const page = await rpc.getNameEvents(o.startLedger, cursor);
        if (first && page.oldestLedger > o.startLedger) {
          throw new KeeperError(
            'enumeration',
            `RPC event history starts at ledger ${page.oldestLedger}, after --start-ledger ${o.startLedger}; ` +
              'names registered earlier cannot be discovered from events. Supply --index-file or a longer-retention RPC.',
          );
        }
        first = false;
        for (const ev of page.events) {
          if (ev.kind === 'bulk') {
            for (const h of ev.hashes) bulkHashes.add(h);
          } else if (ev.kind === 'release') {
            names.delete(ev.name);
            bulkHashes.delete(nameHash(ev.name));
          } else {
            names.add(ev.name);
          }
        }
        cursor = page.cursor;
      } while (cursor);
    } catch (e) {
      if (e instanceof KeeperError) throw e;
      throw new KeeperError('enumeration', `event enumeration failed: ${(e as Error).message}`);
    }
  }

  for (const n of o.indexedNames ?? []) names.add(n);

  const known = new Set([...names].map(nameHash));
  const unresolved = [...bulkHashes].filter((h) => !known.has(h)).sort();
  if (unresolved.length > 0) {
    const shown = unresolved.slice(0, 5).join(', ');
    throw new KeeperError(
      'enumeration',
      `${unresolved.length} name hash(es) from bulk_register events have no known name (${shown}` +
        `${unresolved.length > 5 ? ', ...' : ''}); extend_name_ttl needs the name itself. ` +
        'Supply an --index-file that lists them.',
    );
  }

  return [...names].sort();
}

export async function readStatuses(
  rpc: KeeperRpc,
  names: string[],
  latestLedger: number,
  threshold: number,
): Promise<NameStatus[]> {
  const out: NameStatus[] = [];
  const unreadable: string[] = [];
  for (const name of names) {
    let liveUntil: number | null;
    try {
      liveUntil = await rpc.getNameLiveUntil(nameHash(name));
    } catch (e) {
      throw new KeeperError('ttl-read', `TTL read failed for "${name}": ${(e as Error).message}`);
    }
    if (liveUntil === null) {
      unreadable.push(name);
      continue;
    }
    const remaining = liveUntil - latestLedger;
    out.push({ name, liveUntil, remaining, atRisk: remaining < threshold });
  }
  if (unreadable.length > 0) {
    throw new KeeperError(
      'ttl-read',
      `no live ledger entry for ${unreadable.length} name(s): ${unreadable.join(', ')} ` +
        '(released, expired or archived - restore or remove from the index before re-running)',
    );
  }
  return out;
}

export async function runKeeper(
  rpc: KeeperRpc,
  o: KeeperOptions,
  log: (msg: string) => void = () => {},
): Promise<KeeperReport> {
  validateOptions(o);

  let latestLedger: number;
  try {
    latestLedger = await rpc.getLatestLedger();
  } catch (e) {
    throw new KeeperError('enumeration', `could not read latest ledger: ${(e as Error).message}`);
  }
  log(`latest ledger ${latestLedger}`);

  const names = await enumerateNames(rpc, o);
  log(`found ${names.length} registered name(s)`);

  const statuses = await readStatuses(rpc, names, latestLedger, o.threshold);
  const risky = statuses.filter((s) => s.atRisk);
  log(`${risky.length}/${statuses.length} below threshold ${o.threshold}`);

  const requestedBatchSize = o.batchSize ?? DEFAULT_BATCH_SIZE;
  const canBulk = requestedBatchSize > 1 && typeof rpc.bulkRenew === 'function';
  const effectiveBatchSize = canBulk ? requestedBatchSize : 1;

  const report: KeeperReport = {
    latestLedger,
    total: statuses.length,
    atRisk: risky.length,
    batchSize: requestedBatchSize,
    effectiveBatchSize,
    transactionsAttempted: 0,
    transactionsSubmitted: 0,
    transactionsSucceeded: 0,
    operationsAttempted: 0,
    operationsSucceeded: 0,
    extended: [],
    failed: [],
    outcomes: [],
    dryRun: o.dryRun,
  };

  // The contract takes a relative TTL, so pass extendTo as is. Adding latestLedger here
  // would count the current ledger twice and extend far past the requested window.
  const liveUntilAfter = latestLedger + o.extendTo;
  if (o.dryRun) {
    for (const s of risky) {
      log(
        `[dry-run] would extend "${s.name}" (remaining ${s.remaining}) by ${o.extendTo} ledgers, live until ~ledger ${liveUntilAfter}`,
      );
    }
    const plan = estimateKeeperCost({
      namesCount: risky.length,
      batchSize: effectiveBatchSize,
      threshold: o.threshold,
      extendTo: o.extendTo,
    });
    log(
      `[dry-run] planned: ${plan.transactionsPerCycle} tx(s) (${plan.bulkTransactionsPerCycle} bulk_renew, ${plan.singleTransactionsPerCycle} extend_name_ttl) for ${risky.length} at-risk name(s)`,
    );
    return report;
  }

  for (let i = 0; i < risky.length; i += effectiveBatchSize) {
    const chunk = risky.slice(i, i + effectiveBatchSize);
    if (canBulk && chunk.length > 1) {
      const chunkNames = chunk.map((s) => s.name);
      report.transactionsAttempted += 1;
      report.operationsAttempted += chunk.length;
      try {
        const txHash = await rpc.bulkRenew!(chunkNames, o.extendTo);
        report.transactionsSubmitted += 1;
        report.transactionsSucceeded += 1;
        report.operationsSucceeded += chunk.length;
        for (const s of chunk) {
          report.extended.push({ name: s.name, txHash });
          report.outcomes.push({ name: s.name, status: 'extended', mode: 'bulk', txHash });
        }
        log(
          `bulk-extended ${chunk.length} name(s) (${chunkNames.join(', ')}) by ${o.extendTo} ledgers, live until ~ledger ${liveUntilAfter} (tx ${txHash})`,
        );
      } catch (e) {
        const msg = (e as Error).message;
        if (e instanceof RpcSubmissionError && e.submitted) {
          report.transactionsSubmitted += 1;
        }
        // bulk_renew is atomic on-chain: a reverted batch extends zero names in the chunk.
        for (const s of chunk) {
          report.failed.push({ name: s.name, error: msg });
          report.outcomes.push({ name: s.name, status: 'failed', mode: 'bulk', error: msg });
        }
        throw new KeeperError(
          'submission',
          `bulk_renew failed for ${chunk.length} name(s) (${chunkNames.join(', ')}) after ${report.extended.length} successful extension(s) in ${report.transactionsSucceeded} transaction(s): ${msg}`,
          report,
        );
      }
    } else {
      for (const s of chunk) {
        report.transactionsAttempted += 1;
        report.operationsAttempted += 1;
        try {
          const txHash = await rpc.extendName(s.name, o.extendTo);
          report.transactionsSubmitted += 1;
          report.transactionsSucceeded += 1;
          report.operationsSucceeded += 1;
          report.extended.push({ name: s.name, txHash });
          report.outcomes.push({ name: s.name, status: 'extended', mode: 'single', txHash });
          log(`extended "${s.name}" by ${o.extendTo} ledgers, live until ~ledger ${liveUntilAfter} (tx ${txHash})`);
        } catch (e) {
          const msg = (e as Error).message;
          if (e instanceof RpcSubmissionError && e.submitted) {
            report.transactionsSubmitted += 1;
          }
          report.failed.push({ name: s.name, error: msg });
          report.outcomes.push({ name: s.name, status: 'failed', mode: 'single', error: msg });
          throw new KeeperError(
            'submission',
            `extend_name_ttl failed for "${s.name}" after ${report.extended.length} successful extension(s): ${msg}`,
            report,
          );
        }
      }
    }
  }
  return report;
}

export function loadIndexFile(path: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(path, 'utf8'));
  } catch (e) {
    throw new KeeperError('enumeration', `cannot read index file ${path}: ${(e as Error).message}`);
  }
  if (!Array.isArray(parsed) || !parsed.every((n) => typeof n === 'string')) {
    throw new KeeperError('enumeration', `index file ${path} must be a JSON array of name strings`);
  }
  return parsed;
}
