import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ckbHashHex, fromHex, keccak256Hex, sha256Hex } from './hash.js';
import { COMMIT_PATTERN, commitError, type Chain, type Contract } from './manifest.js';
import { REPO_ROOT } from './paths.js';
import { jsonRpc } from './record/rpc.js';
import { normalizeProgramElf, readProgramAccount, type ProgramAccount } from './record/solana.js';
import { programDataAddress } from './solana-address.js';

/* -------------------------------------------------------------------------- */
/* Git helpers                                                                 */
/* -------------------------------------------------------------------------- */

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/**
 * Turn `--source-commit` into a full 40-hex commit that exists in this repository.
 * Only `HEAD` or a full hash is accepted: short hashes, branch names and tags are
 * ambiguous or movable, so they are not provenance.
 */
export function resolveSourceCommit(input: string, repoRoot = REPO_ROOT): string {
  let commit = input;
  if (input === 'HEAD') {
    commit = git(['rev-parse', 'HEAD'], repoRoot);
  } else {
    commit = input.toLowerCase();
    const problem = commitError(commit);
    if (problem) throw new Error(`--source-commit ${problem} (or pass HEAD)`);
  }
  try {
    git(['cat-file', '-e', `${commit}^{commit}`], repoRoot);
  } catch {
    throw new Error(
      `--source-commit ${commit} is not a commit in this repository (shallow clone? try \`git fetch --unshallow\`)`,
    );
  }
  return commit;
}

/** Tracked files with uncommitted changes. A dirty tree means HEAD is not what was built. */
export function dirtyFiles(repoRoot = REPO_ROOT): string[] {
  const out = git(['status', '--porcelain', '--untracked-files=no'], repoRoot);
  return out ? out.split('\n') : [];
}

/** Commits (newest first) that touched the chain's sources, optionally no later than `before`. */
export function candidateCommits(
  chain: Chain,
  before: string | null | undefined,
  max: number,
  repoRoot = REPO_ROOT,
): string[] {
  const args = ['log', '--format=%H', `--max-count=${max}`];
  if (before) args.push(`--before=${before}`);
  args.push('--', ...SOURCE_PATHS[chain]);
  const out = git(args, repoRoot);
  return out ? out.split('\n').filter((c) => COMMIT_PATTERN.test(c)) : [];
}

const SOURCE_PATHS: Record<Chain, string[]> = {
  evm: ['evm/contracts', 'evm/hardhat.config.ts', 'evm/package.json', 'evm/package-lock.json'],
  stellar: ['stellar'],
  solana: ['solana'],
  ckb: ['ckb'],
};

/* -------------------------------------------------------------------------- */
/* Builders                                                                    */
/* -------------------------------------------------------------------------- */

export interface Built {
  /** The artifact exactly as it would be hashed for the manifest. */
  bytes: Uint8Array;
  /** Byte ranges the compiler leaves empty and the deployment fills in (Solidity immutables). */
  immutableRanges?: Array<{ start: number; length: number }>;
}

type CheckedContract = Pick<Contract, 'name' | 'id' | 'sourceCommit' | 'artifactHash'> &
  Partial<Pick<Contract, 'solana'>>;

export interface Builder {
  /** Build everything once for a checked-out commit (dir is a clean checkout). */
  prepare(dir: string): void | Promise<void>;
  /** Pick one contract's artifact out of the build. */
  collect(dir: string, name: string): Built | Promise<Built>;
  /**
   * Chain-specific checks once the build reproduces the recorded hash: null when
   * the record's on-chain identity holds, otherwise a sentence saying why not.
   */
  checkIdentity?(
    contract: CheckedContract,
    built: Built,
    rpcUrl: string | undefined,
  ): Promise<string | null>;
}

const SAFE_NAME = /^[A-Za-z0-9_.-]+$/;

function run(cmd: string, args: string[], cwd: string): void {
  // shell:true only on Windows, where npm/npx are .cmd shims. Arguments are fixed strings.
  execFileSync(cmd, args, {
    cwd,
    stdio: ['ignore', 'inherit', 'inherit'],
    shell: process.platform === 'win32',
  });
}

function findFile(root: string, fileName: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === fileName) found.push(full);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return found;
}

/** Hardhat: runtime bytecode (`deployedBytecode`) as keccak256'd by the recorder (EXTCODEHASH). */
export const evmBuilder: Builder = {
  prepare(dir) {
    const evm = path.join(dir, 'evm');
    run('npm', ['ci', '--ignore-scripts'], evm);
    run('npx', ['hardhat', 'compile'], evm);
  },
  collect(dir, name) {
    if (!SAFE_NAME.test(name)) throw new Error(`unsafe contract name "${name}"`);
    const artifacts = path.join(dir, 'evm', 'artifacts', 'contracts');
    const matches = findFile(artifacts, `${name}.json`);
    if (matches.length !== 1) {
      throw new Error(`expected one Hardhat artifact for ${name}, found ${matches.length}`);
    }
    const artifact = JSON.parse(fs.readFileSync(matches[0], 'utf8')) as {
      sourceName: string;
      contractName: string;
      deployedBytecode: string;
    };
    const bytes = fromHex(artifact.deployedBytecode);

    // Immutables are zero in the compiled code and filled in at deployment, so the
    // compiler output is the only place that says where they are.
    const dbg = JSON.parse(fs.readFileSync(matches[0].replace(/\.json$/, '.dbg.json'), 'utf8')) as {
      buildInfo: string;
    };
    const buildInfo = JSON.parse(
      fs.readFileSync(path.resolve(path.dirname(matches[0]), dbg.buildInfo), 'utf8'),
    ) as {
      output: {
        contracts: Record<
          string,
          Record<
            string,
            {
              evm: {
                deployedBytecode: {
                  immutableReferences?: Record<string, Array<{ start: number; length: number }>>;
                };
              };
            }
          >
        >;
      };
    };
    const refs =
      buildInfo.output.contracts[artifact.sourceName]?.[artifact.contractName]?.evm.deployedBytecode
        .immutableReferences ?? {};
    const immutableRanges = Object.values(refs)
      .flat()
      .map(({ start, length }) => ({ start, length }));
    return { bytes, immutableRanges };
  },
};

/** Soroban: the optimized wasm, built exactly as stellar/deploy.sh builds it. */
export const stellarBuilder: Builder = {
  prepare(dir) {
    // The whole workspace, as deploy.sh does: building one crate alone can unify
    // dependency features differently and produce a different wasm.
    run(
      'cargo',
      ['build', '--target', 'wasm32-unknown-unknown', '--release', '--locked'],
      path.join(dir, 'stellar'),
    );
  },
  collect(dir, name) {
    if (!SAFE_NAME.test(name)) throw new Error(`unsafe contract name "${name}"`);
    const stellar = path.join(dir, 'stellar');
    const file = `${name.replace(/-/g, '_')}.wasm`;
    const raw = path.join(stellar, 'target', 'wasm32-unknown-unknown', 'release', file);
    const optimizedDir = path.join(stellar, 'target', 'optimized');
    fs.mkdirSync(optimizedDir, { recursive: true });
    const out = path.join(optimizedDir, file);
    run('stellar', ['contract', 'optimize', '--wasm', raw, '--wasm-out', out], stellar);
    return { bytes: fs.readFileSync(out) };
  },
};

/** solana/build-recipe.json: the toolchain a Solana build at that commit is reproduced with. */
export interface SolanaRecipe {
  /** Version of the Solana CLI that provides `cargo build-sbf`. */
  solanaCli: string;
  /** Platform tools (the SBF Rust toolchain) passed as `--tools-version`. */
  platformTools: string;
  /** Path the checkout and CARGO_HOME are remapped under, so the ELF does not embed build paths. */
  remapPathPrefix: string;
}

export const SOLANA_RECIPE = path.join('solana', 'build-recipe.json');

export function readSolanaRecipe(dir: string): SolanaRecipe {
  const file = path.join(dir, SOLANA_RECIPE);
  if (!fs.existsSync(file)) throw new Error(`${SOLANA_RECIPE} is missing at this commit`);
  const recipe = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<SolanaRecipe>;
  const problems: string[] = [];
  if (!/^\d+\.\d+\.\d+$/.test(recipe.solanaCli ?? '')) problems.push('solanaCli must be x.y.z');
  if (!/^v\d+\.\d+$/.test(recipe.platformTools ?? '')) problems.push('platformTools must be vX.Y');
  if (!/^\/[A-Za-z0-9_/.-]*$/.test(recipe.remapPathPrefix ?? '')) {
    problems.push('remapPathPrefix must be an absolute POSIX path');
  }
  if (problems.length) throw new Error(`${SOLANA_RECIPE}: ${problems.join('; ')}`);
  return recipe as SolanaRecipe;
}

export interface SolanaBuilderDeps {
  /** Run a command and return its stdout. */
  exec?: (cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => string;
  /** The deployed program, for the live identity check. */
  fetchProgram?: (rpcUrl: string, programId: string) => Promise<ProgramAccount>;
  cargoHome?: string;
}

const defaultExec: Required<SolanaBuilderDeps>['exec'] = (cmd, args, { cwd, env }) =>
  execFileSync(cmd, args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });

/**
 * Solana: `cargo build-sbf` over the whole workspace with the toolchain pinned in
 * solana/build-recipe.json, artifact normalized the way the recorder hashes the
 * deployed ProgramData (trailing zero padding removed).
 */
export function makeSolanaBuilder(deps: SolanaBuilderDeps = {}): Builder {
  const exec = deps.exec ?? defaultExec;
  const fetchProgram = deps.fetchProgram ?? readProgramAccount;
  const cargoHome = deps.cargoHome ?? process.env.CARGO_HOME ?? path.join(os.homedir(), '.cargo');

  return {
    prepare(dir) {
      const recipe = readSolanaRecipe(dir);
      const solana = path.join(dir, 'solana');

      // A different toolchain is a different build: refuse rather than compare.
      const version = exec('cargo', ['build-sbf', '--version'], { cwd: solana, env: process.env });
      const installed = /solana-cargo-build-sbf\s+(\S+)/.exec(version)?.[1];
      if (installed !== recipe.solanaCli) {
        throw new Error(
          `toolchain mismatch: ${SOLANA_RECIPE} pins solana-cli ${recipe.solanaCli}, installed cargo-build-sbf is ${installed ?? 'unknown'}`,
        );
      }

      // RUSTFLAGS is space-separated, so a path with whitespace cannot be remapped.
      for (const p of [solana, cargoHome]) {
        if (/\s/.test(p)) throw new Error(`cannot remap a build path with whitespace: ${p}`);
      }
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        RUSTFLAGS: [
          `--remap-path-prefix=${solana}=${recipe.remapPathPrefix}`,
          `--remap-path-prefix=${cargoHome}=/cargo`,
        ].join(' '),
      };
      delete env.CARGO_ENCODED_RUSTFLAGS;
      delete env.CARGO_TARGET_DIR;
      exec(
        'cargo',
        [
          'build-sbf',
          '--tools-version',
          recipe.platformTools,
          '--sbf-out-dir',
          path.join('target', 'deploy'),
          '--',
          '--locked',
        ],
        { cwd: solana, env },
      );
    },
    collect(dir, name) {
      if (!SAFE_NAME.test(name)) throw new Error(`unsafe program name "${name}"`);
      const file = path.join(dir, 'solana', 'target', 'deploy', `${name.replace(/-/g, '_')}.so`);
      if (!fs.existsSync(file)) throw new Error(`the build produced no ${path.basename(file)}`);
      return { bytes: normalizeProgramElf(fs.readFileSync(file)) };
    },
    async checkIdentity(contract, built, rpcUrl) {
      const recorded = contract.solana?.programData;
      if (!recorded) return 'no solana.programData recorded';
      const expected = programDataAddress(contract.id);
      if (recorded !== expected) {
        return `recorded programData ${recorded} is not the program-data account of ${contract.id} (${expected})`;
      }
      if (!rpcUrl) return null;

      let deployed: ProgramAccount;
      try {
        deployed = await fetchProgram(rpcUrl, contract.id);
      } catch (err) {
        return `could not read the deployed program (${(err as Error).message})`;
      }
      if (deployed.programData !== recorded) {
        return `program ${contract.id} now points at programData ${deployed.programData}, recorded ${recorded}`;
      }
      const deployedHash = sha256Hex(normalizeProgramElf(deployed.elf));
      const builtHash = sha256Hex(built.bytes);
      return deployedHash === builtHash
        ? null
        : `deployed program data hashes to sha256 ${deployedHash}, the build gives ${builtHash}`;
    },
  };
}

export const solanaBuilder = makeSolanaBuilder();

/** CKB has no deterministic in-tree build here yet, so nothing can be source-verified. */
export const BUILDERS: Partial<Record<Chain, Builder>> = {
  evm: evmBuilder,
  stellar: stellarBuilder,
  solana: solanaBuilder,
};

/* -------------------------------------------------------------------------- */
/* Reproduction                                                                */
/* -------------------------------------------------------------------------- */

export interface SessionDeps {
  repoRoot?: string;
  builders?: Partial<Record<Chain, Builder>>;
  /** Runtime code at an address, for contracts with immutables. */
  fetchCode?: (rpcUrl: string, address: string) => Promise<string>;
}

const defaultFetchCode = (rpcUrl: string, address: string) =>
  jsonRpc<string>(rpcUrl, 'eth_getCode', [address, 'latest']);

/**
 * Checks commits out into throwaway worktrees and builds each (chain, commit)
 * once, however many contracts are checked against it. Call dispose() when done.
 */
export class SourceSession {
  private repoRoot: string;
  private builders: Partial<Record<Chain, Builder>>;
  private fetchCode: (rpcUrl: string, address: string) => Promise<string>;
  private trees = new Map<string, string>();
  private prepared = new Map<string, Promise<void>>();

  constructor(deps: SessionDeps = {}) {
    this.repoRoot = deps.repoRoot ?? REPO_ROOT;
    this.builders = deps.builders ?? BUILDERS;
    this.fetchCode = deps.fetchCode ?? defaultFetchCode;
  }

  private checkout(commit: string): string {
    const existing = this.trees.get(commit);
    if (existing) return existing;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wraith-src-'));
    git(['worktree', 'add', '--detach', '--force', dir, commit], this.repoRoot);
    this.trees.set(commit, dir);
    return dir;
  }

  /**
   * null when building `contract.sourceCommit` reproduces `contract.artifactHash`,
   * otherwise a sentence saying why not.
   */
  async check(chain: Chain, contract: CheckedContract, rpcUrl?: string): Promise<string | null> {
    const { sourceCommit, artifactHash } = contract;
    const problem = commitError(sourceCommit);
    if (problem) return `sourceCommit ${problem}`;
    const builder = this.builders[chain];
    if (!builder)
      return `no reproducible build exists for ${chain}, so its source cannot be verified`;

    let built: Built;
    try {
      const dir = this.checkout(sourceCommit!);
      const key = `${chain}:${sourceCommit}`;
      if (!this.prepared.has(key)) this.prepared.set(key, Promise.resolve(builder.prepare(dir)));
      await this.prepared.get(key);
      built = await builder.collect(dir, contract.name);
    } catch (err) {
      return `could not build ${sourceCommit} (${(err as Error).message.split('\n')[0]})`;
    }

    const hashOf = (bytes: Uint8Array) =>
      artifactHash.algorithm === 'keccak256'
        ? keccak256Hex(bytes)
        : artifactHash.algorithm === 'sha256'
          ? sha256Hex(bytes)
          : ckbHashHex(bytes);

    if (!built.immutableRanges?.length) {
      const actual = hashOf(built.bytes);
      if (actual !== artifactHash.value) {
        return `building ${sourceCommit} gives ${artifactHash.algorithm} ${actual}, recorded ${artifactHash.value}`;
      }
      return builder.checkIdentity ? builder.checkIdentity(contract, built, rpcUrl) : null;
    }

    // The compiled code has holes where immutables go. It matches the deployment if
    // it is identical everywhere else and the deployed code is what was recorded.
    if (!rpcUrl) {
      return 'has immutables, so the deployed code is needed to compare against (no rpcUrl recorded)';
    }
    let deployed: Uint8Array;
    try {
      deployed = fromHex(await this.fetchCode(rpcUrl, contract.id));
    } catch (err) {
      return `could not read deployed code (${(err as Error).message})`;
    }
    if (hashOf(deployed) !== artifactHash.value) {
      return `deployed code hashes to ${hashOf(deployed)}, recorded ${artifactHash.value}`;
    }
    if (deployed.length !== built.bytes.length) {
      return `building ${sourceCommit} gives ${built.bytes.length} bytes of code, deployed ${deployed.length}`;
    }
    const masked = new Uint8Array(deployed.length);
    for (const { start, length } of built.immutableRanges) masked.fill(1, start, start + length);
    for (let i = 0; i < deployed.length; i++) {
      if (!masked[i] && deployed[i] !== built.bytes[i]) {
        return `building ${sourceCommit} differs from the deployed code at byte ${i} (outside immutables)`;
      }
    }
    return null;
  }

  dispose(): void {
    for (const dir of this.trees.values()) {
      try {
        git(['worktree', 'remove', '--force', dir], this.repoRoot);
      } catch {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    try {
      git(['worktree', 'prune'], this.repoRoot);
    } catch {
      /* best effort */
    }
    this.trees.clear();
    this.prepared.clear();
  }
}
