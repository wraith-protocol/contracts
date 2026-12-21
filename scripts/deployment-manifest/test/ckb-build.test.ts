import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { ckbHashHex } from '../src/hash.js';
import type { Contract, Deployment } from '../src/manifest.js';
import {
  CKB_RECIPE,
  SourceSession,
  makeCkbBuilder,
  readCkbRecipe,
  type CkbBuilderDeps,
  type CkbRecipe,
} from '../src/provenance.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const bytesOf = (text: string) => new TextEncoder().encode(text);

const ckbTestnet = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'deployments', 'ckb', 'ckb-testnet.json'), 'utf8'),
) as Deployment;

const RECIPE: CkbRecipe = {
  rustToolchain: '1.98.1',
  target: 'riscv64imac-unknown-none-elf',
  riscvCc: 'riscv64-unknown-elf-gcc',
  riscvCcVersion: '13.2.0',
  remapPathPrefix: '/build',
  packages: ['wraith-stealth-lock', 'wraith-names-type'],
};

const LOCK_SCRIPT = ckbTestnet.contracts.find((c) => c.name === 'wraith-stealth-lock')!;
const NAMES_SCRIPT = ckbTestnet.contracts.find((c) => c.name === 'wraith-names-type')!;

/** What the stand-in toolchain "compiles" a CKB script source into. */
const elfOf = (pkg: string, source: string) => bytesOf(`\x7fELF:${pkg}:${source}`);

interface Call {
  cmd: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/**
 * A stand-in for `rustc`, `riscv64-unknown-elf-gcc` and `cargo build`: reports
 * `installedRust` / `installedCc` as versions and "compiles" each `-p <pkg>`
 * from ckb/contracts/<pkg>/src/main.rs into target/<target>/release/<pkg>.
 */
function fakeToolchain(installedRust = RECIPE.rustToolchain, installedCc = RECIPE.riscvCcVersion) {
  const calls: Call[] = [];
  const exec: CkbBuilderDeps['exec'] = (cmd, args, { cwd, env }) => {
    calls.push({ cmd, args, cwd, env });
    if (cmd === 'rustc' && args.includes('--version')) {
      return `rustc ${installedRust} (000000000 2026-01-01)\n`;
    }
    if (cmd === RECIPE.riscvCc && args.includes('-dumpfullversion')) {
      return `${installedCc}\n`;
    }
    expect(cmd).toBe('cargo');
    const target = args[args.indexOf('--target') + 1];
    const outDir = path.join(cwd, 'target', target, 'release');
    fs.mkdirSync(outDir, { recursive: true });
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '-p') {
        const pkg = args[i + 1];
        const src = fs.readFileSync(path.join(cwd, 'contracts', pkg, 'src', 'main.rs'), 'utf8');
        fs.writeFileSync(path.join(outDir, pkg), elfOf(pkg, src));
      }
    }
    return '';
  };
  return { exec, calls };
}

let repo: string;
let commits: Record<'one' | 'two' | 'toolchain' | 'badCc', string>;

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'wraith-ckb-'));
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'core.autocrlf', 'false');
  for (const pkg of RECIPE.packages) {
    fs.mkdirSync(path.join(repo, 'ckb', 'contracts', pkg, 'src'), { recursive: true });
  }
  const commit = (source: string, recipe: CkbRecipe = RECIPE) => {
    fs.writeFileSync(path.join(repo, CKB_RECIPE), JSON.stringify(recipe));
    for (const pkg of RECIPE.packages) {
      fs.writeFileSync(path.join(repo, 'ckb', 'contracts', pkg, 'src', 'main.rs'), source);
    }
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', source);
    return git(repo, 'rev-parse', 'HEAD');
  };
  commits = {
    one: commit('one'),
    two: commit('two'),
    toolchain: commit('two', { ...RECIPE, rustToolchain: '1.99.0' }),
    badCc: commit('one', { ...RECIPE, riscvCcVersion: '14.1.0' }),
  };
});

afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

const record = (commit: string, source: string, base: Contract = LOCK_SCRIPT) => {
  const hash = ckbHashHex(elfOf(base.name, source));
  return {
    name: base.name,
    id: hash,
    sourceCommit: commit,
    artifactHash: { algorithm: 'blake2b-256' as const, value: hash },
    ckb: { ...base.ckb! },
  };
};

function session(deps: CkbBuilderDeps = {}, installedRust?: string, installedCc?: string) {
  const toolchain = fakeToolchain(installedRust, installedCc);
  const s = new SourceSession({
    repoRoot: repo,
    builders: {
      ckb: makeCkbBuilder({ exec: toolchain.exec, cargoHome: '/home/ci/.cargo', ...deps }),
    },
  });
  return { s, calls: toolchain.calls };
}

async function checked(
  contract: ReturnType<typeof record>,
  deps: CkbBuilderDeps = {},
  rpcUrl?: string,
  installedRust?: string,
  installedCc?: string,
) {
  const { s } = session(deps, installedRust, installedCc);
  try {
    return await s.check('ckb', contract, rpcUrl);
  } finally {
    s.dispose();
  }
}

const deployed =
  (bytes: Uint8Array, id = ckbHashHex(bytes), base: Contract = LOCK_SCRIPT) =>
  async (): Promise<Omit<Contract, 'version' | 'sourceCommit'>> => ({
    name: base.name,
    id,
    artifactHash: { algorithm: 'blake2b-256', value: ckbHashHex(bytes) },
    deployment: base.deployment,
    ckb: base.ckb,
  });

describe('CKB reproducible build', () => {
  it('reproduces both recorded CKB script hashes from a clean checkout', async () => {
    const { s, calls } = session();
    try {
      expect(await s.check('ckb', record(commits.one, 'one', LOCK_SCRIPT))).toBeNull();
      expect(await s.check('ckb', record(commits.one, 'one', NAMES_SCRIPT))).toBeNull();
    } finally {
      s.dispose();
    }
    const builds = calls.filter((c) => c.cmd === 'cargo');
    expect(builds).toHaveLength(1);
    const build = builds[0];
    expect(build.args).toEqual([
      'build',
      '--target',
      'riscv64imac-unknown-none-elf',
      '--release',
      '--locked',
      '-p',
      'wraith-stealth-lock',
      '-p',
      'wraith-names-type',
    ]);
    expect(build.env.CC_riscv64imac_unknown_none_elf).toBe('riscv64-unknown-elf-gcc');
    expect(build.env.CFLAGS_riscv64imac_unknown_none_elf).toBe(
      `-ffile-prefix-map=${build.cwd}=/build -ffile-prefix-map=/home/ci/.cargo=/cargo`,
    );
    expect(build.env.CARGO_INCREMENTAL).toBe('0');
    expect(build.env.RUSTFLAGS).toBe(
      `-C link-arg=-s --remap-path-prefix=${build.cwd}=/build --remap-path-prefix=/home/ci/.cargo=/cargo`,
    );
    expect(build.env.CARGO_ENCODED_RUSTFLAGS).toBeUndefined();
    expect(build.env.CARGO_TARGET_DIR).toBeUndefined();
  });

  it('matches the deployed cell data when an rpcUrl is provided', async () => {
    const live = deployed(elfOf(LOCK_SCRIPT.name, 'one'));
    expect(
      await checked(record(commits.one, 'one'), { fetchScript: live }, 'https://rpc'),
    ).toBeNull();
  });

  it('fails when the source changed', async () => {
    expect(await checked(record(commits.two, 'one'))).toMatch(/building .* gives blake2b-256 0x/);
  });

  it('fails when the installed rustc does not match the pinned toolchain', async () => {
    expect(
      await checked(record(commits.one, 'one'), {}, undefined, '1.99.0'),
    ).toMatch(/toolchain mismatch: .* pins rustc 1\.98\.1, installed rustc is 1\.99\.0/);
  });

  it('fails when the commit pins a different rustToolchain', async () => {
    expect(await checked(record(commits.toolchain, 'two'))).toMatch(/toolchain mismatch/);
  });

  it('fails when the installed or commit-pinned riscvCcVersion mismatches', async () => {
    expect(
      await checked(record(commits.one, 'one'), {}, undefined, RECIPE.rustToolchain, '14.1.0'),
    ).toMatch(/toolchain mismatch: .* pins riscv64-unknown-elf-gcc 13\.2\.0, installed is 14\.1\.0/);
    expect(await checked(record(commits.badCc, 'one'))).toMatch(
      /toolchain mismatch: .* pins riscv64-unknown-elf-gcc 14\.1\.0, installed is 13\.2\.0/,
    );
  });

  it('fails when the deployed cell data changed', async () => {
    const live = deployed(elfOf(LOCK_SCRIPT.name, 'upgraded'));
    expect(
      await checked(record(commits.one, 'one'), { fetchScript: live }, 'https://rpc'),
    ).toMatch(/deployed cell data hashes to blake2b-256/);
  });

  it('fails when the deployed script ID changed', async () => {
    const otherId = `0x${'ab'.repeat(32)}`;
    const live = deployed(elfOf(LOCK_SCRIPT.name, 'one'), otherId);
    expect(
      await checked(record(commits.one, 'one'), { fetchScript: live }, 'https://rpc'),
    ).toMatch(/deployed script id is/);
  });

  it('fails when ckb metadata is missing or data2 code hash mismatches', async () => {
    const { ckb, ...missingCkb } = record(commits.one, 'one');
    void ckb;
    const { s } = session();
    try {
      expect(await s.check('ckb', missingCkb)).toMatch(/no ckb metadata recorded/);
    } finally {
      s.dispose();
    }

    const mismatched = record(commits.one, 'one');
    mismatched.id = `0x${'11'.repeat(32)}`;
    expect(await checked(mismatched)).toMatch(/does not match built data hash/);
  });

  it('fails when the commit has no recipe or the build has no such script', async () => {
    fs.rmSync(path.join(repo, CKB_RECIPE));
    git(repo, 'commit', '-qam', 'drop recipe');
    expect(await checked(record(git(repo, 'rev-parse', 'HEAD'), 'two'))).toMatch(/is missing/);
    expect(
      await checked({ ...record(commits.one, 'one'), name: 'wraith-other' }),
    ).toMatch(/the build produced no wraith-other/);
  });

  it('reports an unreadable deployment instead of passing', async () => {
    const down = async () => {
      throw new Error('503');
    };
    expect(
      await checked(record(commits.one, 'one'), { fetchScript: down }, 'https://rpc'),
    ).toMatch(/could not read the deployed script \(503\)/);
  });
});

describe('CKB build recipe', () => {
  const write = (recipe: unknown) => {
    fs.writeFileSync(path.join(repo, CKB_RECIPE), JSON.stringify(recipe));
    return () => readCkbRecipe(repo);
  };

  it('rejects malformed pins', () => {
    expect(write({ ...RECIPE, rustToolchain: '1.98' })).toThrow(/rustToolchain/);
    expect(write({ ...RECIPE, target: 'wasm32-unknown-unknown' })).toThrow(/target/);
    expect(write({ ...RECIPE, riscvCc: 'bad compiler' })).toThrow(/riscvCc/);
    expect(write({ ...RECIPE, riscvCcVersion: undefined })).toThrow(/riscvCcVersion/);
    expect(write({ ...RECIPE, riscvCcVersion: '13.2' })).toThrow(/riscvCcVersion/);
    expect(write({ ...RECIPE, riscvCcVersion: 'latest' })).toThrow(/riscvCcVersion/);
    expect(write({ ...RECIPE, remapPathPrefix: 'build dir' })).toThrow(/remapPathPrefix/);
    expect(write({ ...RECIPE, packages: [] })).toThrow(/packages/);
  });

  it('is valid in this repository and pins the Rust toolchain, GCC version and target that CI builds with', () => {
    const recipe = readCkbRecipe(repoRoot);
    const ci = parseYaml(
      fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8'),
    ) as {
      env: { RUST_TOOLCHAIN: string; RISCV_GCC_VERSION: string };
      jobs: { ckb: { steps: Array<{ with?: Record<string, unknown> }> } };
    };
    expect(ci.env.RUST_TOOLCHAIN).toBe(recipe.rustToolchain);
    expect(ci.env.RISCV_GCC_VERSION).toBe(recipe.riscvCcVersion);
    const rustStep = ci.jobs.ckb.steps.find((s) => s.with?.targets)?.with;
    expect(String(rustStep?.targets)).toBe(recipe.target);
  });
});

describe('CKB historical records', () => {
  it('documents historical ckb-testnet scripts that cannot be attested', () => {
    for (const name of ['wraith-stealth-lock', 'wraith-names-type']) {
      const c = ckbTestnet.contracts.find((entry) => entry.name === name);
      expect(c).toBeDefined();
      expect(c!.sourceCommit).toBeNull();
      expect(c!.provenance?.status).toBe('unverifiable');
      expect(c!.provenance?.reason).toBeTruthy();
    }
    const auth = ckbTestnet.contracts.find((entry) => entry.name === 'ckb-auth');
    expect(auth?.external).toBe(true);
  });
});
