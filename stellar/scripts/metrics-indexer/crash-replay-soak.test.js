// Deterministic crash/replay soak for the production metrics-indexer poll loop.
// Reproduce with: SOAK_SEED=3072026 SOAK_PAGES=2000 node --test crash-replay-soak.test.js

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { nativeToScVal, xdr } from '@stellar/stellar-sdk';

import {
  CursorIntegrityError,
  CursorStateCorruptError,
  createFileCheckpointStore,
  emptyContractState,
  planPage,
} from './cursor-store.js';
import { createIndexer } from './index.js';

const ADDRESS = 'C'.repeat(55) + 'R';
const CONTRACTS = { stealthRegistry: ADDRESS };
const symbol = (value) => xdr.ScVal.scvSymbol(value).toXDR('base64');

function metricValue(value) {
  return xdr.ScVal.scvVec([
    nativeToScVal(value, { type: 'i128' }),
    xdr.ScVal.scvVec([
      xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('scheme_id'), nativeToScVal(1, { type: 'i128' })]),
    ]),
  ]).toXDR('base64');
}

function metricEvent(ledger, index, value) {
  return {
    type: 'contract', ledger, contractId: ADDRESS,
    id: ``${String(ledger).padStart(19, '0')}-${String(index).padStart(10, '0')}``,
    topic: [symbol('metric'), symbol('st_reg'), symbol('reg_cnt')],
    value: metricValue(value),
  };
}

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function makeStore(path) {
  return createFileCheckpointStore({ path, knownMetrics: new Set(['register_count']) });
}

function makeIndexer(store, client) {
  return createIndexer({ client, contracts: CONTRACTS, store, pageLimit: 100, now: () => 1 });
}

async function metricTotal(indexer) {
  const sample = await indexer.register.getSingleMetric('wraith_register_count').get();
  return sample.values.reduce((sum, item) => sum + item.value, 0);
}

describe('metrics indexer deterministic crash/replay soak', () => {
  const dirs = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('survives 2,000 generated pages with crashes on both sides of durable writes', async () => {
    const seed = Number.parseInt(process.env.SOAK_SEED ?? '3072026', 10);
    const pageCount = Math.max(2000, Number.parseInt(process.env.SOAK_PAGES ?? '2000', 10));
    const random = seededRandom(seed);
    const dir = mkdtempSync(join(tmpdir(), 'wraith-metrics-soak-'));
    dirs.push(dir);
    const statePath = join(dir, 'checkpoint.json');
    const baseStore = makeStore(statePath);
    let expectedTotal = 0;
    let beforeWriteCrashes = 0;
    let afterWriteCrashes = 0;
    let generatedEvents = 0;

    const client = {
      async getEvents({ cursor }) {
        const page = cursor === '0' ? 1 : Number(cursor.slice(1)) + 1;
        if (page > pageCount) return { latestLedger: pageCount * 4, cursor: `p${pageCount}`, events: [] };
        const count = 1 + Math.floor(random() * 3);
        const events = [];
        for (let index = 1; index <= count; index += 1) {
          const value = 1 + Math.floor(random() * 5);
          expectedTotal += value;
          generatedEvents += 1;
          events.push(metricEvent(page * 4, index, value));
        }
        return { latestLedger: page * 4, cursor: `p${page}`, events };
      },
    };

    for (let page = 1; page <= pageCount; page += 1) {
      // Each page is processed by a fresh indexer, matching a real process restart.
      // Deterministic faults cover both sides of the checkpoint's durable save.
      const fault = page % 19 === 0 ? 'before' : page % 23 === 0 ? 'after' : null;
      let injected = false;
      const store = {
        load: () => baseStore.load(),
        save(checkpoint) {
          if (!injected && fault === 'before') {
            injected = true;
            beforeWriteCrashes += 1;
            throw new Error('SOAK_CRASH_BEFORE_WRITE');
          }
          baseStore.save(checkpoint);
          if (!injected && fault === 'after') {
            injected = true;
            afterWriteCrashes += 1;
            throw new Error('SOAK_CRASH_AFTER_WRITE');
          }
        },
      };
      const indexer = makeIndexer(store, client);
      try {
        await indexer.processEvents();
      } catch (error) {
        assert.match(error.message, /all 1 configured contract poll/);
        assert.ok(injected, `unexpected poll failure at generated page ${page}`);
        // Restart from the actual persisted checkpoint, never the failed process memory.
        const restarted = makeIndexer(baseStore, client);
        await restarted.processEvents();
      }
    }

    const finalDoc = baseStore.load();
    const persistedTotal = finalDoc.series.find((entry) => entry.metric === 'register_count')?.value ?? 0;
    assert.equal(persistedTotal, expectedTotal, `seed=${seed}; generated pages=${pageCount}`);
    assert.equal(finalDoc.contracts[ADDRESS].cursor, `p${pageCount}`);
    assert.equal(finalDoc.contracts[ADDRESS].lastEventId, metricEvent(pageCount * 4, 3, 1).id);
    assert.ok(beforeWriteCrashes > 0);
    assert.ok(afterWriteCrashes > 0);

    const report = {
      issue: 307,
      seed,
      pages: pageCount,
      generatedEvents,
      expectedMetricTotal: expectedTotal,
      persistedMetricTotal: persistedTotal,
      crashesBeforeWrite: beforeWriteCrashes,
      crashesAfterWrite: afterWriteCrashes,
      result: 'pass',
      replay: `SOAK_SEED=${seed} SOAK_PAGES=${pageCount} node --test crash-replay-soak.test.js`,
    };
    const reportPath = process.env.SOAK_REPORT_PATH ?? join(dir, 'soak-report.json');
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\\n`);
    console.log(`METRICS_INDEXER_SOAK_REPORT=${JSON.stringify(report)}`);
  });

  it('rejects reordered duplicate events without advancing committed state', () => {
    const response = {
      latestLedger: 12,
      cursor: 'rewound',
      events: [metricEvent(12, 2, 1), metricEvent(12, 1, 1)],
    };
    assert.throws(
      () => planPage({ state: emptyContractState(), response, limit: 100, maxRewindLedgers: 120 }),
      (error) => error instanceof CursorIntegrityError && error.kind === 'protocol'
    );
  });

  it('allows an empty page to advance the scan watermark without inventing events', () => {
    const plan = planPage({
      state: emptyContractState(),
      response: { latestLedger: 50, cursor: 'empty-page-50', events: [] },
      limit: 100,
      maxRewindLedgers: 120,
    });
    assert.deepEqual(plan.events, []);
    assert.equal(plan.next.scannedLedger, 50);
    assert.equal(plan.next.cursor, 'empty-page-50');
    assert.equal(plan.advanced, true);
  });

  it('fails closed on a truncated checkpoint and preserves the damaged bytes for recovery', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wraith-metrics-truncated-'));
    dirs.push(dir);
    const path = join(dir, 'checkpoint.json');
    const damaged = '{"version":1,"contracts":';
    writeFileSync(path, damaged);
    const store = makeStore(path);
    assert.throws(() => store.load(), CursorStateCorruptError);
    assert.equal(readFileSync(path, 'utf8'), damaged);
  });

  it('detects a full-page cursor that does not advance', () => {
    const event = metricEvent(10, 1, 1);
    const state = { cursor: 'same', scannedLedger: 10, lastEventId: event.id };
    const plan = planPage({
      state,
      response: { latestLedger: 10, cursor: 'same', events: [event] },
      limit: 1,
      maxRewindLedgers: 120,
    });
    assert.equal(plan.advanced, false);
    assert.equal(plan.next.cursor, 'same');
    assert.equal(plan.duplicates, 1);
  });
});
