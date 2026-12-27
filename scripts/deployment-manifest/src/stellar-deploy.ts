import fs from 'node:fs';
import path from 'node:path';
import { COMMIT_PATTERN, type Deployment } from './manifest.js';
import { storedUnderVariant, variantName, type ContractInstance } from './stellar-xdr.js';

/** Deployed in this order; stealth-sender is initialized with stealth-announcer afterwards. */
export const STELLAR_CONTRACTS = [
  'stealth-announcer',
  'stealth-registry',
  'stealth-sender',
  'wraith-names',
] as const;

export interface JournalContract {
  name: string;
  wasmPath: string;
  /** sha256 of the wasm this run deploys. */
  wasmHash: string;
  /** Per-run deploy salt: with the deployer it fixes the contract ID before deploying. */
  salt: string;
  contractId: string | null;
}

export interface JournalRecord {
  /** The complete file this run writes: the only record a resume accepts as its own. */
  content: string;
  /** What it replaces, or null if there was no record. */
  replaces: string | null;
}

/**
 * The run journal: written before anything is submitted and after every step, so
 * an interrupted run can be resumed without deploying twice or mixing runs.
 */
export interface Journal {
  journal: 1;
  /** stellar-cli network name, e.g. testnet. */
  network: string;
  /** deployments/stellar/<recordNetwork>.json */
  recordNetwork: string;
  networkPassphrase: string;
  sourceCommit: string;
  deployer: string;
  startedAt: string;
  contracts: JournalContract[];
  /** The canonical record, journaled before it is written; null until every contract verifies. */
  record: JournalRecord | null;
  recorded: boolean;
  initialized: boolean;
}

export interface StellarDeployDeps {
  networkPassphrase(): Promise<string>;
  /** The contract's instance entry, or null if there is no contract at that ID. */
  instance(contractId: string): Promise<ContractInstance | null>;
  deployerAddress(): Promise<string>;
  /** The ID `deploy(_, salt)` from this deployer creates. */
  expectedContractId(salt: string): Promise<string>;
  deploy(wasmPath: string, salt: string): Promise<string>;
  init(senderId: string, announcerId: string, admin: string): Promise<void>;
  /**
   * Full hash of the commit being deployed; throws if the tree is dirty. When
   * resuming, `run` is the journal, and files that recording it generated do not
   * count as changes.
   */
  sourceCommit(run?: Journal): Promise<string>;
  wasmHash(wasmPath: string): string;
  randomSalt(): string;
  /** The complete canonical record for these contracts, read from the chain. Writes nothing. */
  composeRecord(journal: Journal): Promise<string>;
  /** Write that record and everything generated from it. */
  writeRecord(recordNetwork: string, content: string): void;
  /** The record on disk, or null if there is none. */
  readRecord(recordNetwork: string): string | null;
  now(): string;
  log(line: string): void;
  /** Called after each step; tests throw here to simulate a crash. */
  step?(name: string): void;
}

export interface StellarDeployOptions {
  network: string;
  journalPath: string;
  /** contract name → wasm path, for every contract in STELLAR_CONTRACTS. */
  wasm: Map<string, string>;
  resume?: boolean;
  abandon?: boolean;
  dryRun?: boolean;
  force?: boolean;
}

export type Action =
  | { kind: 'deploy'; name: string }
  | { kind: 'reuse'; name: string; contractId: string }
  | { kind: 'adopt'; name: string; contractId: string }
  | { kind: 'record'; done: boolean }
  | { kind: 'init'; done: boolean };

export const recordNetworkOf = (network: string) => `stellar-${network}`;

/** Everything stealth-sender's `init` stores when it is given no asset policy or fee recipient. */
const INIT_KEYS = ['Announcer', 'Admin', 'FeeBasisPoints'];

const SALT = /^[0-9a-f]{64}$/;

export function readJournal(file: string): Journal {
  const j = JSON.parse(fs.readFileSync(file, 'utf8')) as Journal;
  const problems: string[] = [];
  if (j.journal !== 1) problems.push('unknown journal version');
  if (!COMMIT_PATTERN.test(j.sourceCommit ?? '')) problems.push('sourceCommit is not a full hash');
  for (const key of ['network', 'recordNetwork', 'networkPassphrase', 'deployer'] as const) {
    if (typeof j[key] !== 'string' || !j[key]) problems.push(`${key} is missing`);
  }
  if (j.recordNetwork !== recordNetworkOf(j.network)) {
    problems.push(`recordNetwork is ${j.recordNetwork}, expected ${recordNetworkOf(j.network)}`);
  }
  const names = (j.contracts ?? []).map((c) => c.name);
  if (names.join() !== STELLAR_CONTRACTS.join()) {
    problems.push(`contracts must be ${STELLAR_CONTRACTS.join(', ')} in order`);
  }
  for (const c of j.contracts ?? []) {
    if (!SALT.test(c.salt ?? '')) problems.push(`${c.name}: salt is not 32 hex bytes`);
    if (!/^0x[0-9a-f]{64}$/.test(c.wasmHash ?? '')) problems.push(`${c.name}: bad wasmHash`);
  }
  if (j.record && typeof j.record.content !== 'string') problems.push('record has no content');
  if (j.recorded && !j.record) problems.push('recorded, but the record is missing');
  if (problems.length)
    throw new Error(`${file} is not a valid run journal: ${problems.join('; ')}`);
  return j;
}

function writeJournal(file: string, journal: Journal): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(journal, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

const stamp = (iso: string) => iso.replace(/[:.]/g, '-');

/** Null when `content` records this run's network, commit and exactly its contracts, else why not. */
function contentProblem(journal: Journal, content: string): string | null {
  const record = JSON.parse(content) as Deployment;
  const matches =
    record.networkId === journal.networkPassphrase &&
    journal.contracts.every((c) => {
      const recorded = record.contracts.filter((r) => r.name === c.name);
      return (
        recorded.length === 1 &&
        recorded[0].id === c.contractId &&
        recorded[0].sourceCommit === journal.sourceCommit &&
        recorded[0].artifactHash.value === c.wasmHash
      );
    });
  return matches
    ? null
    : 'the journaled record does not describe this run (network, commit, contract IDs and wasm)';
}

/**
 * Null while the record on disk is, in full, the one this run journaled (or, if
 * the run had not got to writing it, the one it replaces), else why not.
 */
function recordProblem(journal: Journal, deps: StellarDeployDeps): string | null {
  if (!journal.record) return null;
  const { content, replaces } = journal.record;
  const wrong = contentProblem(journal, content);
  if (wrong) return wrong;
  const onDisk = deps.readRecord(journal.recordNetwork);
  if (onDisk === content || (!journal.recorded && onDisk === replaces)) return null;
  return (
    `deployments/stellar/${journal.recordNetwork}.json ${onDisk === null ? 'is missing' : 'is not the record this run wrote'}; ` +
    'restore it from "record.content" in the journal'
  );
}

/** Fails unless the resumed run is the same network, commit, deployer, artifacts and record. */
async function verifyContext(
  journal: Journal,
  opts: StellarDeployOptions,
  deps: StellarDeployDeps,
): Promise<void> {
  const problems: string[] = [];
  if (opts.network !== journal.network) {
    problems.push(`network is ${opts.network}, the journal is for ${journal.network}`);
  }
  const passphrase = await deps.networkPassphrase();
  if (passphrase !== journal.networkPassphrase) {
    problems.push(
      `RPC is network "${passphrase}", the journal is for "${journal.networkPassphrase}"`,
    );
  }
  const record = recordProblem(journal, deps);
  if (record) throw new Error(`cannot resume ${opts.journalPath}:\n  ${record}`);
  const commit = await deps.sourceCommit(journal);
  if (commit !== journal.sourceCommit) {
    problems.push(`HEAD is ${commit}, the run started from ${journal.sourceCommit}`);
  }
  const deployer = await deps.deployerAddress();
  if (deployer !== journal.deployer) {
    problems.push(`identity is ${deployer}, the run deployed as ${journal.deployer}`);
  }
  for (const c of journal.contracts) {
    const wasm = opts.wasm.get(c.name);
    if (!wasm) {
      problems.push(`${c.name}: no wasm given`);
      continue;
    }
    const hash = deps.wasmHash(wasm);
    if (hash !== c.wasmHash) {
      problems.push(`${c.name}: wasm hashes to ${hash}, the run deployed ${c.wasmHash}`);
    }
    // Deploy the file just hashed, not whatever is now at the path the run started with.
    c.wasmPath = wasm;
  }
  if (problems.length) {
    throw new Error(`cannot resume ${opts.journalPath}:\n  ${problems.join('\n  ')}`);
  }
}

/** Null when `contractId` is this run's contract on chain, else why not. */
async function onChainProblem(
  c: JournalContract,
  contractId: string,
  deps: StellarDeployDeps,
): Promise<string | null> {
  const expected = await deps.expectedContractId(c.salt);
  if (expected !== contractId) {
    return `${c.name}: ${contractId} is not the contract this deployer creates with the run's salt (${expected})`;
  }
  const instance = await deps.instance(contractId);
  if (!instance) return `${c.name}: no contract on chain at ${contractId}`;
  if (instance.wasmHash !== c.wasmHash) {
    return `${c.name}: ${contractId} runs wasm ${instance.wasmHash}, the run deploys ${c.wasmHash}`;
  }
  return null;
}

async function contractActions(journal: Journal, deps: StellarDeployDeps): Promise<Action[]> {
  const actions: Action[] = [];
  const problems: string[] = [];
  for (const c of journal.contracts) {
    if (c.contractId) {
      const why = await onChainProblem(c, c.contractId, deps);
      if (why) problems.push(why);
      else actions.push({ kind: 'reuse', name: c.name, contractId: c.contractId });
      continue;
    }
    // Deployed but the journal was not written: the salt says where it would be.
    const expected = await deps.expectedContractId(c.salt);
    const instance = await deps.instance(expected);
    if (!instance) {
      actions.push({ kind: 'deploy', name: c.name });
    } else if (instance.wasmHash !== c.wasmHash) {
      problems.push(
        `${c.name}: ${expected} already runs wasm ${instance.wasmHash}, the run deploys ${c.wasmHash}`,
      );
    } else {
      actions.push({ kind: 'adopt', name: c.name, contractId: expected });
    }
  }
  if (problems.length)
    throw new Error(`on-chain state does not match the run:\n  ${problems.join('\n  ')}`);
  return actions;
}

/**
 * true when stealth-sender is initialized as this run initializes it, false when
 * not yet. Always read from the chain: a journal that says it is initialized makes
 * a missing initialization an error, never a reason to skip the check.
 *
 * `init` takes no authorization, so anyone can call it first with this run's own
 * announcer and admin plus a fee or policy of theirs. The storage must therefore
 * hold what this run's init writes and nothing else.
 */
async function senderInitialized(
  journal: Journal,
  senderId: string,
  announcerId: string,
  deps: StellarDeployDeps,
): Promise<boolean> {
  const instance = await deps.instance(senderId);
  if (!instance) throw new Error(`stealth-sender: no contract on chain at ${senderId}`);
  const announcer = storedUnderVariant(instance, 'Announcer');
  if (!announcer && !journal.initialized && !instance.storage.length) return false;
  if (!announcer && journal.initialized) {
    throw new Error(
      `stealth-sender ${senderId} is not initialized on chain, but the journal says this run initialized it`,
    );
  }
  const admin = storedUnderVariant(instance, 'Admin');
  const fee = storedUnderVariant(instance, 'FeeBasisPoints');
  const problems: string[] = [];
  if (announcer?.type !== 'address' || announcer.value !== announcerId) {
    problems.push(`its announcer is ${JSON.stringify(announcer)}, expected ${announcerId}`);
  }
  if (admin?.type !== 'address' || admin.value !== journal.deployer) {
    problems.push(`its admin is ${JSON.stringify(admin)}, expected ${journal.deployer}`);
  }
  if (fee?.type !== 'u32' || fee.value !== 0) {
    problems.push(`its fee is ${JSON.stringify(fee)}, expected 0`);
  }
  for (const [key] of instance.storage) {
    const name = variantName(key);
    if (name === null || !INIT_KEYS.includes(name)) {
      problems.push(`it holds ${name ?? JSON.stringify(key)}, which this run does not set`);
    }
  }
  if (!journal.recorded) problems.push('it was initialized before the run recorded it');
  if (problems.length) {
    throw new Error(
      `stealth-sender ${senderId} is not initialized as this run initializes it: ${problems.join('; ')}`,
    );
  }
  return true;
}

/** Whether the record on disk is the one the journaled run wrote. Never blocks abandoning. */
function leavesRecord(opts: StellarDeployOptions, deps: StellarDeployDeps): boolean {
  try {
    const { record, recordNetwork } = readJournal(opts.journalPath);
    return record !== null && deps.readRecord(recordNetwork) === record.content;
  } catch {
    return false;
  }
}

export function describe(action: Action, journal: Journal): string {
  switch (action.kind) {
    case 'deploy':
      return `deploy  ${action.name} (new contract, salt ${journal.contracts.find((c) => c.name === action.name)!.salt.slice(0, 12)}…)`;
    case 'reuse':
      return `reuse   ${action.name} ${action.contractId} (journaled; wasm, deployer and salt verified on chain)`;
    case 'adopt':
      return `adopt   ${action.name} ${action.contractId} (deployed by this run but not journaled; verified on chain)`;
    case 'record':
      return action.done
        ? `skip    record deployments/stellar/${journal.recordNetwork}.json (already written by this run)`
        : `record  deployments/stellar/${journal.recordNetwork}.json once every contract is verified`;
    case 'init':
      return action.done
        ? "skip    stealth-sender init (already initialized with this run's announcer and admin)"
        : "init    stealth-sender with this run's stealth-announcer";
  }
}

/**
 * Deploy, record and initialize the Stellar contracts, journaling every step.
 * With an unfinished journal it refuses to start unless told to resume (after
 * checking network, commit, deployer, artifacts and every journaled contract on
 * chain) or to abandon it. The canonical record is written only once every
 * contract is verified on chain. Returns the planned actions.
 */
export async function deployStellar(
  opts: StellarDeployOptions,
  deps: StellarDeployDeps,
): Promise<Action[]> {
  const step = deps.step ?? (() => {});
  const exists = fs.existsSync(opts.journalPath);

  if (opts.abandon) {
    if (!exists) throw new Error(`no unfinished run at ${opts.journalPath}`);
    const to = `${opts.journalPath.replace(/\.json$/, '')}.abandoned-${stamp(deps.now())}.json`;
    const recordStays = leavesRecord(opts, deps);
    if (!opts.dryRun) fs.renameSync(opts.journalPath, to);
    deps.log(
      `${opts.dryRun ? 'would move' : 'moved'} ${opts.journalPath} to ${to}; nothing on chain was changed`,
    );
    if (recordStays) {
      deps.log(
        `deployments/stellar/${recordNetworkOf(opts.network)}.json still describes this run; ` +
          'before deploying again, restore or delete it and restore the files generated from it',
      );
    }
    return [];
  }

  let journal: Journal;
  let fresh = false;
  if (exists) {
    journal = readJournal(opts.journalPath);
    if (!opts.resume) {
      throw new Error(
        `an unfinished run (started ${journal.startedAt} from ${journal.sourceCommit}) is journaled at ${opts.journalPath}. ` +
          'Pass --resume to continue it after verification, or --abandon to discard the journal.',
      );
    }
    await verifyContext(journal, opts, deps);
  } else {
    if (opts.resume) throw new Error(`nothing to resume: no journal at ${opts.journalPath}`);
    const recordNetwork = recordNetworkOf(opts.network);
    if (deps.readRecord(recordNetwork) !== null && !opts.force) {
      throw new Error(
        `deployments/stellar/${recordNetwork}.json already exists; pass --force to deploy a new set over it`,
      );
    }
    const contracts: JournalContract[] = [];
    for (const name of STELLAR_CONTRACTS) {
      const wasmPath = opts.wasm.get(name);
      if (!wasmPath) throw new Error(`no wasm given for ${name}`);
      contracts.push({
        name,
        wasmPath,
        wasmHash: deps.wasmHash(wasmPath),
        salt: deps.randomSalt(),
        contractId: null,
      });
    }
    journal = {
      journal: 1,
      network: opts.network,
      recordNetwork,
      networkPassphrase: await deps.networkPassphrase(),
      sourceCommit: await deps.sourceCommit(),
      deployer: await deps.deployerAddress(),
      startedAt: deps.now(),
      contracts,
      record: null,
      recorded: false,
      initialized: false,
    };
    fresh = true;
  }

  const actions = fresh
    ? journal.contracts.map((c): Action => ({ kind: 'deploy', name: c.name }))
    : await contractActions(journal, deps);
  const idOf = (name: string) => {
    const a = actions.find((x) => 'name' in x && x.name === name);
    return a && 'contractId' in a ? a.contractId : null;
  };
  const sender = idOf('stealth-sender');
  const announcer = idOf('stealth-announcer');
  const initDone =
    sender && announcer ? await senderInitialized(journal, sender, announcer, deps) : false;
  actions.push({ kind: 'record', done: journal.recorded }, { kind: 'init', done: initDone });

  deps.log(
    `${fresh ? 'new run' : `resuming run started ${journal.startedAt}`} on ${journal.network} from ${journal.sourceCommit} as ${journal.deployer}:`,
  );
  for (const a of actions) deps.log(`  ${describe(a, journal)}`);
  if (opts.dryRun) return actions;

  const save = () => writeJournal(opts.journalPath, journal);
  if (fresh) {
    save();
    step('journal-created');
  }

  for (const action of actions) {
    if (action.kind !== 'deploy' && action.kind !== 'adopt') continue;
    const c = journal.contracts.find((x) => x.name === action.name)!;
    let id: string;
    if (action.kind === 'deploy') {
      id = await deps.deploy(c.wasmPath, c.salt);
      step(`deployed:${c.name}`);
    } else {
      id = action.contractId;
    }
    const why = await onChainProblem(c, id, deps);
    if (why) throw new Error(`deployment did not verify, nothing recorded: ${why}`);
    c.contractId = id;
    save();
    step(`journaled:${c.name}`);
  }

  // Every contract again, as the record will name it: nothing is recorded unless all verify.
  const problems: string[] = [];
  for (const c of journal.contracts) {
    const why = c.contractId
      ? await onChainProblem(c, c.contractId, deps)
      : `${c.name}: not deployed`;
    if (why) problems.push(why);
  }
  if (problems.length)
    throw new Error(`not recording, contracts did not verify:\n  ${problems.join('\n  ')}`);

  if (!journal.recorded) {
    // Before init: the recorder reads each deployment ledger from the instance entry.
    if (!journal.record) {
      const content = await deps.composeRecord(journal);
      const wrong = contentProblem(journal, content);
      if (wrong) throw new Error(`not recording: ${wrong}`);
      journal.record = { content, replaces: deps.readRecord(journal.recordNetwork) };
      save();
      step('journaled:record-content');
    }
    deps.writeRecord(journal.recordNetwork, journal.record.content);
    step('recorded');
    journal.recorded = true;
    save();
    step('journaled:record');
  } else {
    // The record is already this run's; rebuild what is generated from it, in case that was reverted.
    deps.writeRecord(journal.recordNetwork, journal.record!.content);
  }

  const senderId = journal.contracts.find((c) => c.name === 'stealth-sender')!.contractId!;
  const announcerId = journal.contracts.find((c) => c.name === 'stealth-announcer')!.contractId!;
  // Also when init is journaled: a run completes only on the admin and announcer now on chain.
  if (!(await senderInitialized(journal, senderId, announcerId, deps))) {
    await deps.init(senderId, announcerId, journal.deployer);
    step('initialized');
    if (!(await senderInitialized(journal, senderId, announcerId, deps))) {
      throw new Error(`stealth-sender ${senderId} is still not initialized after init`);
    }
  }
  if (!journal.initialized) {
    journal.initialized = true;
    save();
    step('journaled:init');
  }

  const done = `${opts.journalPath.replace(/\.json$/, '')}.complete-${stamp(deps.now())}.json`;
  fs.renameSync(opts.journalPath, done);
  deps.log(`run complete; journal kept at ${done}`);
  return actions;
}
