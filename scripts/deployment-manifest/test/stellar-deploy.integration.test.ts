import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { base64 } from '@scure/base';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { STRKEY_ACCOUNT, STRKEY_CONTRACT, decodeStrkey, encodeStrkey } from '../src/ids.js';
import { STELLAR_CONTRACTS, readJournal } from '../src/stellar-deploy.js';
import { u32, xAccount, xContract, xKey } from './helpers/stellar-xdr.js';

/**
 * The real `deploy-stellar` process in a real git repository: source-commit
 * resolution, dirty-tree detection, record() and build() are the shipped code.
 * Only the stellar and cargo binaries and the RPC server are stand-ins.
 */

const run = promisify(execFile);
const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(pkgDir, '..', '..');
const fake = path.join(pkgDir, 'test', 'helpers', 'fake-stellar.cjs');
const DEPLOYER = encodeStrkey(new Uint8Array(32).fill(1), STRKEY_ACCOUNT);

const FIXTURE_PATHS = [
  'deployments',
  'README.md',
  'evm/hardhat.config.ts',
  'evm/subgraph/subgraph.template.yaml',
  'evm/subgraph/abis',
  'evm/subgraph/horizen-testnet',
  'solana/Anchor.toml',
  'solana/programs/wraith-announcer/src/lib.rs',
  'solana/programs/wraith-sender/src/lib.rs',
  'solana/programs/wraith-names/src/lib.rs',
  'ckb/testnet.toml',
  'stellar/build-recipe.json',
  'stellar/contract-ids.json',
];

const MANIFEST = 'deployments/manifest.json';
const RECORD = 'deployments/stellar/stellar-testnet.json';
const SOURCE = 'stellar/stealth-sender/src/lib.rs';

interface Ledger {
  deployer: string;
  contracts: Record<string, { wasmHash: string; announcer?: string; admin?: string; fee?: number }>;
  deploys: number;
  inits: number;
  failInit: boolean;
  /** Fail the deploy that follows this many. */
  failDeployAt?: number;
}

let tmp: string;
let root: string;
let journalPath: string;
let ledgerPath: string;
let server: http.Server;
let rpc: string;
/** Where the CLI dies: about to write `text` to a file ending in `path`. */
let crash: { path: string; text: string } | undefined;

const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const ledger = (): Ledger => JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
const setLedger = (change: Partial<Ledger>) =>
  fs.writeFileSync(ledgerPath, JSON.stringify({ ...ledger(), ...change }));
const file = (rel: string) => path.join(root, rel);
const read = (rel: string) => fs.readFileSync(file(rel), 'utf8');
const modified = () => git('diff', '--name-only', 'HEAD').split('\n').filter(Boolean);

function instanceEntry(id: string): string | null {
  const c = ledger().contracts[id];
  if (!c) return null;
  const storage = c.announcer
    ? [
        ...u32(1),
        ...u32(3),
        ...xKey('Announcer'),
        ...xContract(c.announcer),
        ...xKey('Admin'),
        ...xAccount(c.admin!),
        ...xKey('FeeBasisPoints'),
        ...u32(3),
        ...u32(c.fee ?? 0),
      ]
    : u32(0);
  return base64.encode(
    Uint8Array.from([
      ...[6, 0, 1].flatMap(u32),
      ...decodeStrkey(id, STRKEY_CONTRACT),
      ...[20, 1, 19, 0].flatMap(u32),
      ...Buffer.from(c.wasmHash, 'hex'),
      ...storage,
    ]),
  );
}

function rpcResult(method: string, params: { keys: string[] }): unknown {
  if (method === 'getNetwork') return { passphrase: 'Test SDF Network ; September 2015' };
  const id = encodeStrkey(base64.decode(params.keys[0]).subarray(8, 40), STRKEY_CONTRACT);
  const xdr = instanceEntry(id);
  return { entries: xdr ? [{ xdr, lastModifiedLedgerSeq: 1234 }] : [] };
}

async function cli(...command: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH')!;
  env[pathKey] = `${path.join(tmp, 'bin')}${path.delimiter}${env[pathKey]}`;
  const recipe = JSON.parse(read('stellar/build-recipe.json')) as {
    rustToolchain: string;
    stellarCli: string;
  };
  Object.assign(env, {
    WRAITH_REPO_ROOT: root,
    FAKE_LEDGER: ledgerPath,
    FAKE_RUSTC_VERSION: recipe.rustToolchain,
    FAKE_STELLAR_VERSION: recipe.stellarCli,
    STELLAR_CLI: process.execPath,
    ...(crash ? { FAKE_CRASH: JSON.stringify(crash) } : {}),
    NODE_OPTIONS: `--require "${fake.replace(/\\/g, '/')}"`,
  });
  const args = [
    path.join(pkgDir, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    path.join(pkgDir, 'src', 'cli.ts'),
    ...command,
  ];
  try {
    const { stdout, stderr } = await run(process.execPath, args, { env });
    return { code: 0, output: stdout + stderr };
  } catch (err) {
    const e = err as { code: number; stdout: string; stderr: string };
    return { code: e.code, output: e.stdout + e.stderr };
  }
}

const deploy = (...flags: string[]) =>
  cli(
    'deploy-stellar',
    ...['--network', 'testnet', '--identity', 'deployer', '--rpc', rpc],
    ...STELLAR_CONTRACTS.flatMap((n) => ['--wasm', `${n}=${path.join(tmp, `${n}.wasm`)}`]),
    ...flags,
  );

beforeEach(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wraith-deploy-int-')));
  root = path.join(tmp, 'repo');
  journalPath = file('stellar/.deploy/stellar-testnet.journal.json');
  ledgerPath = path.join(tmp, 'ledger.json');
  crash = undefined;
  for (const rel of FIXTURE_PATHS) {
    fs.cpSync(path.join(repoRoot, rel), file(rel), { recursive: true });
  }
  // Isolate fresh-deployment fixtures from the checked-in stellar-testnet record
  // while keeping production overwrite protection intact; replacement tests
  // explicitly call commitOldRecord() and pass --force.
  fs.rmSync(file(RECORD), { force: true });
  for (const name of STELLAR_CONTRACTS) {
    const source = `// ${name}\n`;
    fs.mkdirSync(file(`stellar/${name}/src`), { recursive: true });
    fs.writeFileSync(file(`stellar/${name}/src/lib.rs`), source);
    fs.writeFileSync(path.join(tmp, `${name}.wasm`), source);
  }
  fs.writeFileSync(file('.gitignore'), 'stellar/.deploy/\nstellar/target/\n');
  git('init', '-q');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  git('config', 'core.autocrlf', 'false');
  git('add', '-A');
  git('commit', '-qm', 'fixture');

  fs.mkdirSync(path.join(tmp, 'bin'));
  for (const bin of ['cargo', 'stellar', 'rustc']) {
    const shim = path.join(tmp, 'bin', bin);
    fs.writeFileSync(
      shim,
      `#!/bin/sh\nFAKE_TOOL=${bin} exec "${process.execPath}" "${fake}" "$@"\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      `${shim}.cmd`,
      `@set FAKE_TOOL=${bin}\r\n@"${process.execPath}" "${fake}" %*\r\n`,
    );
  }

  const fresh: Ledger = {
    deployer: DEPLOYER,
    contracts: {},
    deploys: 0,
    inits: 0,
    failInit: false,
  };
  fs.writeFileSync(ledgerPath, JSON.stringify(fresh));
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const { method, params } = JSON.parse(body);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: rpcResult(method, params) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  rpc = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function crashBeforeWriting(at: typeof crash, ...flags: string[]) {
  crash = at;
  const { code, output } = await deploy(...flags);
  crash = undefined;
  expect(code, output).toBe(137);
}

/** The process dies after writing the record, before the journal says so. */
async function crashAtRecorded(...flags: string[]) {
  await crashBeforeWriting({ path: '.journal.json.tmp', text: '"recorded": true' }, ...flags);
  expect(readJournal(journalPath).recorded).toBe(false);
  expect(fs.existsSync(file(RECORD))).toBe(true);
  expect(modified()).toContain(MANIFEST);
}

/** The process dies after journaling the record, before init. */
async function crashAtJournaledRecord() {
  setLedger({ failInit: true });
  const { code, output } = await deploy();
  setLedger({ failInit: false });
  expect(code, output).not.toBe(0);
  expect(readJournal(journalPath)).toMatchObject({ recorded: true, initialized: false });
  expect(modified()).toContain(MANIFEST);
}

function expectCompleted({ code, output }: { code: number; output: string }) {
  expect(output).toContain('run complete');
  expect(code).toBe(0);
  const { contracts, deploys, inits } = ledger();
  expect({ deploys, inits }).toEqual({ deploys: 4, inits: 1 });
  const record = JSON.parse(read(RECORD));
  expect(record.contracts.map((c: { id: string }) => c.id).sort()).toEqual(
    Object.keys(contracts).sort(),
  );
  for (const c of record.contracts) expect(c.sourceCommit).toBe(git('rev-parse', 'HEAD').trim());
  expect(JSON.parse(read(MANIFEST)).deployments).toContainEqual(record);
  expect(fs.existsSync(journalPath)).toBe(false);
}

describe('resume across the record boundary, with real git state', { timeout: 120_000 }, () => {
  it('resumes a crash between writing the record and journaling it', async () => {
    await crashAtRecorded();
    expectCompleted(await deploy('--resume'));
  });

  it('resumes a crash between journaling the record and init', async () => {
    await crashAtJournaledRecord();
    expectCompleted(await deploy('--resume'));
  });

  it('resumes a crash between journaling the record content and writing it', async () => {
    await crashBeforeWriting({ path: RECORD, text: '' });
    const { record, recorded } = readJournal(journalPath);
    expect(recorded).toBe(false);
    expect(fs.existsSync(file(RECORD))).toBe(false);
    expectCompleted(await deploy('--resume'));
    expect(read(RECORD)).toBe(record!.content);
  });

  it('resumes a crash between writing the record and rebuilding its consumers', async () => {
    await crashBeforeWriting({ path: MANIFEST, text: '' });
    expect(fs.existsSync(file(RECORD))).toBe(true);
    expect(modified()).toEqual([]);
    expectCompleted(await deploy('--resume'));
  });

  /** Commit an older record at the path this run writes. */
  function commitOldRecord() {
    const old = { ...JSON.parse(read('deployments/solana/solana-devnet.json')) };
    const [contract] = old.contracts;
    delete contract.solana;
    contract.name = 'stealth-announcer';
    contract.id = encodeStrkey(new Uint8Array(32).fill(9), STRKEY_CONTRACT);
    contract.deployment.deployer = DEPLOYER;
    Object.assign(old, {
      chain: 'stellar',
      network: 'stellar-testnet',
      networkId: 'Test SDF Network ; September 2015',
      contracts: [contract],
    });
    fs.mkdirSync(path.dirname(file(RECORD)), { recursive: true });
    fs.writeFileSync(file(RECORD), `${JSON.stringify(old, null, 2)}\n`);
    git('add', '-A');
    git('commit', '-qm', 'old record');
  }

  it('resumes when the run is replacing a record that was already committed', async () => {
    commitOldRecord();
    await crashAtRecorded('--force');
    expect(modified()).toContain(RECORD);
    expectCompleted(await deploy('--resume'));
  });

  it('still refuses changed source, and edits to generated files, at that boundary', async () => {
    await crashAtJournaledRecord();
    const journal = fs.readFileSync(journalPath, 'utf8');
    const refusedFor = async (rel: string, content: string) => {
      const before = read(rel);
      fs.writeFileSync(file(rel), content);
      const { code, output } = await deploy('--resume');
      expect(code).toBe(1);
      const [, listed] = output.split('working tree has uncommitted changes:\n');
      expect(listed?.trim()).toBe(rel);
      fs.writeFileSync(file(rel), before);
    };
    await refusedFor(SOURCE, '// changed after the run started\n');
    await refusedFor('README.md', `${read('README.md')}\nedited by hand\n`);
    await refusedFor(MANIFEST, read(MANIFEST).replace('"height": 1234', '"height": 1'));

    // Staging does not hide a change.
    const source = read(SOURCE);
    fs.writeFileSync(file(SOURCE), '// staged\n');
    git('add', SOURCE);
    expect((await deploy('--resume')).output).toContain(SOURCE);
    fs.writeFileSync(file(SOURCE), source);
    git('add', SOURCE);

    expect(fs.readFileSync(journalPath, 'utf8')).toBe(journal);
    expect(ledger()).toMatchObject({ deploys: 4, inits: 0 });
    expectCompleted(await deploy('--resume'));
  });

  it('rebuilds consumers that were reverted after the record was journaled', async () => {
    await crashAtJournaledRecord();
    git('checkout', '--', MANIFEST, 'README.md', 'stellar/contract-ids.json');
    expect(modified()).toEqual([]);
    expectCompleted(await deploy('--resume'));
    const checked = await cli('check');
    expect(checked.code, checked.output).toBe(0);
  });

  it('verifies the sender on chain when only completing the run was left', async () => {
    await crashAtJournaledRecord();
    // Dies on the last journal rename, once init is journaled.
    crash = { path: '.journal.json', text: '.complete-' };
    const { code, output } = await deploy('--resume');
    crash = undefined;
    expect(code, output).toBe(137);
    expect(readJournal(journalPath).initialized).toBe(true);

    const { contracts } = ledger();
    const id = Object.keys(contracts).find((k) => contracts[k].announcer)!;
    const { announcer, admin, wasmHash } = contracts[id];
    const other = encodeStrkey(new Uint8Array(32).fill(9), STRKEY_ACCOUNT);
    const elsewhere = Object.keys(contracts).find((k) => k !== id && k !== announcer)!;
    for (const [sender, message] of [
      [{ wasmHash }, 'is not initialized on chain'],
      [{ wasmHash, announcer: elsewhere, admin }, 'its announcer is'],
      [{ wasmHash, announcer, admin: other }, 'its admin is'],
      [{ wasmHash, announcer, admin, fee: 50 }, 'its fee is'],
    ] as const) {
      setLedger({ contracts: { ...contracts, [id]: sender } });
      const refused = await deploy('--resume');
      expect(refused.output).toContain(message);
      expect(refused.code).toBe(1);
      expect(fs.existsSync(journalPath)).toBe(true);
    }

    setLedger({ contracts });
    expectCompleted(await deploy('--resume'));
  });

  type Mutate = (record: any) => void;
  const rpcUrl: Mutate = (r) => (r.rpcUrl = 'https://rpc.example.com');
  const height: Mutate = (r) => (r.contracts[1].deployment.height = 1);
  const txHash: Mutate = (r) => (r.contracts[0].deployment.txHash = 'ab'.repeat(32));
  const version: Mutate = (r) => (r.contracts[2].version = '9.9.9');
  const reordered: Mutate = (r) => r.contracts.reverse();

  /** Every resume is refused while the record differs, whether or not its consumers match it. */
  async function expectMutationRefused(mutate: Mutate, ...flags: string[]) {
    const journal = fs.readFileSync(journalPath, 'utf8');
    const original = read(RECORD);
    const record = JSON.parse(original);
    mutate(record);
    fs.writeFileSync(file(RECORD), `${JSON.stringify(record, null, 2)}\n`);

    const expectRefused = async () => {
      const { code, output } = await deploy('--resume', ...flags);
      expect(output).toContain(`${RECORD} is not the record this run wrote`);
      expect(code).toBe(1);
    };
    await expectRefused();
    const built = await cli('build');
    expect(built.code, built.output).toBe(0);
    expect(JSON.parse(read(MANIFEST)).deployments).toContainEqual(record);
    await expectRefused();
    expect(ledger()).toMatchObject({ deploys: 4, inits: 0 });
    expect(fs.readFileSync(journalPath, 'utf8')).toBe(journal);

    fs.writeFileSync(file(RECORD), JSON.parse(journal).record.content);
    expect(read(RECORD)).toBe(original);
    expect((await cli('build')).code).toBe(0);
    expectCompleted(await deploy('--resume', ...flags));
    expect(read(RECORD)).toBe(original);
  }

  it.each([
    ['rpcUrl', rpcUrl],
    ['deployment height', height],
    ['transaction hash', txHash],
    ['version', version],
    ['contract order', reordered],
  ])('refuses a journaled record whose %s changed', async (_, mutate) => {
    await crashAtJournaledRecord();
    await expectMutationRefused(mutate);
  });

  it('refuses a changed record the journal does not yet call written', async () => {
    await crashAtRecorded();
    await expectMutationRefused(rpcUrl);
  });

  it('refuses a changed record that replaced a committed one', async () => {
    commitOldRecord();
    await crashAtRecorded('--force');
    expect(modified()).toContain(RECORD);
    await expectMutationRefused(height);
  });

  it('refuses when the journaled record was deleted', async () => {
    await crashAtJournaledRecord();
    fs.rmSync(file(RECORD));
    const { code, output } = await deploy('--resume');
    expect(output).toContain(`${RECORD} is missing`);
    expect(code).toBe(1);
    expect(ledger().inits).toBe(0);
  });

  it('excuses nothing before the run has written its record', async () => {
    setLedger({ failDeployAt: 3 });
    expect((await deploy()).code).toBe(1);
    setLedger({ failDeployAt: undefined });
    fs.writeFileSync(file(MANIFEST), `${read(MANIFEST)}\n`);
    const { code, output } = await deploy('--resume');
    expect(code).toBe(1);
    expect(output).toContain(`uncommitted changes:\n${MANIFEST}`);
    expect(ledger().deploys).toBe(3);
  });
});
