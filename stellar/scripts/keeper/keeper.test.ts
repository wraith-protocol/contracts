import { describe, it, expect, vi } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  DecodedEvent,
  EventPage,
  KeeperError,
  KeeperRpc,
  MAX_BULK_RENEW_BATCH_SIZE,
  RpcSubmissionError,
  estimateKeeperCost,
  loadIndexFile,
  nameHash,
  runKeeper,
} from './keeper-core';
import { SorobanKeeperRpc } from './keeper-rpc';

const LATEST = 1_000_000;

/** Deterministic in-memory RPC. Entries map name -> liveUntil (absent = no live entry). */
function fakeRpc(opts: {
  pages?: EventPage[];
  liveUntil?: Record<string, number>;
  oldestLedger?: number;
  failTtlFor?: string;
  failExtendFor?: string;
  failBulkOnName?: string;
  supportBulk?: boolean;
  failEvents?: boolean;
  failLatest?: boolean;
}) {
  const extendCalls: { name: string; to: number }[] = [];
  const bulkCalls: { names: string[]; to: number }[] = [];
  let bulkSeq = 0;
  // Mutable so the fake can model the contract: extend_name_ttl(name, to) takes a TTL
  // relative to the current ledger and tops the entry up to LATEST + to.
  const ttlByHash = new Map(
    Object.entries(opts.liveUntil ?? {}).map(([n, v]) => [nameHash(n), v] as const),
  );
  const pages = opts.pages ?? [];
  let pageIdx = 0;
  const rpc: KeeperRpc = {
    getLatestLedger: async () => {
      if (opts.failLatest) throw new Error('rpc down');
      return LATEST;
    },
    getNameEvents: async () => {
      if (opts.failEvents) throw new Error('getEvents unavailable');
      const p = pages[pageIdx++] ?? { events: [], oldestLedger: 0, latestLedger: LATEST };
      return { ...p, oldestLedger: opts.oldestLedger ?? p.oldestLedger };
    },
    getNameLiveUntil: async (h) => {
      if (opts.failTtlFor && nameHash(opts.failTtlFor) === h) throw new Error('getLedgerEntries 503');
      return ttlByHash.has(h) ? (ttlByHash.get(h) as number) : null;
    },
    extendName: async (name, to) => {
      if (opts.failExtendFor === name) throw new RpcSubmissionError('tx failed', true);
      extendCalls.push({ name, to });
      const h = nameHash(name);
      const current = ttlByHash.get(h) ?? 0;
      if (current - LATEST < to) ttlByHash.set(h, LATEST + to);
      return `tx-${name}`;
    },
    ...(opts.supportBulk
      ? {
          bulkRenew: async (names: string[], to: number) => {
            if (names.length > MAX_BULK_RENEW_BATCH_SIZE) {
              throw new RpcSubmissionError('BulkLimitExceeded', false);
            }
            bulkCalls.push({ names: [...names], to });
            if (opts.failBulkOnName && names.includes(opts.failBulkOnName)) {
              // Contract bulk_renew is atomic: zero names in the batch are mutated on revert.
              throw new RpcSubmissionError(`bulk tx failed on ${opts.failBulkOnName}`, true);
            }
            bulkSeq += 1;
            for (const name of names) {
              const h = nameHash(name);
              const current = ttlByHash.get(h) ?? 0;
              if (current - LATEST < to) ttlByHash.set(h, LATEST + to);
            }
            return `tx-bulk-${bulkSeq}`;
          },
        }
      : {}),
  };
  return { rpc, extendCalls, bulkCalls, liveUntilOf: (n: string) => ttlByHash.get(nameHash(n)) };
}

const ev = (kind: 'register' | 'update' | 'release', name: string): DecodedEvent => ({ ledger: 10, kind, name });
const page = (events: DecodedEvent[], cursor?: string): EventPage => ({
  events,
  cursor,
  oldestLedger: 0,
  latestLedger: LATEST,
});
const base = { threshold: 1000, extendTo: 500_000, dryRun: false, startLedger: 1 };

describe('enumeration', () => {
  it('replays register/update/release events across pages', async () => {
    const { rpc } = fakeRpc({
      pages: [
        page([ev('register', 'alice'), ev('register', 'bob')], 'c1'),
        page([ev('release', 'bob'), ev('update', 'alice'), ev('register', 'carol')]),
      ],
      liveUntil: { alice: LATEST + 10, carol: LATEST + 10 },
    });
    const report = await runKeeper(rpc, { ...base, dryRun: true });
    expect(report.total).toBe(2);
  });

  it('merges an index file with events and de-duplicates', async () => {
    const { rpc } = fakeRpc({
      pages: [page([ev('register', 'alice')])],
      liveUntil: { alice: LATEST + 10, dave: LATEST + 10 },
    });
    const report = await runKeeper(rpc, { ...base, dryRun: true, indexedNames: ['alice', 'dave'] });
    expect(report.total).toBe(2);
  });

  it('works from an index file alone', async () => {
    const { rpc } = fakeRpc({ liveUntil: { dave: LATEST + 10 } });
    const report = await runKeeper(rpc, {
      threshold: 1000,
      extendTo: 500_000,
      dryRun: true,
      indexedNames: ['dave'],
    });
    expect(report.total).toBe(1);
  });

  it('fails closed when event history is truncated before --start-ledger', async () => {
    const { rpc } = fakeRpc({ pages: [page([ev('register', 'alice')])], oldestLedger: 500 });
    await expect(runKeeper(rpc, { ...base, startLedger: 100 })).rejects.toMatchObject({
      stage: 'enumeration',
    });
  });

  it('fails closed when the events RPC is unavailable', async () => {
    const { rpc, extendCalls } = fakeRpc({ failEvents: true });
    await expect(runKeeper(rpc, base)).rejects.toMatchObject({ stage: 'enumeration' });
    expect(extendCalls).toHaveLength(0);
  });

  it('fails closed when the latest ledger cannot be read', async () => {
    const { rpc } = fakeRpc({ failLatest: true });
    await expect(runKeeper(rpc, base)).rejects.toMatchObject({ stage: 'enumeration' });
  });

  it('refuses to run with no name source configured', async () => {
    const { rpc } = fakeRpc({});
    await expect(
      runKeeper(rpc, { threshold: 1000, extendTo: 500_000, dryRun: true }),
    ).rejects.toMatchObject({ stage: 'config' });
  });
});

describe('ttl reads and extension', () => {
  it('extends only names below the threshold, passing extendTo as a relative TTL', async () => {
    const { rpc, extendCalls } = fakeRpc({
      pages: [page([ev('register', 'alice'), ev('register', 'bob'), ev('register', 'carol')])],
      liveUntil: { alice: LATEST + 500, bob: LATEST + 5000, carol: LATEST + 999 },
    });
    const report = await runKeeper(rpc, base);
    expect(extendCalls).toEqual([
      { name: 'alice', to: 500_000 },
      { name: 'carol', to: 500_000 },
    ]);
    expect(report.atRisk).toBe(2);
    expect(report.extended.map((e) => e.txHash)).toEqual(['tx-alice', 'tx-carol']);
  });

  it('the resulting liveUntil is latest + extendTo, not latest counted twice', async () => {
    const { rpc, extendCalls, liveUntilOf } = fakeRpc({
      pages: [page([ev('register', 'alice')])],
      liveUntil: { alice: LATEST + 500 },
    });
    await runKeeper(rpc, base);
    const sent = extendCalls[0].to;
    expect(sent).toBe(base.extendTo);
    expect(sent).toBeLessThan(LATEST); // a relative TTL, never an absolute ledger
    expect(liveUntilOf('alice')! - LATEST).toBe(base.extendTo);
  });

  it('treats remaining == threshold as healthy', async () => {
    const { rpc, extendCalls } = fakeRpc({
      pages: [page([ev('register', 'alice')])],
      liveUntil: { alice: LATEST + 1000 },
    });
    await runKeeper(rpc, base);
    expect(extendCalls).toHaveLength(0);
  });

  it('does nothing and succeeds when every name is healthy', async () => {
    const { rpc, extendCalls } = fakeRpc({
      pages: [page([ev('register', 'alice')])],
      liveUntil: { alice: LATEST + 10_000 },
    });
    const report = await runKeeper(rpc, base);
    expect(report.atRisk).toBe(0);
    expect(extendCalls).toHaveLength(0);
  });

  it('fails when a TTL read errors', async () => {
    const { rpc, extendCalls } = fakeRpc({
      pages: [page([ev('register', 'alice'), ev('register', 'bob')])],
      liveUntil: { alice: LATEST + 1, bob: LATEST + 1 },
      failTtlFor: 'bob',
    });
    await expect(runKeeper(rpc, base)).rejects.toMatchObject({ stage: 'ttl-read' });
    expect(extendCalls).toHaveLength(0); // nothing submitted on partial knowledge
  });

  it('fails when a name has no live ledger entry', async () => {
    const { rpc } = fakeRpc({
      pages: [page([ev('register', 'alice')])],
      liveUntil: {},
    });
    await expect(runKeeper(rpc, base)).rejects.toMatchObject({ stage: 'ttl-read' });
  });

  it('fails with a submission error and reports prior progress', async () => {
    const { rpc, extendCalls } = fakeRpc({
      pages: [page([ev('register', 'alice'), ev('register', 'bob')])],
      liveUntil: { alice: LATEST + 1, bob: LATEST + 1 },
      failExtendFor: 'bob',
    });
    const err = await runKeeper(rpc, base).catch((e) => e);
    expect(err).toBeInstanceOf(KeeperError);
    expect(err.stage).toBe('submission');
    expect(err.message).toContain('after 1 successful');
    expect(extendCalls.map((c) => c.name)).toEqual(['alice']);
  });
});

describe('dry run', () => {
  it('reads TTLs and logs, but submits nothing', async () => {
    const { rpc, extendCalls } = fakeRpc({
      pages: [page([ev('register', 'alice')])],
      liveUntil: { alice: LATEST + 5 },
    });
    const log = vi.fn();
    const report = await runKeeper(rpc, { ...base, dryRun: true }, log);
    expect(extendCalls).toHaveLength(0);
    expect(report.atRisk).toBe(1);
    expect(report.extended).toHaveLength(0);
    expect(log.mock.calls.some((c) => String(c[0]).includes('[dry-run] would extend "alice"'))).toBe(true);
  });

  it('still fails closed on unreadable TTLs', async () => {
    const { rpc } = fakeRpc({ pages: [page([ev('register', 'alice')])], liveUntil: {} });
    await expect(runKeeper(rpc, { ...base, dryRun: true })).rejects.toMatchObject({ stage: 'ttl-read' });
  });
});

describe('option validation', () => {
  it.each([
    [{ ...base, threshold: 0 }],
    [{ ...base, threshold: Number.NaN }],
    [{ ...base, extendTo: 1000 }],
    [{ ...base, extendTo: 10 }],
    [{ ...base, batchSize: 0 }],
    [{ ...base, batchSize: -1 }],
    [{ ...base, batchSize: MAX_BULK_RENEW_BATCH_SIZE + 1 }],
    [{ ...base, batchSize: 1.5 }],
    [{ ...base, batchSize: Number.NaN }],
  ])('rejects %j', async (opts) => {
    const { rpc } = fakeRpc({});
    await expect(runKeeper(rpc, opts)).rejects.toMatchObject({ stage: 'config' });
  });
});

describe('bounded bulk renewal and per-name outcome accounting', () => {
  it('proves submitted transaction counts and per-name outcomes across bulk and singleton chunks', async () => {
    const names = ['a', 'b', 'c', 'd', 'e', 'healthy'];
    const { rpc, bulkCalls, extendCalls, liveUntilOf } = fakeRpc({
      supportBulk: true,
      pages: [page(names.map((n) => ev('register', n)))],
      liveUntil: {
        a: LATEST + 100,
        b: LATEST + 200,
        c: LATEST + 300,
        d: LATEST + 400,
        e: LATEST + 500,
        healthy: LATEST + 5000,
      },
    });

    const report = await runKeeper(rpc, { ...base, batchSize: 2 });

    expect(bulkCalls).toEqual([
      { names: ['a', 'b'], to: 500_000 },
      { names: ['c', 'd'], to: 500_000 },
    ]);
    expect(extendCalls).toEqual([{ name: 'e', to: 500_000 }]);
    expect(report.effectiveBatchSize).toBe(2);
    expect(report.transactionsSubmitted).toBe(3);
    expect(report.transactionsSucceeded).toBe(3);
    expect(report.operationsAttempted).toBe(5);
    expect(report.operationsSucceeded).toBe(5);
    expect(report.failed).toEqual([]);
    expect(report.extended).toEqual([
      { name: 'a', txHash: 'tx-bulk-1' },
      { name: 'b', txHash: 'tx-bulk-1' },
      { name: 'c', txHash: 'tx-bulk-2' },
      { name: 'd', txHash: 'tx-bulk-2' },
      { name: 'e', txHash: 'tx-e' },
    ]);
    expect(report.outcomes).toEqual([
      { name: 'a', status: 'extended', mode: 'bulk', txHash: 'tx-bulk-1' },
      { name: 'b', status: 'extended', mode: 'bulk', txHash: 'tx-bulk-1' },
      { name: 'c', status: 'extended', mode: 'bulk', txHash: 'tx-bulk-2' },
      { name: 'd', status: 'extended', mode: 'bulk', txHash: 'tx-bulk-2' },
      { name: 'e', status: 'extended', mode: 'single', txHash: 'tx-e' },
    ]);
    expect(liveUntilOf('a')).toBe(LATEST + 500_000);
    expect(liveUntilOf('e')).toBe(LATEST + 500_000);
    expect(liveUntilOf('healthy')).toBe(LATEST + 5000);
  });

  it('caps bulk_renew batches at contract BULK_LIMIT (20)', async () => {
    const names = Array.from({ length: 25 }, (_, i) => `name-${String(i).padStart(2, '0')}`);
    const liveUntil = Object.fromEntries(names.map((n) => [n, LATEST + 50]));
    const { rpc, bulkCalls, extendCalls } = fakeRpc({
      supportBulk: true,
      pages: [page(names.map((n) => ev('register', n)))],
      liveUntil,
    });

    const report = await runKeeper(rpc, base);
    expect(bulkCalls.map((c) => c.names.length)).toEqual([20, 5]);
    expect(extendCalls).toHaveLength(0);
    expect(report.transactionsSubmitted).toBe(2);
    expect(report.transactionsSucceeded).toBe(2);
    expect(report.operationsSucceeded).toBe(25);
  });

  it('uses single-name extend_name_ttl when batchSize is 1 even if bulkRenew is available', async () => {
    const { rpc, bulkCalls, extendCalls } = fakeRpc({
      supportBulk: true,
      pages: [page([ev('register', 'a'), ev('register', 'b'), ev('register', 'c')])],
      liveUntil: { a: LATEST + 10, b: LATEST + 10, c: LATEST + 10 },
    });

    const report = await runKeeper(rpc, { ...base, batchSize: 1 });
    expect(bulkCalls).toHaveLength(0);
    expect(extendCalls.map((c) => c.name)).toEqual(['a', 'b', 'c']);
    expect(report.transactionsSubmitted).toBe(3);
    expect(report.operationsSucceeded).toBe(3);
    expect(report.outcomes.every((o) => o.mode === 'single' && o.status === 'extended')).toBe(true);
  });

  it('never reports failed atomic batch members as successful after a prior batch succeeds', async () => {
    const { rpc, bulkCalls, extendCalls, liveUntilOf } = fakeRpc({
      supportBulk: true,
      failBulkOnName: 'd',
      pages: [page(['a', 'b', 'c', 'd', 'e'].map((n) => ev('register', n)))],
      liveUntil: {
        a: LATEST + 10,
        b: LATEST + 10,
        c: LATEST + 10,
        d: LATEST + 10,
        e: LATEST + 10,
      },
    });

    const err = await runKeeper(rpc, { ...base, batchSize: 2 }).catch((e) => e);
    expect(err).toBeInstanceOf(KeeperError);
    expect(err.stage).toBe('submission');
    expect(bulkCalls).toHaveLength(2);
    expect(extendCalls).toHaveLength(0);
    expect(err.report).toBeDefined();
    expect(err.report.transactionsAttempted).toBe(2);
    expect(err.report.transactionsSubmitted).toBe(2);
    expect(err.report.transactionsSucceeded).toBe(1);
    expect(err.report.operationsAttempted).toBe(4);
    expect(err.report.operationsSucceeded).toBe(2);
    expect(err.report.extended.map((x: { name: string }) => x.name)).toEqual(['a', 'b']);
    expect(err.report.failed.map((x: { name: string }) => x.name)).toEqual(['c', 'd']);
    expect(err.report.outcomes).toEqual([
      { name: 'a', status: 'extended', mode: 'bulk', txHash: 'tx-bulk-1' },
      { name: 'b', status: 'extended', mode: 'bulk', txHash: 'tx-bulk-1' },
      { name: 'c', status: 'failed', mode: 'bulk', error: 'bulk tx failed on d' },
      { name: 'd', status: 'failed', mode: 'bulk', error: 'bulk tx failed on d' },
    ]);
    // Atomic revert: neither c nor d (nor unattempted e) was extended.
    expect(liveUntilOf('a')).toBe(LATEST + 500_000);
    expect(liveUntilOf('b')).toBe(LATEST + 500_000);
    expect(liveUntilOf('c')).toBe(LATEST + 10);
    expect(liveUntilOf('d')).toBe(LATEST + 10);
    expect(liveUntilOf('e')).toBe(LATEST + 10);
  });

  it('never reports a failed trailing single-name renewal as successful after a bulk batch succeeds', async () => {
    const { rpc } = fakeRpc({
      supportBulk: true,
      failExtendFor: 'c',
      pages: [page(['a', 'b', 'c'].map((n) => ev('register', n)))],
      liveUntil: { a: LATEST + 10, b: LATEST + 10, c: LATEST + 10 },
    });

    const err = await runKeeper(rpc, { ...base, batchSize: 2 }).catch((e) => e);
    expect(err).toBeInstanceOf(KeeperError);
    expect(err.stage).toBe('submission');
    expect(err.report.transactionsAttempted).toBe(2);
    expect(err.report.transactionsSubmitted).toBe(2);
    expect(err.report.transactionsSucceeded).toBe(1);
    expect(err.report.extended).toEqual([
      { name: 'a', txHash: 'tx-bulk-1' },
      { name: 'b', txHash: 'tx-bulk-1' },
    ]);
    expect(err.report.failed).toEqual([{ name: 'c', error: 'tx failed' }]);
  });

  it('does not count preflight failures in SorobanKeeperRpc as submitted transactions', async () => {
    const contractId = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';
    for (const [indexedNames, expectedMode] of [
      [['a'], 'single'],
      [['a', 'b'], 'bulk'],
    ] as const) {
      const rpc = new SorobanKeeperRpc('http://127.0.0.1:1', contractId, 'Test SDF Network ; September 2015');
      rpc.getLatestLedger = async () => LATEST;
      rpc.getNameLiveUntil = async () => LATEST + 10;

      const err = await runKeeper(rpc, {
        threshold: 1000,
        extendTo: 500_000,
        dryRun: false,
        indexedNames: [...indexedNames],
      }).catch((e) => e);

      expect(err).toBeInstanceOf(KeeperError);
      expect(err.stage).toBe('submission');
      expect(err.report.transactionsAttempted).toBe(1);
      expect(err.report.transactionsSubmitted).toBe(0);
      expect(err.report.transactionsSucceeded).toBe(0);
      expect(err.report.extended).toEqual([]);
      expect(err.report.failed.map((x: { name: string }) => x.name)).toEqual([...indexedNames]);
      expect(err.report.outcomes.every((o: { status: string; mode: string }) => o.status === 'failed' && o.mode === expectedMode)).toBe(
        true,
      );
    }
  });
});

describe('cost model parity with implemented execution path', () => {
  it('matches transaction and operation counts for bulk + trailing singleton', () => {
    const est = estimateKeeperCost({ namesCount: 21, batchSize: 20 });
    expect(est.transactionsPerCycle).toBe(2);
    expect(est.bulkTransactionsPerCycle).toBe(1);
    expect(est.singleTransactionsPerCycle).toBe(1);
    expect(est.operationsPerCycle).toBe(21);
  });

  it('matches the published KEEPER_COSTS.md scenario totals for 1,000 names', () => {
    const b20 = estimateKeeperCost({ namesCount: 1_000, batchSize: 20 });
    expect(b20.transactionsPerCycle).toBe(50);
    expect(b20.totalXlmPerCycle).toBeCloseTo(0.0205, 8);
    expect(b20.costPerNamePerCycleXlm).toBeCloseTo(0.0000205, 9);
    expect(b20.annualTotalXlm).toBeCloseTo(0.2580, 4);

    const b10 = estimateKeeperCost({ namesCount: 1_000, batchSize: 10 });
    expect(b10.transactionsPerCycle).toBe(100);
    expect(b10.totalXlmPerCycle).toBeCloseTo(0.021, 8);
    expect(b10.annualTotalXlm).toBeCloseTo(0.2643, 4);

    const b1 = estimateKeeperCost({ namesCount: 1_000, batchSize: 1 });
    expect(b1.transactionsPerCycle).toBe(1_000);
    expect(b1.bulkTransactionsPerCycle).toBe(0);
    expect(b1.singleTransactionsPerCycle).toBe(1_000);
    expect(b1.totalXlmPerCycle).toBeCloseTo(0.03, 8);
    expect(b1.annualTotalXlm).toBeCloseTo(0.3776, 4);
  });

  it('rejects batch sizes exceeding contract BULK_LIMIT (20)', () => {
    expect(() => estimateKeeperCost({ namesCount: 1_000, batchSize: 100 })).toThrow(KeeperError);
    expect(() => estimateKeeperCost({ namesCount: 1_000, batchSize: 21 })).toThrow(KeeperError);
  });
});

describe('index file', () => {
  const tmp = (content: string) => {
    const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-')), 'names.json');
    fs.writeFileSync(p, content);
    return p;
  };
  it('loads a JSON array of names', () => {
    expect(loadIndexFile(tmp('["alice","bob"]'))).toEqual(['alice', 'bob']);
  });
  it('rejects malformed content', () => {
    expect(() => loadIndexFile(tmp('{"a":1}'))).toThrow(KeeperError);
    expect(() => loadIndexFile(tmp('not json'))).toThrow(KeeperError);
    expect(() => loadIndexFile('/nonexistent/names.json')).toThrow(KeeperError);
  });
});

describe('nameHash', () => {
  it('is sha256 of the utf8 name (matches contract hash_name)', () => {
    expect(nameHash('alice')).toBe(
      '2bd806c97f0e00af1a1fc3328fa763a9269723c8db8fac4f93af71db186d6e90',
    );
  });
});

describe('cli exit codes', () => {
  const cli = path.resolve(__dirname, 'keeper.ts');
  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync('npx', ['tsx', cli, 'extend', ...args], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH as string, HOME: process.env.HOME as string, ...env },
      timeout: 60_000,
    });

  it('exits nonzero without a contract id', () => {
    const r = run(['--dry-run', '--start-ledger', '1']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('[config]');
  });

  it('exits nonzero when the RPC is unreachable (dry run, no network needed)', () => {
    const r = run([
      '--contract', 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
      '--rpc-url', 'http://127.0.0.1:1',
      '--start-ledger', '1',
      '--dry-run',
    ]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('keeper failed');
  });

  it('exits nonzero when not dry-run and no secret key is set', () => {
    const r = run([
      '--contract', 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
      '--start-ledger', '1',
    ]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('[config]');
  });
});
