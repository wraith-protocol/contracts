import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { base58 } from '@scure/base';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { sha256Hex } from '../src/hash.js';
import type { Deployment } from '../src/manifest.js';
import {
  SOLANA_RECIPE,
  SourceSession,
  makeSolanaBuilder,
  readSolanaRecipe,
  type SolanaBuilderDeps,
} from '../src/provenance.js';
import { normalizeProgramElf, type ProgramAccount } from '../src/record/solana.js';
import { isOnCurve, programDataAddress } from '../src/solana-address.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const bytesOf = (text: string) => new TextEncoder().encode(text);

const devnet = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'deployments', 'solana', 'solana-devnet.json'), 'utf8'),
) as Deployment;

const RECIPE = { solanaCli: '1.18.17', platformTools: 'v1.41', remapPathPrefix: '/build' };
const PROGRAM = devnet.contracts.find((c) => c.name === 'wraith_announcer')!;

/** What the stand-in toolchain "compiles" a program source into: no trailing zeros. */
const elfOf = (source: string) => bytesOf(`\x7fELF${source}`);
/** As the loader stores it: padded with zeros to the account's allocated size. */
const padded = (elf: Uint8Array, zeros = 64) => {
  const out = new Uint8Array(elf.length + zeros);
  out.set(elf);
  return out;
};

interface Call {
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/**
 * A stand-in for `cargo build-sbf`: reports `installed` as its version and
 * "compiles" every solana/programs/<crate>/src/lib.rs into target/deploy/<crate>.so.
 */
function fakeToolchain(installed = RECIPE.solanaCli) {
  const calls: Call[] = [];
  const exec: SolanaBuilderDeps['exec'] = (cmd, args, { cwd, env }) => {
    expect(cmd).toBe('cargo');
    calls.push({ args, cwd, env });
    if (args.includes('--version'))
      return `solana-cargo-build-sbf ${installed}\nplatform-tools v1.41\n`;
    const out = path.join(cwd, 'target', 'deploy');
    fs.mkdirSync(out, { recursive: true });
    for (const crate of fs.readdirSync(path.join(cwd, 'programs'))) {
      const src = fs.readFileSync(path.join(cwd, 'programs', crate, 'src', 'lib.rs'), 'utf8');
      fs.writeFileSync(path.join(out, `${crate.replace(/-/g, '_')}.so`), padded(elfOf(src), 7));
    }
    return '';
  };
  return { exec, calls };
}

let repo: string;
let commits: Record<'one' | 'two' | 'toolchain', string>;

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'wraith-sbf-'));
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'core.autocrlf', 'false');
  const src = path.join(repo, 'solana', 'programs', 'wraith-announcer', 'src');
  fs.mkdirSync(src, { recursive: true });
  const commit = (source: string, recipe = RECIPE) => {
    fs.writeFileSync(path.join(repo, SOLANA_RECIPE), JSON.stringify(recipe));
    fs.writeFileSync(path.join(src, 'lib.rs'), source);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', source);
    return git(repo, 'rev-parse', 'HEAD');
  };
  commits = {
    one: commit('one'),
    two: commit('two'),
    toolchain: commit('two', { ...RECIPE, solanaCli: '1.18.26' }),
  };
});

afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

const record = (commit: string, source: string) => ({
  name: PROGRAM.name,
  id: PROGRAM.id,
  sourceCommit: commit,
  artifactHash: { algorithm: 'sha256' as const, value: sha256Hex(elfOf(source)) },
  solana: { ...PROGRAM.solana! },
});

function session(deps: SolanaBuilderDeps = {}) {
  const toolchain = fakeToolchain();
  const s = new SourceSession({
    repoRoot: repo,
    builders: {
      solana: makeSolanaBuilder({ exec: toolchain.exec, cargoHome: '/home/ci/.cargo', ...deps }),
    },
  });
  return { s, calls: toolchain.calls };
}

async function checked(
  contract: ReturnType<typeof record>,
  deps: SolanaBuilderDeps = {},
  rpcUrl?: string,
) {
  const { s } = session(deps);
  try {
    return await s.check('solana', contract, rpcUrl);
  } finally {
    s.dispose();
  }
}

const deployed =
  (elf: Uint8Array, programData = PROGRAM.solana!.programData) =>
  async (): Promise<ProgramAccount> => ({
    programData,
    slot: 1,
    authority: null,
    elf,
  });

describe('Solana reproducible build', () => {
  it('reproduces the recorded ELF hash and program-data identity from a clean checkout', async () => {
    const { s, calls } = session();
    try {
      expect(await s.check('solana', record(commits.one, 'one'))).toBeNull();
    } finally {
      s.dispose();
    }
    const build = calls.find((c) => !c.args.includes('--version'))!;
    expect(build.args).toEqual([
      'build-sbf',
      '--tools-version',
      'v1.41',
      '--sbf-out-dir',
      path.join('target', 'deploy'),
      '--',
      '--locked',
    ]);
    expect(build.env.RUSTFLAGS).toBe(
      `--remap-path-prefix=${build.cwd}=/build --remap-path-prefix=/home/ci/.cargo=/cargo`,
    );
    expect(build.env.CARGO_ENCODED_RUSTFLAGS).toBeUndefined();
  });

  it('matches the deployed program data, whatever zero padding it carries', async () => {
    const live = deployed(padded(elfOf('one'), 4096));
    expect(
      await checked(record(commits.one, 'one'), { fetchProgram: live }, 'https://rpc'),
    ).toBeNull();
  });

  it('fails when the source changed', async () => {
    expect(await checked(record(commits.two, 'one'))).toMatch(/building .* gives sha256 0x/);
  });

  it('fails when the installed toolchain is not the one pinned', async () => {
    const s = new SourceSession({
      repoRoot: repo,
      builders: { solana: makeSolanaBuilder({ exec: fakeToolchain('1.18.26').exec }) },
    });
    try {
      expect(await s.check('solana', record(commits.one, 'one'))).toMatch(
        /toolchain mismatch: .* pins solana-cli 1\.18\.17, installed cargo-build-sbf is 1\.18\.26/,
      );
    } finally {
      s.dispose();
    }
  });

  it('fails when the commit pins a different toolchain', async () => {
    expect(await checked(record(commits.toolchain, 'two'))).toMatch(/toolchain mismatch/);
  });

  it('fails when the deployed artifact changed', async () => {
    const live = deployed(padded(elfOf('upgraded')));
    expect(
      await checked(record(commits.one, 'one'), { fetchProgram: live }, 'https://rpc'),
    ).toMatch(/deployed program data hashes to/);
  });

  it('fails when the program now points at other program data', async () => {
    const other = base58.encode(new Uint8Array(32).fill(7));
    const live = deployed(elfOf('one'), other);
    expect(
      await checked(record(commits.one, 'one'), { fetchProgram: live }, 'https://rpc'),
    ).toMatch(/now points at programData/);
  });

  it('fails when the recorded programData is not derived from the program ID', async () => {
    const c = record(commits.one, 'one');
    c.solana.programData = devnet.contracts.find(
      (x) => x.name === 'wraith_names',
    )!.solana!.programData;
    expect(await checked(c)).toMatch(/is not the program-data account of/);
    const { solana, ...missing } = c;
    void solana;
    const { s } = session();
    try {
      expect(await s.check('solana', missing)).toMatch(/no solana.programData/);
    } finally {
      s.dispose();
    }
  });

  it('fails when the commit has no recipe or the build has no such program', async () => {
    fs.rmSync(path.join(repo, SOLANA_RECIPE));
    git(repo, 'commit', '-qam', 'drop recipe');
    expect(await checked(record(git(repo, 'rev-parse', 'HEAD'), 'two'))).toMatch(/is missing/);
    expect(await checked({ ...record(commits.one, 'one'), name: 'wraith_sender' })).toMatch(
      /produced no wraith_sender\.so/,
    );
  });

  it('reports an unreadable deployment instead of passing', async () => {
    const down = async () => {
      throw new Error('503');
    };
    expect(
      await checked(record(commits.one, 'one'), { fetchProgram: down }, 'https://rpc'),
    ).toMatch(/could not read the deployed program \(503\)/);
  });
});

describe('build recipe', () => {
  const write = (recipe: unknown) => {
    fs.writeFileSync(path.join(repo, SOLANA_RECIPE), JSON.stringify(recipe));
    return () => readSolanaRecipe(repo);
  };

  it('rejects malformed pins', () => {
    expect(write({ ...RECIPE, solanaCli: '1.18' })).toThrow(/solanaCli/);
    expect(write({ ...RECIPE, platformTools: 'latest' })).toThrow(/platformTools/);
    expect(write({ ...RECIPE, remapPathPrefix: 'build dir' })).toThrow(/remapPathPrefix/);
  });

  it('is valid in this repository and pins the Solana CLI that CI builds with', () => {
    const recipe = readSolanaRecipe(repoRoot);
    const ci = parseYaml(
      fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8'),
    ) as { jobs: { solana: { steps: Array<{ with?: Record<string, unknown> }> } } };
    const pinned = ci.jobs.solana.steps.find((s) => s.with?.['solana-cli-version'])?.with;
    expect(String(pinned?.['solana-cli-version'])).toBe(recipe.solanaCli);
  });
});

describe('program-data identity', () => {
  it('derives every recorded devnet programData from its program ID', () => {
    for (const c of devnet.contracts) expect(programDataAddress(c.id)).toBe(c.solana!.programData);
  });

  it('tells curve points from program addresses', () => {
    // The ed25519 base point is on the curve; derived addresses are not.
    const basePoint = Uint8Array.from(Buffer.from('58' + '66'.repeat(31), 'hex'));
    expect(isOnCurve(basePoint)).toBe(true);
    expect(isOnCurve(base58.decode(PROGRAM.solana!.programData))).toBe(false);
  });

  it('normalizes program data by dropping only trailing zero padding', () => {
    expect([...normalizeProgramElf(Uint8Array.of(0, 1, 0, 2, 0, 0))]).toEqual([0, 1, 0, 2]);
    expect(normalizeProgramElf(new Uint8Array(3))).toHaveLength(0);
  });
});
