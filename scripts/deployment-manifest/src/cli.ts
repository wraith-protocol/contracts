import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { sha256Hex } from './hash.js';
import { changedSources } from './run-output.js';
import {
  STELLAR_CONTRACTS,
  deployStellar,
  recordNetworkOf,
  type StellarDeployDeps,
} from './stellar-deploy.js';
import { decodeInstanceEntry } from './stellar-xdr.js';
import { CONSUMERS } from './consumers.js';
import {
  buildManifest,
  loadRecords,
  readRecord,
  readManifest,
  serialize,
  coverageErrors,
  validateDeployment,
  validateManifest,
  type Chain,
  type Contract,
  type Deployment,
  type Undeployed,
} from './manifest.js';
import { MANIFEST_PATH, REPO_ROOT, recordPath, repoPath } from './paths.js';
import { SourceSession, candidateCommits, dirtyPaths, resolveSourceCommit } from './provenance.js';
import { ckbNetworkId, recordCkbScript } from './record/ckb.js';
import { evmNetworkId, recordEvmContract } from './record/evm.js';
import { recordSolanaProgram, solanaNetworkId } from './record/solana.js';
import {
  recordStellarContract,
  stellarInstance,
  stellarNetworkId,
  wasmHashFromInstanceEntry,
} from './record/stellar.js';
import {
  generateSubgraph,
  generatedNetwork,
  SUBGRAPH_MANIFEST,
  SUBGRAPH_TEMPLATE,
} from './subgraph.js';

const USAGE = `Usage: tsx src/cli.ts <command>

  build     Build deployments/manifest.json from deployments/<chain>/<network>.json
            and regenerate the README block, stellar/contract-ids.json and the
            subgraph instant configs.
  check     Fail if a record is invalid, the manifest is stale, or any checked-in
            consumer disagrees with it. Offline; this is what CI runs.
  verify    Re-read every deployment from its chain and compare IDs, heights and
            artifact hashes. Needs network access.
  subgraph --network <slug>
            Write evm/subgraph/subgraph.yaml from evm/subgraph/subgraph.template.yaml
            and deployments/evm/<slug>.json. Fails, naming each one, if a contract
            the template indexes or its start block is not recorded.
  subgraph --check
            Fail unless evm/subgraph/subgraph.yaml is what --network would write now
            for the network it names. The evm/subgraph deploy scripts run it first.
  record <evm|stellar|solana|ckb> --network <slug> --rpc <https-url> [targets...]
            Read deployments from the chain and write deployments/<chain>/<network>.json,
            merging with any existing record, then run build.
    evm      --contract Name=0xAddress[@0xDeployTx] [--abi Name=path]
    stellar  --contract name=CContractId --wasm name=path/to.wasm [--deployer G...]
    solana   --program name=ProgramId
    ckb      --script name=0xTxHash:index:hashType[:external]
    evm      --undeployed Name=reason   mark a supported contract as not deployed on
                                        this network (repeatable). Recording a contract
                                        removes it from the undeployed list.
    common   --recorded-by deploy-script|chain-query  --source-commit <sha|HEAD>
             --version <semver> | --version name=<semver>   (repeatable)
             --public-rpc <https-url>   stored as rpcUrl for \`verify\`. --rpc is never
                                        stored, so it may carry an API key.
             --unverifiable-reason <text>   why no source commit is recorded
            deploy-script records need --source-commit (HEAD or a full hash), a clean
            working tree, and a build of that commit that reproduces the artifact hash.
  verify-source [--chain <chain>] [--network <slug>] [--contract <name>]
            Rebuild every source-verified contract from its recorded commit and fail
            unless the build reproduces the recorded artifact hash. Needs the chain's
            toolchain (and network access for EVM contracts with immutables).
  deploy-stellar --network <testnet|futurenet|mainnet> --identity <name> --rpc <https-url>
                 --wasm name=path (each of ${STELLAR_CONTRACTS.join(', ')})
                 [--public-rpc <https-url>] [--version name=<semver>]
                 [--dry-run] [--resume | --abandon] [--force]
            Deploy, record and initialize the Stellar contracts, journaling each step
            in stellar/.deploy/stellar-<network>.journal.json. An unfinished run must
            be resumed (network, commit, deployer, wasm and every journaled contract are
            verified first) or abandoned. The record is written only once every contract
            verifies on chain. --dry-run prints the reuse and deploy plan and changes nothing.
  attest <evm|stellar|solana|ckb> --network <slug> --contract <name>
         (--commit <full-sha> | --search [--max <n>])
            Backfill: if building the commit reproduces the recorded artifact hash,
            record it as source-verified. --search tries the commits that touched the
            chain's sources before the deployment, newest first.
`;

const userPath = (p: string) => path.resolve(process.env.INIT_CWD ?? process.cwd(), p);

function pairs(values: string[] | undefined, flag: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const value of values ?? []) {
    const eq = value.indexOf('=');
    if (eq < 1) throw new Error(`${flag} expects name=value, got "${value}"`);
    map.set(value.slice(0, eq), value.slice(eq + 1));
  }
  return map;
}

function fail(lines: string[]): never {
  for (const line of lines) console.error(`  ✗ ${line}`);
  process.exit(1);
}

function build(): void {
  const { records, errors } = loadRecords();
  if (errors.length) fail(errors);
  const manifest = buildManifest(records.map((r) => r.deployment));
  const manifestErrors = validateManifest(manifest);
  if (manifestErrors.length) fail(manifestErrors);
  fs.writeFileSync(MANIFEST_PATH, serialize(manifest));
  console.log(`✓ ${path.relative(REPO_ROOT, MANIFEST_PATH)} (${records.length} deployments)`);
  for (const consumer of CONSUMERS) {
    if (consumer.write?.(manifest)) console.log(`✓ updated ${consumer.name}`);
  }
}

function check(): void {
  const { records, errors } = loadRecords();
  const problems = [...errors];
  const expected = serialize(buildManifest(records.map((r) => r.deployment)));
  if (!fs.existsSync(MANIFEST_PATH)) {
    problems.push('deployments/manifest.json is missing (run `npm run build`)');
  } else {
    const manifest = readManifest();
    problems.push(...validateManifest(manifest).map((e) => `deployments/manifest.json: ${e}`));
    if (fs.readFileSync(MANIFEST_PATH, 'utf8') !== expected) {
      problems.push(
        'deployments/manifest.json is out of date with deployments/<chain>/*.json (run `npm run build`)',
      );
    }
    for (const consumer of CONSUMERS) problems.push(...consumer.check(manifest));

    const unverifiable = manifest.deployments.flatMap((d) =>
      d.contracts
        .filter((c) => c.provenance?.status === 'unverifiable')
        .map((c) => `${d.network}/${c.name}`),
    );
    if (unverifiable.length) {
      console.log(
        `ℹ unverifiable historical records (source commit unproven): ${unverifiable.join(', ')}`,
      );
    }
  }
  if (problems.length) {
    console.error(`Deployment manifest check failed (${problems.length}):`);
    fail(problems);
  }
  console.log(
    `✓ manifest valid; ${records.length} deployments; ${CONSUMERS.length} consumers agree`,
  );
}

function subgraph(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    options: { network: { type: 'string' }, check: { type: 'boolean', default: false } },
  });
  if (values.check === Boolean(values.network)) {
    throw new Error('subgraph takes either --network <slug> or --check');
  }
  const out = repoPath(SUBGRAPH_MANIFEST);

  if (values.network) {
    const { manifest, errors } = generateSubgraph(values.network);
    if (manifest === null) {
      console.error(`Cannot generate ${SUBGRAPH_MANIFEST} for ${values.network}:`);
      fail(errors);
    }
    fs.writeFileSync(out, manifest);
    console.log(`✓ ${SUBGRAPH_MANIFEST} for ${values.network}`);
    return;
  }

  if (!fs.existsSync(out)) {
    fail([
      `${SUBGRAPH_MANIFEST} has not been generated (run \`npm run manifest -- --network <network>\` in evm/subgraph)`,
    ]);
  }
  const current = fs.readFileSync(out, 'utf8');
  const network = generatedNetwork(current);
  if (!network) fail([`${SUBGRAPH_MANIFEST} does not name exactly one network; regenerate it`]);
  const { manifest, errors } = generateSubgraph(network);
  if (manifest === null) {
    console.error(`${SUBGRAPH_MANIFEST} can no longer be generated for ${network}:`);
    fail(errors);
  }
  if (manifest !== current) {
    fail([
      `${SUBGRAPH_MANIFEST} differs from ${SUBGRAPH_TEMPLATE} and deployments/evm/${network}.json (run \`npm run manifest -- --network ${network}\`)`,
    ]);
  }
  console.log(`✓ ${SUBGRAPH_MANIFEST} is current for ${network}`);
}

type TargetArgs = Partial<
  Record<'contract' | 'program' | 'script' | 'wasm' | 'abi' | 'deployer', string[]>
>;

async function recordContracts(chain: Chain, rpc: string, args: TargetArgs, existing?: Deployment) {
  const out: Array<Omit<Contract, 'version' | 'sourceCommit'>> = [];
  if (chain === 'evm') {
    const abis = pairs(args.abi, '--abi');
    for (const [name, value] of pairs(args.contract, '--contract')) {
      const [address, txHash] = value.split('@');
      out.push(await recordEvmContract(rpc, { name, address, txHash, abiPath: abis.get(name) }));
    }
  } else if (chain === 'solana') {
    for (const [name, id] of pairs(args.program, '--program'))
      out.push(await recordSolanaProgram(rpc, name, id));
  } else if (chain === 'ckb') {
    for (const [name, value] of pairs(args.script, '--script')) {
      const [txHash, index, hashType, external] = value.split(':');
      if (!['data', 'data1', 'data2', 'type'].includes(hashType))
        throw new Error(`--script ${name}: bad hashType "${hashType}"`);
      out.push(
        await recordCkbScript(rpc, {
          name,
          txHash,
          index: Number(index),
          hashType: hashType as 'data',
          external: external === 'external',
        }),
      );
    }
  } else {
    const wasm = pairs(args.wasm, '--wasm');
    for (const [name, contractId] of pairs(args.contract, '--contract')) {
      const wasmPath = wasm.get(name);
      if (!wasmPath) throw new Error(`--contract ${name} needs --wasm ${name}=<path>`);
      out.push(
        await recordStellarContract(rpc, {
          name,
          contractId,
          wasmPath: userPath(wasmPath),
          deployer: args.deployer?.[0],
        }),
      );
    }
  }
  if (!out.length && !existing) throw new Error('nothing to record');
  return out;
}

const NETWORK_ID: Record<Chain, (rpc: string) => Promise<string>> = {
  evm: evmNetworkId,
  stellar: stellarNetworkId,
  solana: solanaNetworkId,
  ckb: ckbNetworkId,
};

/** Read the deployments `record` was asked for and return the complete new record. */
async function composeRecord(chain: Chain, argv: string[]): Promise<Deployment> {
  const { values } = parseArgs({
    args: argv,
    options: {
      network: { type: 'string' },
      rpc: { type: 'string' },
      contract: { type: 'string', multiple: true },
      program: { type: 'string', multiple: true },
      script: { type: 'string', multiple: true },
      wasm: { type: 'string', multiple: true },
      abi: { type: 'string', multiple: true },
      deployer: { type: 'string', multiple: true },
      undeployed: { type: 'string', multiple: true },
      'recorded-by': { type: 'string', default: 'chain-query' },
      'source-commit': { type: 'string' },
      version: { type: 'string', multiple: true },
      'public-rpc': { type: 'string' },
      'unverifiable-reason': { type: 'string' },
    },
  });
  if (!values.network || !values.rpc) throw new Error('--network and --rpc are required');

  const file = recordPath(chain, values.network);
  const existing: Deployment | undefined = fs.existsSync(file)
    ? JSON.parse(fs.readFileSync(file, 'utf8'))
    : undefined;
  const networkId = await NETWORK_ID[chain](values.rpc);
  if (existing && existing.networkId !== networkId) {
    throw new Error(
      `${values.rpc} is network ${networkId}, but ${path.relative(REPO_ROOT, file)} is ${existing.networkId}`,
    );
  }

  const recordedBy = values['recorded-by'] as Deployment['recordedBy'];
  if (recordedBy !== 'deploy-script' && recordedBy !== 'chain-query') {
    throw new Error(`--recorded-by must be deploy-script or chain-query, got "${recordedBy}"`);
  }
  let sourceCommit: string | null = null;
  if (values['source-commit'] !== undefined) {
    sourceCommit = resolveSourceCommit(values['source-commit']);
  } else if (recordedBy === 'deploy-script') {
    throw new Error(
      'records written by a deploy script need --source-commit (HEAD or a full hash)',
    );
  }
  if (sourceCommit && recordedBy === 'deploy-script') {
    const dirty = dirtyPaths();
    if (dirty.length) {
      throw new Error(
        `working tree has uncommitted changes, so ${sourceCommit} is not what was built:\n${dirty.join('\n')}`,
      );
    }
  }

  const versions = new Map<string, string>();
  let defaultVersion: string | null = null;
  for (const v of values.version ?? []) {
    if (v.includes('=')) versions.set(v.slice(0, v.indexOf('=')), v.slice(v.indexOf('=') + 1));
    else defaultVersion = v;
  }

  const recorded = await recordContracts(chain, values.rpc, values, existing);
  const contracts = new Map((existing?.contracts ?? []).map((c) => [c.name, c]));
  const session = new SourceSession();
  const unproven: string[] = [];
  try {
    for (const { name, id, ...rest } of recorded) {
      if (rest.external) {
        contracts.set(name, { name, id, version: null, sourceCommit: null, ...rest });
        continue;
      }
      const previous = contracts.get(name);
      const sameArtifact = previous?.artifactHash.value === rest.artifactHash.value;
      const version =
        versions.get(name) ?? defaultVersion ?? (sameArtifact ? previous!.version : null);
      let commit = sourceCommit;
      let provenance: Contract['provenance'];
      if (commit) {
        const why = await session.check(
          chain,
          { name, id, sourceCommit: commit, ...rest },
          values.rpc,
        );
        if (why) unproven.push(`${name}: ${why}`);
        provenance = { status: 'source-verified' };
      } else if (sameArtifact && previous?.provenance) {
        // Same bytes as before: what was proven about them still holds.
        commit = previous.sourceCommit;
        provenance = previous.provenance;
      } else {
        provenance = {
          status: 'unverifiable',
          reason:
            values['unverifiable-reason'] ??
            'Recorded from chain state without a source commit; no build has been shown to reproduce the artifact hash.',
        };
      }
      contracts.set(name, { name, id, version, sourceCommit: commit, provenance, ...rest });
    }
  } finally {
    session.dispose();
  }
  if (unproven.length) fail(unproven.map((u) => `source commit does not reproduce: ${u}`));

  const recordedNames = new Set(recorded.map((c) => c.name));
  const undeployed = new Map<string, Undeployed>(
    (existing?.undeployed ?? []).filter((u) => !recordedNames.has(u.name)).map((u) => [u.name, u]),
  );
  for (const [name, reason] of pairs(values.undeployed, '--undeployed')) {
    if (recordedNames.has(name))
      throw new Error(`${name} cannot be both recorded and --undeployed`);
    undeployed.set(name, { name, reason });
  }

  const deployment: Deployment = {
    chain,
    network: values.network,
    networkId,
    ...((values['public-rpc'] ?? existing?.rpcUrl)
      ? { rpcUrl: values['public-rpc'] ?? existing?.rpcUrl }
      : {}),
    recordedBy,
    contracts: [...contracts.values()],
    ...(undeployed.size ? { undeployed: [...undeployed.values()] } : {}),
  };
  const errors = validateDeployment(deployment);
  if (!errors.length) errors.push(...coverageErrors(deployment));
  if (errors.length) fail(errors);
  console.log(
    `✓ ${path.relative(REPO_ROOT, file)}: ${recorded.map((c) => c.name).join(', ') || 'no new contracts'}` +
      (undeployed.size ? ` (undeployed: ${[...undeployed.keys()].join(', ')})` : ''),
  );
  return deployment;
}

function writeRecord(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  build();
}

async function record(chain: Chain, argv: string[]): Promise<void> {
  const deployment = await composeRecord(chain, argv);
  writeRecord(recordPath(chain, deployment.network), serialize(deployment));
}

async function verify(): Promise<void> {
  const manifest = readManifest();
  // Every supported contract must have an explicit record before anything is read from a chain.
  const invalid = validateManifest(manifest);
  if (invalid.length) fail(invalid);
  const problems: string[] = [];
  for (const d of manifest.deployments) {
    if (!d.rpcUrl) {
      console.log(`- ${d.chain}/${d.network}: no rpcUrl, skipped`);
      continue;
    }
    const networkId = await NETWORK_ID[d.chain](d.rpcUrl);
    if (networkId !== d.networkId)
      problems.push(`${d.network}: RPC reports network ${networkId}, manifest has ${d.networkId}`);
    for (const c of d.contracts) {
      const where = `${d.network}/${c.name}`;
      try {
        if (d.chain === 'stellar') {
          const entry = await stellarInstance(d.rpcUrl, c.id);
          const hash = entry && wasmHashFromInstanceEntry(entry.xdr);
          if (hash !== c.artifactHash.value)
            problems.push(
              `${where}: on-chain wasm hash ${hash}, manifest has ${c.artifactHash.value}`,
            );
          else console.log(`✓ ${where}: on-chain wasm hash ${hash}`);
          continue;
        }
        const live =
          d.chain === 'evm'
            ? await recordEvmContract(d.rpcUrl, {
                name: c.name,
                address: c.id,
                txHash: c.deployment.txHash ?? undefined,
                abiPath: c.abi?.path,
              })
            : d.chain === 'solana'
              ? await recordSolanaProgram(d.rpcUrl, c.name, c.id)
              : await recordCkbScript(d.rpcUrl, {
                  name: c.name,
                  ...c.ckb!.cellDep,
                  hashType: c.ckb!.hashType,
                  external: c.external,
                });
        if (live.id.toLowerCase() !== c.id.toLowerCase())
          problems.push(`${where}: on-chain id ${live.id}, manifest has ${c.id}`);
        if (live.artifactHash.value !== c.artifactHash.value) {
          problems.push(
            `${where}: on-chain artifact hash ${live.artifactHash.value}, manifest has ${c.artifactHash.value}`,
          );
        }
        if (live.deployment.height !== c.deployment.height) {
          problems.push(
            `${where}: on-chain height ${live.deployment.height}, manifest has ${c.deployment.height}`,
          );
        }
      } catch (err) {
        problems.push(`${where}: ${(err as Error).message}`);
      }
      console.log(`- ${where}`);
    }
  }
  if (problems.length) fail(problems);
  console.log('✓ every deployment matches its chain');
}

async function verifySource(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      chain: { type: 'string' },
      network: { type: 'string' },
      contract: { type: 'string' },
    },
  });
  const manifest = readManifest();
  const session = new SourceSession();
  const problems: string[] = [];
  let checked = 0;
  try {
    for (const d of manifest.deployments) {
      if (values.chain && d.chain !== values.chain) continue;
      if (values.network && d.network !== values.network) continue;
      for (const c of d.contracts) {
        if (c.external || (values.contract && c.name !== values.contract)) continue;
        const where = `${d.network}/${c.name}`;
        if (c.provenance?.status === 'chain-verified') {
          console.log(
            `- ${where}: chain-verified artifact, source commit unavailable (${c.provenance.reason})`,
          );
          continue;
        }
        if (c.provenance?.status !== 'source-verified') {
          console.log(
            `- ${where}: unverifiable historical record, skipped (${c.provenance?.reason ?? 'no provenance'})`,
          );
          continue;
        }
        checked++;
        const why = await session.check(d.chain, c, d.rpcUrl);
        if (why) problems.push(`${where}: ${why}`);
        else console.log(`✓ ${where}: ${c.sourceCommit} reproduces ${c.artifactHash.value}`);
      }
    }
  } finally {
    session.dispose();
  }
  if (problems.length) fail(problems);
  console.log(`✓ ${checked} source-verified contract(s) reproduce their artifact hash`);
}

async function attest(chain: Chain, argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      network: { type: 'string' },
      contract: { type: 'string' },
      commit: { type: 'string' },
      search: { type: 'boolean', default: false },
      max: { type: 'string', default: '20' },
    },
  });
  if (!values.network || !values.contract) throw new Error('--network and --contract are required');
  if (Boolean(values.commit) === values.search)
    throw new Error('pass exactly one of --commit or --search');

  const file = recordPath(chain, values.network);
  const { deployment, errors } = readRecord(chain, file);
  if (!deployment || errors.length) fail(errors);
  const contract = deployment!.contracts.find((c) => c.name === values.contract);
  if (!contract) throw new Error(`${values.contract} is not in ${path.relative(REPO_ROOT, file)}`);
  if (contract.external) throw new Error(`${contract.name} is external: Wraith does not build it`);

  const candidates = values.commit
    ? [resolveSourceCommit(values.commit)]
    : candidateCommits(chain, contract.deployment.timestamp, Number(values.max));
  if (!candidates.length)
    throw new Error('no candidate commits (shallow clone? try `git fetch --unshallow`)');

  const session = new SourceSession();
  let proven: string | null = null;
  const misses: string[] = [];
  try {
    for (const commit of candidates) {
      console.log(`… trying ${commit}`);
      const why = await session.check(
        chain,
        { ...contract, sourceCommit: commit },
        deployment!.rpcUrl,
      );
      if (!why) {
        proven = commit;
        break;
      }
      misses.push(`${commit}: ${why}`);
    }
  } finally {
    session.dispose();
  }
  if (!proven) {
    console.error(`No commit reproduces ${contract.name}; the record stays unverifiable.`);
    fail(misses);
  }
  contract.sourceCommit = proven;
  contract.provenance = { status: 'source-verified' };
  const bad = validateDeployment(deployment!);
  if (bad.length) fail(bad);
  fs.writeFileSync(file, serialize(deployment));
  console.log(`✓ ${contract.name} is source-verified at ${proven}`);
  build();
}

async function deployStellarCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      network: { type: 'string' },
      identity: { type: 'string' },
      rpc: { type: 'string' },
      'public-rpc': { type: 'string' },
      wasm: { type: 'string', multiple: true },
      version: { type: 'string', multiple: true },
      'dry-run': { type: 'boolean', default: false },
      resume: { type: 'boolean', default: false },
      abandon: { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
    },
  });
  const { network, identity, rpc } = values;
  if (!network || !/^[a-z0-9-]+$/.test(network)) throw new Error('--network <name> is required');
  if (values.resume && values.abandon)
    throw new Error('pass at most one of --resume and --abandon');
  if (!values.abandon && (!identity || !rpc)) throw new Error('--identity and --rpc are required');
  const wasm = new Map([...pairs(values.wasm, '--wasm')].map(([k, v]) => [k, userPath(v)]));

  const cli = process.env.STELLAR_CLI ?? 'stellar';
  const stellar = (...args: string[]) =>
    execFileSync(cli, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    }).trim();
  const lastLine = (out: string) => out.split('\n').pop()!.trim();

  const deps: StellarDeployDeps = {
    networkPassphrase: () => stellarNetworkId(rpc!),
    async instance(contractId) {
      const entry = await stellarInstance(rpc!, contractId);
      return entry ? decodeInstanceEntry(entry.xdr) : null;
    },
    deployerAddress: async () => lastLine(stellar('keys', 'address', identity!)),
    expectedContractId: async (salt) =>
      lastLine(
        stellar(
          'contract',
          'id',
          'wasm',
          '--salt',
          salt,
          '--source-account',
          identity!,
          '--network',
          network,
        ),
      ),
    deploy: async (wasmPath, salt) =>
      lastLine(
        stellar(
          'contract',
          'deploy',
          '--wasm',
          wasmPath,
          '--salt',
          salt,
          '--source-account',
          identity!,
          '--network',
          network,
        ),
      ),
    async init(senderId, announcerId, admin) {
      stellar(
        'contract',
        'invoke',
        '--id',
        senderId,
        '--source-account',
        identity!,
        '--network',
        network,
        '--',
        'init',
        '--announcer',
        announcerId,
        '--fee-basis-points',
        '0',
        '--admin',
        admin,
      );
    },
    async sourceCommit(run) {
      const dirty = changedSources(run);
      if (dirty.length) {
        throw new Error(`working tree has uncommitted changes:\n${dirty.join('\n')}`);
      }
      return resolveSourceCommit('HEAD');
    },
    wasmHash: (p) => sha256Hex(fs.readFileSync(p)),
    randomSalt: () => randomBytes(32).toString('hex'),
    async composeRecord(journal) {
      const args = [
        '--network',
        journal.recordNetwork,
        '--rpc',
        rpc!,
        ...(values['public-rpc'] ? ['--public-rpc', values['public-rpc']] : []),
        '--recorded-by',
        'deploy-script',
        '--source-commit',
        journal.sourceCommit,
        '--deployer',
        journal.deployer,
        ...journal.contracts.flatMap((c) => [
          '--contract',
          `${c.name}=${c.contractId}`,
          '--wasm',
          `${c.name}=${c.wasmPath}`,
        ]),
        ...(values.version ?? []).flatMap((v) => ['--version', v]),
      ];
      return serialize(await composeRecord('stellar', args));
    },
    writeRecord: (recordNetwork, content) =>
      writeRecord(recordPath('stellar', recordNetwork), content),
    readRecord(recordNetwork) {
      const file = recordPath('stellar', recordNetwork);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    },
    now: () => new Date().toISOString(),
    log: (line) => console.log(line),
  };

  await deployStellar(
    {
      network,
      journalPath: repoPath('stellar', '.deploy', `${recordNetworkOf(network)}.journal.json`),
      wasm,
      resume: values.resume,
      abandon: values.abandon,
      dryRun: values['dry-run'],
      force: values.force,
    },
    deps,
  );
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'build') return build();
  if (command === 'check') return check();
  if (command === 'verify') return verify();
  if (command === 'verify-source') return verifySource(rest);
  if (command === 'attest' && ['evm', 'stellar', 'solana', 'ckb'].includes(rest[0])) {
    return attest(rest[0] as Chain, rest.slice(1));
  }
  if (command === 'subgraph') return subgraph(rest);
  if (command === 'deploy-stellar') return deployStellarCommand(rest);
  if (command === 'record' && ['evm', 'stellar', 'solana', 'ckb'].includes(rest[0])) {
    return record(rest[0] as Chain, rest.slice(1));
  }
  console.error(USAGE);
  process.exit(command ? 1 : 0);
}

main().catch((err) => {
  console.error(`✗ ${(err as Error).message}`);
  process.exit(1);
});
