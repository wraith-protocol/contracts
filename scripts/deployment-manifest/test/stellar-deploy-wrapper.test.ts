import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(pkgDir, '..', '..');

const CRATES = [
  'stealth-announcer',
  'stealth-registry',
  'stealth-sender',
  'wraith-names',
] as const;

const ENV_KEY = (crate: string) =>
  `EXPECTED_WASM_SHA256_${crate.replace(/-/g, '_').toUpperCase()}`;

let tmp: string;
let deployLog: string;
let hashes: Record<string, string>;

function writeStub(binDir: string, name: string, body: string) {
  const file = path.join(binDir, name);
  fs.writeFileSync(file, `#!/bin/sh\nset -e\n${body}\n`, { mode: 0o755 });
}

const BASH =
  process.platform === 'win32' && fs.existsSync('C:\\Program Files\\Git\\bin\\bash.exe')
    ? 'C:\\Program Files\\Git\\bin\\bash.exe'
    : 'bash';

async function runWrapper(args: string[], extraEnv: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  // Keep bash/node/awk/tr/grep/mkdir reachable while shadowing rustc/stellar/cargo/npx.
  env[pathKey] = `${path.join(tmp, 'bin')}${path.delimiter}${env[pathKey] ?? ''}`;
  for (const crate of CRATES) delete env[ENV_KEY(crate)];
  Object.assign(env, extraEnv);

  const script = path.join(tmp, 'repo', 'stellar', 'deploy.sh');
  try {
    const { stdout, stderr } = await run(BASH, [script, ...args], { env });
    return { code: 0, output: stdout + stderr };
  } catch (err) {
    const e = err as { code: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wraith-deploy-sh-')));
  const repo = path.join(tmp, 'repo');
  const stellarDir = path.join(repo, 'stellar');
  const binDir = path.join(tmp, 'bin');
  deployLog = path.join(tmp, 'mock-deployer.log');

  fs.mkdirSync(stellarDir, { recursive: true });
  fs.mkdirSync(path.join(repo, 'scripts', 'deployment-manifest', 'node_modules'), {
    recursive: true,
  });
  fs.mkdirSync(binDir, { recursive: true });

  fs.writeFileSync(
    path.join(stellarDir, 'deploy.sh'),
    fs.readFileSync(path.join(repoRoot, 'stellar', 'deploy.sh'), 'utf8').replace(/\r\n/g, '\n'),
    { mode: 0o755 },
  );
  fs.copyFileSync(
    path.join(repoRoot, 'stellar', 'build-recipe.json'),
    path.join(stellarDir, 'build-recipe.json'),
  );

  const recipe = JSON.parse(
    fs.readFileSync(path.join(stellarDir, 'build-recipe.json'), 'utf8'),
  ) as { rustToolchain: string; stellarCli: string; target: string };

  hashes = {};
  for (const crate of CRATES) {
    fs.mkdirSync(path.join(stellarDir, crate), { recursive: true });
    fs.writeFileSync(
      path.join(stellarDir, crate, 'Cargo.toml'),
      `[package]\nname = "${crate}"\nversion = "0.1.0"\n`,
    );
    const content = Buffer.from(`optimized-wasm-${crate}\n`);
    hashes[crate] = `0x${createHash('sha256').update(content).digest('hex')}`;
  }

  writeStub(binDir, 'rustc', `echo "rustc ${recipe.rustToolchain} (stub)"`);
  writeStub(
    binDir,
    'cargo',
    `mkdir -p "target/${recipe.target}/release"
for c in stealth_announcer stealth_registry stealth_sender wraith_names; do
  printf 'raw-wasm-%s\\n' "$c" > "target/${recipe.target}/release/$c.wasm"
done`,
  );
  writeStub(
    binDir,
    'stellar',
    `if [ "$1" = "--version" ]; then
  echo "stellar ${recipe.stellarCli} (stub)"
  exit 0
fi
if [ "$1" = "contract" ] && [ "$2" = "optimize" ]; then
  out=""
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "--wasm-out" ]; then out="$2"; shift 2; continue; fi
    shift
  done
  base="$(basename "$out" .wasm | tr '_' '-')"
  printf 'optimized-wasm-%s\\n' "$base" > "$out"
  exit 0
fi
echo "unexpected stellar args: $*" >&2
exit 1`,
  );
  writeStub(
    binDir,
    'npx',
    `printf '%s\\n' "$*" >> "${deployLog.replace(/\\/g, '/')}"`,
  );
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('stellar/deploy.sh wrapper hash enforcement and Bash 3.2 safety', () => {
  const allHashes = () =>
    Object.fromEntries(CRATES.map((crate) => [ENV_KEY(crate), hashes[crate]]));

  it('rejects a fresh deployment when all four expected hashes are unset and never calls the deployer', async () => {
    const { code, output } = await runWrapper(['testnet', 'deployer']);
    expect(code).not.toBe(0);
    expect(output).toMatch(/EXPECTED_WASM_SHA256_STEALTH_ANNOUNCER is required/);
    expect(fs.existsSync(deployLog)).toBe(false);
  });

  it('rejects a fresh deployment when only three of four expected hashes are set and never calls the deployer', async () => {
    const partial = allHashes();
    delete partial[ENV_KEY('wraith-names')];
    const { code, output } = await runWrapper(['testnet', 'deployer'], partial);
    expect(code).not.toBe(0);
    expect(output).toMatch(/EXPECTED_WASM_SHA256_WRAITH_NAMES is required/);
    expect(fs.existsSync(deployLog)).toBe(false);
  });

  it('rejects a fresh deployment when any expected hash mismatches and never calls the deployer', async () => {
    const wrong = { ...allHashes(), [ENV_KEY('stealth-sender')]: `0x${'00'.repeat(32)}` };
    const { code, output } = await runWrapper(['testnet', 'deployer'], wrong);
    expect(code).not.toBe(0);
    expect(output).toMatch(/stealth-sender SHA-256 mismatch/);
    expect(fs.existsSync(deployLog)).toBe(false);
  });

  it('invokes the deployer with target/optimized artifacts when all four hashes match and no optional flags are supplied', async () => {
    const { code, output } = await runWrapper(['testnet', 'deployer'], allHashes());
    expect(code, output).toBe(0);
    expect(fs.existsSync(deployLog)).toBe(true);
    const invoked = fs.readFileSync(deployLog, 'utf8');
    expect(invoked).toContain('deploy-stellar');
    for (const crate of CRATES) {
      expect(invoked).toContain(`target/optimized/${crate.replace(/-/g, '_')}.wasm`);
    }
  });

  it('allows unsigned --dry-run with no expected hashes set to print candidate hashes', async () => {
    const { code, output } = await runWrapper(['testnet', 'deployer', '--dry-run']);
    expect(code, output).toBe(0);
    for (const crate of CRATES) {
      expect(output).toContain(`${crate}: ${hashes[crate]}`);
    }
    expect(fs.existsSync(deployLog)).toBe(true);
    expect(fs.readFileSync(deployLog, 'utf8')).toContain('--dry-run');
  });

  it('rejects --dry-run when a supplied expected hash mismatches and never calls the deployer', async () => {
    const { code, output } = await runWrapper(['testnet', 'deployer', '--dry-run'], {
      [ENV_KEY('stealth-registry')]: `0x${'ff'.repeat(32)}`,
    });
    expect(code).not.toBe(0);
    expect(output).toMatch(/stealth-registry SHA-256 mismatch/);
    expect(fs.existsSync(deployLog)).toBe(false);
  });
});
