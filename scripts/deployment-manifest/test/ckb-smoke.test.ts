import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ckbRpc,
  exitCodeFor,
  READ_ONLY_METHODS,
  smokeCkbRecord,
  type Finding,
  type SmokeOptions,
} from '../src/ckb-smoke.js';
import { ckbHashHex } from '../src/hash.js';
import type { Deployment } from '../src/manifest.js';
import { serializeScript } from '../src/record/ckb.js';

const run = promisify(execFile);
const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tsx = path.join(pkgDir, 'node_modules', '.bin', 'tsx');

const RECORD_FILE = 'deployments/ckb/ckb-testnet.json';
const GENESIS = `0x${'10'.repeat(32)}`;
const hex = (bytes: Uint8Array) => `0x${Buffer.from(bytes).toString('hex')}`;

// ---------------------------------------------------------------------------
// A synthetic record and the chain state it should match. None of this is the
// real testnet data: the point is that each failure mode has its own fixture.

const LOCK = Uint8Array.of(1, 2, 3, 4);
const NAMES = Uint8Array.of(5, 6, 7);
const AUTH = Uint8Array.of(9, 9);
const AUTH_TYPE = { code_hash: `0x${'11'.repeat(32)}`, hash_type: 'type' as const, args: '0x' };

const txHash = (byte: string) => `0x${byte.repeat(32)}`;
const cellKey = (byte: string, index: number) => `${txHash(byte)}:${index}`;

function record(): Deployment {
  const contract = (name: string, byte: string, index: number, data: Uint8Array, extra = {}) => ({
    name,
    id: ckbHashHex(data),
    artifactHash: { algorithm: 'blake2b-256', value: ckbHashHex(data) },
    deployment: { height: 1, txHash: txHash(byte) },
    ckb: {
      hashType: 'data2',
      cellDep: { txHash: txHash(byte), index, depType: 'code' },
    },
    ...extra,
  });
  const auth = contract('ckb-auth', 'cc', 0, AUTH, { external: true });
  auth.id = ckbHashHex(serializeScript(AUTH_TYPE));
  auth.ckb.hashType = 'type';
  return {
    chain: 'ckb',
    network: 'ckb-testnet',
    networkId: GENESIS,
    rpcUrl: 'https://example.invalid',
    recordedBy: 'chain-query',
    contracts: [
      contract('wraith-stealth-lock', 'aa', 0, LOCK),
      contract('wraith-names-type', 'bb', 1, NAMES),
      auth,
    ],
  } as unknown as Deployment;
}

const live = (data: Uint8Array, type: unknown = null) => ({
  status: 'live',
  cell: { data: { content: hex(data), hash: ckbHashHex(data) }, output: { capacity: '0x1', type } },
});

/** What a healthy chain returns for the record above. */
const healthyCells = (): Record<string, unknown> => ({
  [cellKey('aa', 0)]: live(LOCK),
  [cellKey('bb', 1)]: live(NAMES),
  [cellKey('cc', 0)]: live(AUTH, AUTH_TYPE),
});

// ---------------------------------------------------------------------------
// A fake CKB RPC served over real HTTP, so the real fetch and timeout code run.

interface Reply {
  status?: number;
  body?: unknown;
  raw?: string;
  /** Accept the request and never answer. */
  hang?: boolean;
  /** Drop the connection. */
  destroy?: boolean;
}
type Handler = (method: string, params: unknown, callNumber: number) => Reply;

const servers: http.Server[] = [];

async function serve(handler: Handler) {
  const hits: Array<{ method: string; params: unknown }> = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const { method, params } = JSON.parse(raw) as { method: string; params: unknown };
      hits.push({ method, params });
      const reply = handler(method, params, hits.length);
      if (reply.hang) return;
      if (reply.destroy) return void req.socket.destroy();
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
      res.end(reply.raw ?? JSON.stringify(reply.body));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

const result = (value: unknown) => ({ jsonrpc: '2.0', id: 1, result: value });

/** A chain with the given cells; anything not listed is unknown. */
const chain =
  (cells: Record<string, unknown>, genesis = GENESIS): Handler =>
  (method, params) => {
    if (method === 'get_block_hash') return { body: result(genesis) };
    if (method === 'get_live_cell') {
      const [point] = params as [{ tx_hash: string; index: string }];
      const key = `${point.tx_hash}:${parseInt(point.index, 16)}`;
      return { body: result(cells[key] ?? { status: 'unknown', cell: null }) };
    }
    return { status: 500, body: { error: `unexpected method ${method}` } };
  };

const options = (url: string, extra: Partial<SmokeOptions> = {}): SmokeOptions => ({
  rpcUrl: url,
  recordFile: RECORD_FILE,
  timeoutMs: 2000,
  attempts: 3,
  sleep: async () => {},
  ...extra,
});

const smoke = async (handler: Handler, extra: Partial<SmokeOptions> = {}) => {
  const server = await serve(handler);
  return { ...(await smokeCkbRecord(record(), options(server.url, extra))), hits: server.hits };
};

const only = (findings: Finding[]) => {
  expect(findings).toHaveLength(1);
  return findings[0];
};

// ---------------------------------------------------------------------------

describe('a healthy chain', () => {
  it('passes every cell, including a type-script (hashType "type") one', async () => {
    const out = await smoke(chain(healthyCells()));

    expect(out.findings).toEqual([]);
    expect(out.passed).toEqual(['wraith-stealth-lock', 'wraith-names-type', 'ckb-auth']);
    expect(exitCodeFor(out.findings)).toBe(0);
  });

  it('asks for each cell with the out point the record names', async () => {
    const out = await smoke(chain(healthyCells()));

    const lookups = out.hits.filter((h) => h.method === 'get_live_cell').map((h) => h.params);
    expect(lookups).toEqual([
      [{ tx_hash: txHash('aa'), index: '0x0' }, true],
      [{ tx_hash: txHash('bb'), index: '0x1' }, true],
      [{ tx_hash: txHash('cc'), index: '0x0' }, true],
    ]);
  });
});

describe('a missing code cell', () => {
  it('fails with the record entry, name and out point', async () => {
    const cells = healthyCells();
    delete cells[cellKey('bb', 1)];

    const out = await smoke(chain(cells));
    const finding = only(out.findings);

    expect(finding.kind).toBe('missing');
    expect(finding.reference).toBe(`${RECORD_FILE}#/contracts/1`);
    expect(finding.message).toContain('"wraith-names-type"');
    expect(finding.message).toContain(`${txHash('bb')}:1`);
    expect(out.passed).toEqual(['wraith-stealth-lock', 'ckb-auth']);
    expect(exitCodeFor(out.findings)).toBe(1);
  });

  it('reports a spent cell as spent, not as missing', async () => {
    const cells = { ...healthyCells(), [cellKey('aa', 0)]: { status: 'dead', cell: null } };

    const finding = only((await smoke(chain(cells))).findings);

    expect(finding.kind).toBe('spent');
    expect(finding.reference).toBe(`${RECORD_FILE}#/contracts/0`);
    expect(finding.message).toContain('spent');
  });
});

describe('a stale or different code cell', () => {
  it('fails with both hashes when the live data is not the recorded artifact', async () => {
    const stale = Uint8Array.of(1, 2, 3, 99);
    const cells = { ...healthyCells(), [cellKey('aa', 0)]: live(stale) };

    const finding = only((await smoke(chain(cells))).findings);

    expect(finding.kind).toBe('hash-mismatch');
    expect(finding.reference).toBe(`${RECORD_FILE}#/contracts/0`);
    expect(finding.message).toContain(ckbHashHex(stale));
    expect(finding.message).toContain(ckbHashHex(LOCK));
  });

  it('fails when a type-script cell now carries a different type script', async () => {
    const other = { ...AUTH_TYPE, args: '0x01' };
    const cells = { ...healthyCells(), [cellKey('cc', 0)]: live(AUTH, other) };

    const finding = only((await smoke(chain(cells))).findings);

    expect(finding.kind).toBe('id-mismatch');
    expect(finding.reference).toBe(`${RECORD_FILE}#/contracts/2`);
  });

  it('keeps checking the remaining cells after one fails', async () => {
    const cells = healthyCells();
    delete cells[cellKey('aa', 0)];
    cells[cellKey('bb', 1)] = live(Uint8Array.of(0));

    const out = await smoke(chain(cells));

    expect(out.findings.map((f) => f.kind)).toEqual(['missing', 'hash-mismatch']);
    expect(out.passed).toEqual(['ckb-auth']);
  });
});

describe('the wrong network', () => {
  it('stops before checking any cell', async () => {
    const out = await smoke(chain(healthyCells(), `0x${'77'.repeat(32)}`));

    const finding = only(out.findings);
    expect(finding.kind).toBe('wrong-network');
    expect(finding.reference).toBe(`${RECORD_FILE}#/networkId`);
    expect(out.hits.map((h) => h.method)).toEqual(['get_block_hash']);
    expect(exitCodeFor(out.findings)).toBe(1);
  });
});

describe('malformed responses', () => {
  const liveWith = (cell: unknown) => ({ status: 'live', cell });
  const goodOutput = { capacity: '0x1', type: null };
  const cases: Array<[string, Reply]> = [
    ['a body that is not JSON', { raw: '<html>502 Bad Gateway</html>' }],
    ['a JSON body that is not an object', { body: [1, 2, 3] }],
    ['a reply with no result', { body: { jsonrpc: '2.0', id: 1 } }],
    [
      'a JSON-RPC error object',
      { body: { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } } },
    ],
    ['a null result', { body: result(null) }],
    ['a result that is a string', { body: result('live') }],
    ['an unknown status', { body: result({ status: 'zombie', cell: null }) }],
    ['a live cell with no cell', { body: result({ status: 'live', cell: null }) }],
    ['a live cell with no data', { body: result(liveWith({ output: goodOutput })) }],
    [
      'data that is not hex',
      { body: result(liveWith({ data: { content: '0xzz' }, output: goodOutput })) },
    ],
    [
      'data with an odd number of digits',
      { body: result(liveWith({ data: { content: '0x123' }, output: goodOutput })) },
    ],
    [
      'data with no 0x prefix',
      { body: result(liveWith({ data: { content: '01020304' }, output: goodOutput })) },
    ],
    ['a live cell with no output', { body: result(liveWith({ data: { content: '0x01020304' } })) }],
    ['an HTTP 404', { status: 404, body: {} }],
  ];

  it.each(cases)('is reported as malformed, not thrown: %s', async (_name, reply) => {
    const handler: Handler = (method, params, n) =>
      method === 'get_block_hash'
        ? { body: result(GENESIS) }
        : chain(healthyCells())(method, params, n);
    const wrapped: Handler = (method, params, n) =>
      method === 'get_live_cell' && (params as [{ tx_hash: string }])[0].tx_hash === txHash('aa')
        ? reply
        : handler(method, params, n);

    const out = await smoke(wrapped);

    const finding = out.findings.find((f) => f.reference === `${RECORD_FILE}#/contracts/0`);
    expect(finding?.kind).toBe('malformed');
    // The other cells are still checked.
    expect(out.passed).toEqual(['wraith-names-type', 'ckb-auth']);
    expect(exitCodeFor(out.findings)).toBe(3);
  });

  it('is not retried: asking again cannot fix a bad reply', async () => {
    const out = await smoke((method) =>
      method === 'get_block_hash' ? { body: result(GENESIS) } : { raw: 'not json' },
    );

    expect(out.hits.filter((h) => h.method === 'get_live_cell')).toHaveLength(3);
  });

  it('rejects a genesis hash that is not a block hash', async () => {
    const finding = only((await smoke(() => ({ body: result('0x1234') }))).findings);

    expect(finding.kind).toBe('malformed');
    expect(finding.reference).toBe(`${RECORD_FILE}#/networkId`);
  });

  it('rejects a type script that is not a script', async () => {
    const cells = { ...healthyCells(), [cellKey('cc', 0)]: live(AUTH, { code_hash: 'nope' }) };

    const finding = only((await smoke(chain(cells))).findings);

    expect(finding.kind).toBe('malformed');
    expect(finding.reference).toBe(`${RECORD_FILE}#/contracts/2`);
  });
});

describe('network failures', () => {
  it('times out a server that never answers, instead of waiting for it', async () => {
    const started = Date.now();
    const out = await smoke(() => ({ hang: true }), { timeoutMs: 150, attempts: 2 });

    const finding = only(out.findings);
    expect(finding.kind).toBe('network');
    expect(finding.message).toContain('no reply within 150 ms');
    expect(finding.message).toContain('not a problem with the record');
    expect(out.hits).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(exitCodeFor(out.findings)).toBe(2);
  });

  it('retries a 503 a bounded number of times and then names it a network failure', async () => {
    const out = await smoke(() => ({ status: 503, body: {} }), { attempts: 3 });

    expect(only(out.findings).kind).toBe('network');
    expect(out.hits).toHaveLength(3);
  });

  it('recovers when the server comes back before the attempts run out', async () => {
    const out = await smoke(
      (method, params, n) =>
        n <= 2 ? { status: 503, body: {} } : chain(healthyCells())(method, params, n),
      { attempts: 3 },
    );

    expect(out.findings).toEqual([]);
  });

  it('waits longer between each attempt', async () => {
    const waits: number[] = [];
    await smoke(() => ({ destroy: true }), {
      attempts: 4,
      sleep: async (ms) => void waits.push(ms),
    });

    expect(waits).toEqual([1000, 2000, 4000]);
  });

  it('reports a dropped connection as a network failure and stops asking for cells', async () => {
    const out = await smoke(
      (method, params, n) =>
        method === 'get_live_cell' ? { destroy: true } : chain(healthyCells())(method, params, n),
      { attempts: 2 },
    );

    expect(out.findings.map((f) => f.kind)).toEqual(['network', 'network']);
    expect(out.findings[0].reference).toBe(`${RECORD_FILE}#/contracts/0`);
    expect(out.findings[1].message).toContain('2 further cell(s) were not checked');
    expect(out.hits.filter((h) => h.method === 'get_live_cell')).toHaveLength(2);
  });

  it('does not count an unreachable RPC as a pass', async () => {
    const server = await serve(() => ({ body: result(GENESIS) }));
    const url = server.url;
    for (const s of servers.splice(0)) {
      s.closeAllConnections();
      await new Promise((resolve) => s.close(resolve));
    }

    const out = await smokeCkbRecord(record(), options(url, { attempts: 2 }));

    expect(out.passed).toEqual([]);
    expect(only(out.findings).kind).toBe('network');
  });
});

describe('it only reads', () => {
  it('sends nothing but the two read-only methods over a whole run', async () => {
    const cells = healthyCells();
    delete cells[cellKey('aa', 0)];

    const out = await smoke(chain(cells));

    expect(new Set(out.hits.map((h) => h.method))).toEqual(
      new Set(['get_block_hash', 'get_live_cell']),
    );
    for (const { method } of out.hits) expect(READ_ONLY_METHODS.has(method)).toBe(true);
  });

  it.each(['send_transaction', 'send_alert', 'submit_block', 'generate_epochs', 'clear_tx_pool'])(
    'refuses to send %s without making a request',
    async (method) => {
      const server = await serve(() => ({ body: result(null) }));

      await expect(ckbRpc(server.url, method, [])).rejects.toThrow(/only reads chain state/);
      expect(server.hits).toEqual([]);
    },
  );

  it('has no signing or spending methods in its allow-list', () => {
    expect([...READ_ONLY_METHODS].sort()).toEqual(['get_block_hash', 'get_live_cell']);
  });
});

describe('a record that cannot be smoke-tested', () => {
  const broken = (change: (r: Deployment) => void) => {
    const r = record();
    change(r);
    return smokeCkbRecord(r, options('http://127.0.0.1:1'));
  };

  it('is rejected before any request', async () => {
    await expect(broken((r) => ((r as { chain: string }).chain = 'evm'))).rejects.toThrow(
      /not ckb/,
    );
    await expect(broken((r) => (r.networkId = 'genesis'))).rejects.toThrow(/networkId/);
    await expect(broken((r) => (r.contracts = []))).rejects.toThrow(/no contracts/);
    await expect(broken((r) => delete r.contracts[1].ckb)).rejects.toThrow(
      /contracts\[1\] \("wraith-names-type"\)/,
    );
    await expect(broken((r) => (r.contracts[0].ckb!.cellDep.index = -1))).rejects.toThrow(
      /contracts\[0\]/,
    );
  });
});

describe('exit status', () => {
  const f = (kind: Finding['kind']): Finding => ({ kind, reference: 'r', message: 'm' });

  it('puts a record that disagrees with the chain first, then bad replies, then the network', () => {
    expect(exitCodeFor([])).toBe(0);
    expect(exitCodeFor([f('network')])).toBe(2);
    expect(exitCodeFor([f('malformed')])).toBe(3);
    expect(exitCodeFor([f('network'), f('malformed')])).toBe(3);
    for (const kind of [
      'wrong-network',
      'missing',
      'spent',
      'hash-mismatch',
      'id-mismatch',
    ] as const) {
      expect(exitCodeFor([f('network'), f('malformed'), f(kind)])).toBe(1);
    }
  });
});

describe('the command', () => {
  let dir: string;

  async function cli(url: string, ...args: string[]) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wraith-ckb-smoke-'));
    fs.mkdirSync(path.join(dir, 'deployments/ckb'), { recursive: true });
    fs.writeFileSync(path.join(dir, RECORD_FILE), JSON.stringify(record()));
    try {
      const { stdout, stderr } = await run(
        tsx,
        [
          path.join(pkgDir, 'src/smoke-ckb.ts'),
          '--rpc',
          url,
          '--timeout-ms',
          '500',
          '--attempts',
          '2',
          ...args,
        ],
        { env: { ...process.env, WRAITH_REPO_ROOT: dir } },
      );
      return { code: 0, output: stdout + stderr };
    } catch (err) {
      const e = err as { code: number; stdout: string; stderr: string };
      return { code: e.code, output: e.stdout + e.stderr };
    }
  }

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('exits 0 and says every cell matches', async () => {
    const server = await serve(chain(healthyCells()));

    const { code, output } = await cli(server.url);

    expect(code).toBe(0);
    expect(output).toContain('✓ wraith-stealth-lock');
    expect(output).toContain('every CKB script cell is live and matches its record');
  });

  it('exits 1 and names the record entry for a missing cell', async () => {
    const cells = healthyCells();
    delete cells[cellKey('aa', 0)];
    const server = await serve(chain(cells));

    const { code, output } = await cli(server.url);

    expect(code).toBe(1);
    expect(output).toContain(`[missing] ${RECORD_FILE}#/contracts/0`);
  });

  it('exits 3 for a malformed reply', async () => {
    const server = await serve((method) =>
      method === 'get_block_hash' ? { body: result(GENESIS) } : { raw: '{' },
    );

    expect((await cli(server.url)).code).toBe(3);
  });

  it('exits 2 and says it is the network when nothing answers', async () => {
    const server = await serve(() => ({ hang: true }));

    const { code, output } = await cli(server.url);

    expect(code).toBe(2);
    expect(output).toContain('[network]');
    expect(output).toContain('not a problem with the record');
  });

  it('exits 4 for a record that does not exist or a bad option', async () => {
    const server = await serve(chain(healthyCells()));

    const missing = await cli(server.url, '--record', 'deployments/ckb/nope.json');
    expect(missing.code).toBe(4);
    expect(missing.output).toContain('cannot read the record deployments/ckb/nope.json');

    const bad = await cli(server.url, '--attempts', '0');
    expect(bad.code).toBe(4);
    expect(bad.output).toContain('--attempts must be a positive whole number');
  });
});
