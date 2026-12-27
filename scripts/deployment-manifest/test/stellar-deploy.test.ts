import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { base64 } from '@scure/base';
import { sha256 } from '@noble/hashes/sha2.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/hash.js';
import { STRKEY_ACCOUNT, STRKEY_CONTRACT, decodeStrkey, encodeStrkey } from '../src/ids.js';
import { wasmHashFromInstanceEntry } from '../src/record/stellar.js';
import {
  STELLAR_CONTRACTS,
  deployStellar,
  readJournal,
  type Journal,
  type StellarDeployDeps,
  type StellarDeployOptions,
} from '../src/stellar-deploy.js';
import {
  decodeInstanceEntry,
  storedUnderVariant,
  type ContractInstance,
  type ScVal,
} from '../src/stellar-xdr.js';
import { u32, xAccount, xContract, xKey } from './helpers/stellar-xdr.js';

const PASSPHRASE = 'Test SDF Network ; September 2015';
const COMMIT = 'ab'.repeat(20);
const account = (seed: number) => encodeStrkey(new Uint8Array(32).fill(seed), STRKEY_ACCOUNT);
const DEPLOYER = account(1);
const key = (variant: string): ScVal => ({
  type: 'vec',
  value: [{ type: 'symbol', value: variant }],
});
const address = (value: string): ScVal => ({ type: 'address', value });

interface FakeRecord {
  networkId: string;
  contracts: Array<{
    name: string;
    id: string;
    sourceCommit: string;
    artifactHash: { value: string };
  }>;
}

const recordOf = (journal: Journal): FakeRecord => ({
  networkId: journal.networkPassphrase,
  contracts: journal.contracts.map((c) => ({
    name: c.name,
    id: c.contractId!,
    sourceCommit: journal.sourceCommit,
    artifactHash: { value: c.wasmHash },
  })),
});

/** A ledger plus a stellar-cli, with every call counted. */
class FakeChain {
  contracts = new Map<string, ContractInstance>();
  passphrase = PASSPHRASE;
  deployer = DEPLOYER;
  commit = COMMIT;
  deploys: string[] = [];
  inits: string[] = [];
  /** Each record written. */
  records: FakeRecord[] = [];
  recordOnDisk: string | null = null;
  /** Contracts whose instance the RPC does not return (lagging or wrong node). */
  hidden = new Set<string>();

  idFor(deployer: string, salt: string) {
    return encodeStrkey(sha256(new TextEncoder().encode(`${deployer}:${salt}`)), STRKEY_CONTRACT);
  }

  initialize(senderId: string, announcer: string, admin: string) {
    const sender = this.contracts.get(senderId)!;
    if (storedUnderVariant(sender, 'Announcer'))
      throw new Error('Error(Contract, #1) AlreadyInitialized');
    sender.storage.push(
      [key('Announcer'), address(announcer)],
      [key('Admin'), address(admin)],
      [key('FeeBasisPoints'), { type: 'u32', value: 0 }],
    );
  }

  deps(overrides: Partial<StellarDeployDeps> = {}, logs: string[] = []): StellarDeployDeps {
    return {
      networkPassphrase: async () => this.passphrase,
      instance: async (id) => (this.hidden.has(id) ? null : (this.contracts.get(id) ?? null)),
      deployerAddress: async () => this.deployer,
      expectedContractId: async (salt) => this.idFor(this.deployer, salt),
      deploy: async (wasmPath, salt) => {
        const id = this.idFor(this.deployer, salt);
        if (this.contracts.has(id)) throw new Error(`contract ${id} already exists`);
        this.deploys.push(path.basename(wasmPath));
        this.contracts.set(id, { wasmHash: sha256Hex(fs.readFileSync(wasmPath)), storage: [] });
        return id;
      },
      init: async (senderId, announcerId, admin) => {
        this.inits.push(senderId);
        this.initialize(senderId, announcerId, admin);
      },
      sourceCommit: async () => this.commit,
      wasmHash: (p) => sha256Hex(fs.readFileSync(p)),
      randomSalt: () =>
        Buffer.from(sha256(new TextEncoder().encode(String(Math.random())))).toString('hex'),
      composeRecord: async (journal) => JSON.stringify(recordOf(journal)),
      writeRecord: (_, content) => {
        this.records.push(JSON.parse(content));
        this.recordOnDisk = content;
      },
      readRecord: () => this.recordOnDisk,
      now: () => '2026-12-21T10:00:00.000Z',
      log: (line) => logs.push(line),
      ...overrides,
    };
  }
}

let dir: string;
let chain: FakeChain;
let opts: StellarDeployOptions;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wraith-stellar-deploy-'));
  chain = new FakeChain();
  const wasm = new Map<string, string>();
  for (const name of STELLAR_CONTRACTS) {
    const file = path.join(dir, `${name}.wasm`);
    fs.writeFileSync(file, `\0asm ${name}`);
    wasm.set(name, file);
  }
  opts = {
    network: 'testnet',
    journalPath: path.join(dir, '.deploy', 'stellar-testnet.journal.json'),
    wasm,
  };
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const crashAt = (name: string) => ({
  step: (s: string) => {
    if (s === name) throw new Error(`crash at ${s}`);
  },
});

const journalFiles = () =>
  fs.existsSync(path.dirname(opts.journalPath))
    ? fs.readdirSync(path.dirname(opts.journalPath))
    : [];

/** The run is complete and consistent: four contracts, each deployed once, recorded and initialized once. */
function expectCompleteRun() {
  expect(chain.contracts.size).toBe(4);
  expect(chain.deploys).toHaveLength(4);
  expect(chain.inits).toHaveLength(1);
  const recorded = chain.records.at(-1)!;
  expect(recorded.contracts.map((c) => c.id).sort()).toEqual([...chain.contracts.keys()].sort());
  for (const c of recorded.contracts)
    expect(chain.contracts.get(c.id)!.wasmHash).toBe(c.artifactHash.value);
  const sender = chain.contracts.get(recorded.contracts[2].id)!;
  expect(storedUnderVariant(sender, 'Announcer')).toEqual(address(recorded.contracts[0].id));
  expect(fs.existsSync(opts.journalPath)).toBe(false);
  expect(journalFiles().some((f) => f.includes('.complete-'))).toBe(true);
}

const STEPS = [
  'journal-created',
  ...STELLAR_CONTRACTS.flatMap((n) => [`deployed:${n}`, `journaled:${n}`]),
  'journaled:record-content',
  'recorded',
  'journaled:record',
  'initialized',
  'journaled:init',
];

describe('fresh run', () => {
  it('deploys, records once every contract verifies, then initializes', async () => {
    const order: string[] = [];
    await deployStellar(opts, chain.deps({ step: (s) => order.push(s) }));
    expect(order).toEqual(STEPS);
    expectCompleteRun();
    expect(chain.records).toHaveLength(1);
  });

  it('refuses to deploy over an existing record unless forced', async () => {
    chain.recordOnDisk = 'an older record';
    await expect(deployStellar(opts, chain.deps())).rejects.toThrow(/already exists; pass --force/);
    expect(chain.deploys).toHaveLength(0);
    await deployStellar({ ...opts, force: true }, chain.deps());
    expectCompleteRun();
  });
});

describe('fault injection: stop after each step, then resume', () => {
  it.each(STEPS)('stops at %s and resumes safely', async (at) => {
    await expect(deployStellar(opts, chain.deps(crashAt(at)))).rejects.toThrow(`crash at ${at}`);
    if (!['recorded', 'journaled:record', 'initialized', 'journaled:init'].includes(at)) {
      expect(chain.records).toHaveLength(0);
    }

    // A plain re-run must not start over on top of the unfinished one.
    await expect(deployStellar(opts, chain.deps())).rejects.toThrow(/unfinished run .* --resume/);

    await deployStellar({ ...opts, resume: true }, chain.deps());
    expectCompleteRun();
  });

  it('cannot resume what was never started', async () => {
    await expect(deployStellar({ ...opts, resume: true }, chain.deps())).rejects.toThrow(
      /nothing to resume/,
    );
  });
});

describe('resume fails closed', () => {
  let before: string;
  const stopMidway = async (at = 'journaled:stealth-registry') => {
    await expect(deployStellar(opts, chain.deps(crashAt(at)))).rejects.toThrow();
    before = fs.readFileSync(opts.journalPath, 'utf8');
  };
  const expectRefused = async (message: RegExp, over: Partial<StellarDeployOptions> = {}) => {
    const deploys = chain.deploys.length;
    await expect(deployStellar({ ...opts, resume: true, ...over }, chain.deps())).rejects.toThrow(
      message,
    );
    expect(chain.deploys).toHaveLength(deploys);
    expect(chain.records).toHaveLength(0);
    expect(chain.inits).toHaveLength(0);
    expect(fs.readFileSync(opts.journalPath, 'utf8')).toBe(before);
  };

  it('on a different network', async () => {
    await stopMidway();
    chain.passphrase = 'Public Global Stellar Network ; September 2015';
    await expectRefused(/RPC is network "Public Global/);
    chain.passphrase = PASSPHRASE;
    await expectRefused(/network is futurenet, the journal is for testnet/, {
      network: 'futurenet',
    });
  });

  it('from a different commit', async () => {
    await stopMidway();
    chain.commit = 'cd'.repeat(20);
    await expectRefused(/HEAD is cdcd.*the run started from abab/);
  });

  it('with a different artifact', async () => {
    await stopMidway();
    fs.writeFileSync(opts.wasm.get('wraith-names')!, '\0asm rebuilt');
    await expectRefused(/wraith-names: wasm hashes to .* the run deployed/);
  });

  it('as a different deployer', async () => {
    await stopMidway();
    chain.deployer = account(9);
    await expectRefused(/identity is G.* the run deployed as G/);
  });

  it("when a journaled contract no longer runs the run's wasm", async () => {
    await stopMidway();
    const j = readJournal(opts.journalPath);
    chain.contracts.get(j.contracts[0].contractId!)!.wasmHash = `0x${'ee'.repeat(32)}`;
    await expectRefused(/stealth-announcer: C.* runs wasm 0xeeee/);
  });

  it("when a journaled contract is not this deployer's (authority)", async () => {
    await stopMidway();
    const j = readJournal(opts.journalPath);
    const foreign = chain.idFor(account(9), j.contracts[1].salt);
    chain.contracts.set(foreign, { wasmHash: j.contracts[1].wasmHash, storage: [] });
    j.contracts[1].contractId = foreign;
    fs.writeFileSync(opts.journalPath, JSON.stringify(j));
    before = fs.readFileSync(opts.journalPath, 'utf8');
    await expectRefused(/stealth-registry: C.* is not the contract this deployer creates/);
  });

  it('when a journaled contract is missing on chain', async () => {
    await stopMidway();
    chain.hidden.add(readJournal(opts.journalPath).contracts[0].contractId!);
    await expectRefused(/no contract on chain/);
  });

  it("when an unjournaled contract at the run's address runs other wasm", async () => {
    await stopMidway('deployed:stealth-sender');
    const j = readJournal(opts.journalPath);
    chain.contracts.get(chain.idFor(DEPLOYER, j.contracts[2].salt))!.wasmHash =
      `0x${'ee'.repeat(32)}`;
    await expectRefused(/stealth-sender: C.* already runs wasm 0xeeee/);
  });

  it('when someone else initialized stealth-sender', async () => {
    await stopMidway('journaled:wraith-names');
    const j = readJournal(opts.journalPath);
    chain.initialize(j.contracts[2].contractId!, j.contracts[0].contractId!, DEPLOYER);
    await expectRefused(
      /not initialized as this run initializes it: it was initialized before the run recorded it/,
    );
  });

  it('when stealth-sender was initialized with another announcer', async () => {
    await expect(deployStellar(opts, chain.deps(crashAt('journaled:record')))).rejects.toThrow();
    const records = chain.records.length;
    const j = readJournal(opts.journalPath);
    chain.initialize(j.contracts[2].contractId!, j.contracts[1].contractId!, account(9));
    await expect(deployStellar({ ...opts, resume: true }, chain.deps())).rejects.toThrow(
      /its announcer is .* expected C.*; its admin is .* expected G/,
    );
    expect(chain.records).toHaveLength(records);
    expect(chain.inits).toHaveLength(0);
  });

  it.each(['recorded', 'journaled:record', 'initialized', 'journaled:init'])(
    'when the record changed after a stop at %s',
    async (at) => {
      await expect(deployStellar(opts, chain.deps(crashAt(at)))).rejects.toThrow();
      const inits = chain.inits.length;
      const written = chain.recordOnDisk!;
      for (const [onDisk, message] of [
        [`${written} `, /is not the record this run wrote/],
        ...(at === 'recorded' ? [] : ([[null, /stellar-testnet\.json is missing/]] as const)),
      ] as const) {
        chain.recordOnDisk = onDisk;
        await expect(deployStellar({ ...opts, resume: true }, chain.deps())).rejects.toThrow(
          message,
        );
      }
      expect(chain.records).toHaveLength(1);
      expect(chain.inits).toHaveLength(inits);

      chain.recordOnDisk = written;
      await deployStellar({ ...opts, resume: true }, chain.deps());
      expectCompleteRun();
    },
  );

  it('when the record being replaced changed before the run wrote over it', async () => {
    chain.recordOnDisk = 'an older record';
    await expect(
      deployStellar({ ...opts, force: true }, chain.deps(crashAt('journaled:record-content'))),
    ).rejects.toThrow();
    chain.recordOnDisk = 'someone else edited it';
    await expect(deployStellar({ ...opts, resume: true }, chain.deps())).rejects.toThrow(
      /is not the record this run wrote/,
    );
    expect(chain.records).toHaveLength(0);
    chain.recordOnDisk = 'an older record';
    await deployStellar({ ...opts, resume: true }, chain.deps());
    expectCompleteRun();
  });

  /** `init` takes no authorization: anyone can call it first with our announcer and admin. */
  const foreignState: Array<[string, (s: ContractInstance['storage']) => typeof s, RegExp]> = [
    [
      'charges a fee',
      (s) => [...s.slice(0, 2), [key('FeeBasisPoints'), { type: 'u32', value: 50 }]],
      /its fee is .*50.* expected 0/,
    ],
    [
      'pays a fee recipient',
      (s) => [...s, [key('FeeRecipient'), address(account(9))]],
      /it holds FeeRecipient, which this run does not set/,
    ],
    [
      'has an asset policy',
      (s) => [...s, [key('AssetPolicy'), address(account(9))]],
      /it holds AssetPolicy, which/,
    ],
    [
      'has governance signers',
      (s) => [...s, [key('MultisigSigners'), { type: 'vec', value: [address(account(9))] }]],
      /it holds MultisigSigners, which/,
    ],
  ];

  it.each(foreignState)('when someone else initialized it and it %s', async (_, add, message) => {
    await expect(deployStellar(opts, chain.deps(crashAt('journaled:record')))).rejects.toThrow();
    const j = readJournal(opts.journalPath);
    const sender = chain.contracts.get(j.contracts[2].contractId!)!;
    chain.initialize(j.contracts[2].contractId!, j.contracts[0].contractId!, DEPLOYER);
    sender.storage = add(sender.storage);
    await expect(deployStellar({ ...opts, resume: true }, chain.deps())).rejects.toThrow(message);
    expect(chain.inits).toHaveLength(0);
  });

  it('when stealth-sender holds state before it is initialized', async () => {
    await expect(deployStellar(opts, chain.deps(crashAt('journaled:record')))).rejects.toThrow();
    const j = readJournal(opts.journalPath);
    chain.contracts
      .get(j.contracts[2].contractId!)!
      .storage.push([key('MultisigSigners'), { type: 'vec', value: [address(account(9))] }]);
    await expect(deployStellar({ ...opts, resume: true }, chain.deps())).rejects.toThrow(
      /it holds MultisigSigners, which/,
    );
    expect(chain.inits).toHaveLength(0);
  });

  it.each([
    ['contract ID', (r: FakeRecord) => (r.contracts[1].id = r.contracts[0].id)],
    ['source commit', (r: FakeRecord) => (r.contracts[1].sourceCommit = 'cd'.repeat(20))],
    ['wasm hash', (r: FakeRecord) => (r.contracts[1].artifactHash.value = '0xee')],
    ['contract set', (r: FakeRecord) => r.contracts.splice(1, 1)],
    ['network', (r: FakeRecord) => (r.networkId = 'other')],
  ])('when the journaled record has another %s than the run', async (_, change) => {
    await expect(deployStellar(opts, chain.deps(crashAt('journaled:record')))).rejects.toThrow();
    const j = readJournal(opts.journalPath);
    const record = JSON.parse(j.record!.content);
    change(record);
    j.record!.content = JSON.stringify(record);
    chain.recordOnDisk = j.record!.content;
    fs.writeFileSync(opts.journalPath, JSON.stringify(j));
    await expect(deployStellar({ ...opts, resume: true }, chain.deps())).rejects.toThrow(
      /the journaled record does not describe this run/,
    );
    expect(chain.inits).toHaveLength(0);
  });

  it('rejects a journal that records another network than it deploys to', async () => {
    await stopMidway();
    const j = { ...readJournal(opts.journalPath), recordNetwork: 'stellar-mainnet' };
    fs.writeFileSync(opts.journalPath, JSON.stringify(j));
    await expect(deployStellar({ ...opts, resume: true }, chain.deps())).rejects.toThrow(
      /recordNetwork is stellar-mainnet, expected stellar-testnet/,
    );
  });

  it('deploys the wasm it verified, not whatever is at the journaled path', async () => {
    await stopMidway();
    const old = opts.wasm.get('wraith-names')!;
    const moved = path.join(dir, 'moved', 'wraith-names.wasm');
    fs.mkdirSync(path.dirname(moved));
    fs.copyFileSync(old, moved);
    fs.writeFileSync(old, '\0asm something else');
    opts.wasm.set('wraith-names', moved);
    await deployStellar({ ...opts, resume: true }, chain.deps());
    expectCompleteRun();
  });

  describe('when the run was interrupted after journaling init, and stealth-sender', () => {
    type Storage = ContractInstance['storage'];
    const without = (storage: Storage, variant: string) =>
      storage.filter(([k]) => JSON.stringify(k) !== JSON.stringify(key(variant)));
    const cases: Array<[string, (s: Storage) => Storage, RegExp]> = [
      ['is not initialized', () => [], /is not initialized on chain/],
      ['has no announcer', (s) => without(s, 'Announcer'), /is not initialized on chain/],
      ['has no admin', (s) => without(s, 'Admin'), /its admin is undefined, expected G/],
      [
        'has another announcer',
        (s) => [
          ...without(s, 'Announcer'),
          [key('Announcer'), address(chain.idFor(DEPLOYER, 'x'))],
        ],
        /its announcer is .* expected C/,
      ],
      [
        'has another admin',
        (s) => [...without(s, 'Admin'), [key('Admin'), address(account(9))]],
        /its admin is .* expected G/,
      ],
      ['has no fee', (s) => without(s, 'FeeBasisPoints'), /its fee is undefined, expected 0/],
      ...foreignState,
    ];
    it.each(cases)('%s', async (_, change, message) => {
      await expect(deployStellar(opts, chain.deps(crashAt('journaled:init')))).rejects.toThrow();
      const before = fs.readFileSync(opts.journalPath, 'utf8');
      const j = readJournal(opts.journalPath);
      expect(j.initialized).toBe(true);
      const sender = chain.contracts.get(j.contracts[2].contractId!)!;
      const matching = sender.storage;

      sender.storage = change(matching);
      for (const dryRun of [true, false]) {
        await expect(
          deployStellar({ ...opts, resume: true, dryRun }, chain.deps()),
        ).rejects.toThrow(message);
      }
      expect(chain.inits).toHaveLength(1);
      expect(fs.readFileSync(opts.journalPath, 'utf8')).toBe(before);

      sender.storage = matching;
      await deployStellar({ ...opts, resume: true }, chain.deps());
      expectCompleteRun();
    });
  });

  it('rejects a journal that says recorded without the record', async () => {
    await expect(deployStellar(opts, chain.deps(crashAt('journaled:record')))).rejects.toThrow();
    const j = { ...readJournal(opts.journalPath), record: null };
    fs.writeFileSync(opts.journalPath, JSON.stringify(j));
    await expect(deployStellar({ ...opts, resume: true }, chain.deps())).rejects.toThrow(
      /recorded, but the record is missing/,
    );
  });

  it('rejects a corrupted journal', async () => {
    await stopMidway();
    fs.writeFileSync(
      opts.journalPath,
      JSON.stringify({ ...readJournal(opts.journalPath), sourceCommit: 'HEAD' }),
    );
    await expect(deployStellar({ ...opts, resume: true }, chain.deps())).rejects.toThrow(
      /not a valid run journal: sourceCommit/,
    );
  });
});

describe('canonical record', () => {
  it('is not written when a deployed contract does not verify on chain', async () => {
    const deps = chain.deps();
    const deploy = deps.deploy;
    deps.deploy = async (wasm, salt) => {
      const id = await deploy(wasm, salt);
      if (wasm.endsWith('wraith-names.wasm')) chain.hidden.add(id);
      return id;
    };
    await expect(deployStellar(opts, deps)).rejects.toThrow(
      /did not verify, nothing recorded: wraith-names/,
    );
    expect(chain.records).toHaveLength(0);
    expect(chain.inits).toHaveLength(0);
  });

  it('is not written when the deployed ID is not the one the salt fixes', async () => {
    const deps = chain.deps({ deploy: async () => [...chain.contracts.keys()][0] ?? 'CX' });
    chain.contracts.set(chain.idFor(account(9), 'ff'.repeat(32)), { wasmHash: '0x', storage: [] });
    await expect(deployStellar(opts, deps)).rejects.toThrow(
      /is not the contract this deployer creates/,
    );
    expect(chain.records).toHaveLength(0);
  });
});

describe('dry run', () => {
  it('explains a new run and changes nothing', async () => {
    const logs: string[] = [];
    await deployStellar({ ...opts, dryRun: true }, chain.deps({}, logs));
    expect(logs[0]).toMatch(/^new run on testnet from abab.* as G/);
    expect(logs.slice(1, 5)).toEqual(
      STELLAR_CONTRACTS.map((n) =>
        expect.stringMatching(new RegExp(`^  deploy  ${n} \\(new contract`)),
      ),
    );
    expect(logs[5]).toMatch(
      /record  deployments\/stellar\/stellar-testnet\.json once every contract is verified/,
    );
    expect(logs[6]).toMatch(/init    stealth-sender/);
    expect(chain.deploys).toHaveLength(0);
    expect(journalFiles()).toEqual([]);
  });

  it('explains planned reuse, adoption and new deployments on resume', async () => {
    await expect(
      deployStellar(opts, chain.deps(crashAt('deployed:stealth-sender'))),
    ).rejects.toThrow();
    const before = fs.readFileSync(opts.journalPath, 'utf8');
    const j = readJournal(opts.journalPath);
    const logs: string[] = [];
    await deployStellar({ ...opts, resume: true, dryRun: true }, chain.deps({}, logs));
    expect(logs).toEqual([
      expect.stringMatching(/^resuming run started 2026-12-21T10:00:00.000Z on testnet/),
      `  reuse   stealth-announcer ${j.contracts[0].contractId} (journaled; wasm, deployer and salt verified on chain)`,
      `  reuse   stealth-registry ${j.contracts[1].contractId} (journaled; wasm, deployer and salt verified on chain)`,
      `  adopt   stealth-sender ${chain.idFor(DEPLOYER, j.contracts[2].salt)} (deployed by this run but not journaled; verified on chain)`,
      expect.stringMatching(/^  deploy  wraith-names \(new contract/),
      expect.stringMatching(/^  record  /),
      expect.stringMatching(/^  init    /),
    ]);
    expect(chain.deploys).toHaveLength(3);
    expect(fs.readFileSync(opts.journalPath, 'utf8')).toBe(before);
  });

  it('reports work already done after the record was written', async () => {
    await expect(deployStellar(opts, chain.deps(crashAt('initialized')))).rejects.toThrow();
    const logs: string[] = [];
    await deployStellar({ ...opts, resume: true, dryRun: true }, chain.deps({}, logs));
    expect(logs.at(-2)).toMatch(/skip    record .*\(already written by this run\)/);
    expect(logs.at(-1)).toMatch(/skip    stealth-sender init \(already initialized/);
  });
});

describe('abandon', () => {
  it('says so when the record it wrote stays behind', async () => {
    await expect(deployStellar(opts, chain.deps(crashAt('journaled:record')))).rejects.toThrow();
    const logs: string[] = [];
    await deployStellar({ ...opts, abandon: true }, chain.deps({}, logs));
    expect(logs.join('\n')).toMatch(/stellar-testnet\.json still describes this run/);
  });

  it('sets the journal aside without touching the chain', async () => {
    await expect(
      deployStellar(opts, chain.deps(crashAt('journaled:stealth-announcer'))),
    ).rejects.toThrow();
    const contracts = chain.contracts.size;
    await deployStellar({ ...opts, abandon: true }, chain.deps());
    expect(fs.existsSync(opts.journalPath)).toBe(false);
    expect(journalFiles().some((f) => f.includes('.abandoned-'))).toBe(true);
    expect(chain.contracts.size).toBe(contracts);
    await expect(deployStellar({ ...opts, abandon: true }, chain.deps())).rejects.toThrow(
      /no unfinished run/,
    );
  });
});

/* -------------------------------------------------------------------------- */
/* XDR                                                                         */
/* -------------------------------------------------------------------------- */

describe('decodeInstanceEntry', () => {
  const self = encodeStrkey(new Uint8Array(32).fill(3), STRKEY_CONTRACT);
  const announcer = encodeStrkey(new Uint8Array(32).fill(4), STRKEY_CONTRACT);
  const wasm = new Uint8Array(32).fill(0xab);
  const entry = base64.encode(
    Uint8Array.from([
      ...u32(6), // CONTRACT_DATA
      ...u32(0), // ext
      ...u32(1),
      ...decodeStrkey(self, STRKEY_CONTRACT),
      ...u32(20), // key: LEDGER_KEY_CONTRACT_INSTANCE
      ...u32(1), // persistent
      ...u32(19), // val: CONTRACT_INSTANCE
      ...u32(0),
      ...wasm,
      ...u32(1), // storage present
      ...u32(5),
      ...xKey('Announcer'),
      ...xContract(announcer),
      ...xKey('Admin'),
      ...xAccount(DEPLOYER),
      ...xKey('FeeBasisPoints'),
      ...u32(3),
      ...u32(25),
      ...xKey('Paused'),
      ...u32(0),
      ...u32(0),
      ...xKey('Signers'),
      ...u32(16),
      ...u32(1),
      ...u32(2),
      ...xAccount(DEPLOYER),
      ...xAccount(account(2)),
    ]),
  );

  it('reads the wasm hash and instance storage', () => {
    const instance = decodeInstanceEntry(entry);
    expect(instance.wasmHash).toBe(`0x${'ab'.repeat(32)}`);
    expect(instance.wasmHash).toBe(wasmHashFromInstanceEntry(entry));
    expect(storedUnderVariant(instance, 'Announcer')).toEqual(address(announcer));
    expect(storedUnderVariant(instance, 'Admin')).toEqual(address(DEPLOYER));
    expect(storedUnderVariant(instance, 'FeeBasisPoints')).toEqual({ type: 'u32', value: 25 });
    expect(storedUnderVariant(instance, 'Paused')).toEqual({ type: 'bool', value: false });
    expect(storedUnderVariant(instance, 'Signers')).toEqual({
      type: 'vec',
      value: [address(DEPLOYER), address(account(2))],
    });
    expect(storedUnderVariant(instance, 'Missing')).toBeUndefined();
  });

  it('rejects truncated or foreign entries', () => {
    const bytes = base64.decode(entry);
    expect(() => decodeInstanceEntry(base64.encode(bytes.subarray(0, bytes.length - 3)))).toThrow(
      /ends early/,
    );
    const other = Uint8Array.from(bytes);
    other[3] = 0; // ACCOUNT entry
    expect(() => decodeInstanceEntry(base64.encode(other))).toThrow(/ledger entry type 0/);
  });

  it('round-trips strkeys', () => {
    expect(encodeStrkey(decodeStrkey(DEPLOYER, STRKEY_ACCOUNT), STRKEY_ACCOUNT)).toBe(DEPLOYER);
  });
});
