import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { base64 } from '@scure/base';
import { afterEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/hash.js';
import {
  makeStellarBuilder,
  readStellarRecipe,
  STELLAR_RECIPE,
  type StellarRecipe,
} from '../src/provenance.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wraith-stellar-build-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

const VALID_RECIPE: StellarRecipe = {
  rustToolchain: '1.98.1',
  stellarCli: '26.1.0',
  target: 'wasm32-unknown-unknown',
  remapPathPrefix: '/build',
  packages: ['stealth-announcer', 'stealth-registry', 'stealth-sender', 'wraith-names'],
};

function writeRecipe(dir: string, recipe: unknown = VALID_RECIPE) {
  const file = path.join(dir, STELLAR_RECIPE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(recipe, null, 2));
}

function fakeInstanceEntry(wasmHashHex: string): string {
  const buf = new Uint8Array(92);
  // executableType = 0 (WASM) at bytes 56..60 (already 0)
  const hashBytes = Buffer.from(wasmHashHex.replace(/^0x/, ''), 'hex');
  buf.set(hashBytes, 60);
  return base64.encode(buf);
}

describe('readStellarRecipe', () => {
  it('reads a valid stellar/build-recipe.json', () => {
    const dir = tempDir();
    writeRecipe(dir);
    expect(readStellarRecipe(dir)).toEqual(VALID_RECIPE);
  });

  it('rejects a missing recipe', () => {
    expect(() => readStellarRecipe(tempDir())).toThrow(/missing at this commit/);
  });

  it('rejects malformed recipe fields', () => {
    const dir = tempDir();
    writeRecipe(dir, {
      rustToolchain: 'stable',
      stellarCli: 'latest',
      target: 'x86_64-unknown-linux-gnu',
      remapPathPrefix: 'relative/path',
      packages: [],
    });
    expect(() => readStellarRecipe(dir)).toThrow(
      /rustToolchain must be x\.y\.z; stellarCli must be x\.y\.z; target must be a wasm32 target triple; remapPathPrefix must be an absolute POSIX path; packages must be a non-empty list/,
    );
  });
});

describe('makeStellarBuilder', () => {
  it('checks pinned toolchains, remaps paths, builds with --locked, and optimizes', async () => {
    const dir = tempDir();
    writeRecipe(dir);
    const calls: Array<{ cmd: string; args: string[]; rustflags?: string }> = [];
    const expectedBytes = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

    const builder = makeStellarBuilder({
      cargoHome: '/home/ci/.cargo',
      exec(cmd, args, { env }) {
        calls.push({ cmd, args, rustflags: env.RUSTFLAGS });
        if (cmd === 'rustc') return 'rustc 1.98.1 (797e8a9bc 2026-08-05)\n';
        if (cmd === 'stellar' && args[0] === '--version') return 'stellar 26.1.0 (abc123)\n';
        if (cmd === 'stellar' && args[0] === 'contract') {
          const outIdx = args.indexOf('--wasm-out');
          fs.writeFileSync(args[outIdx + 1], expectedBytes);
        }
        return '';
      },
    });

    await builder.prepare(dir);
    const built = await builder.collect(dir, 'stealth-announcer');

    expect(calls[0]).toMatchObject({ cmd: 'rustc', args: ['--version'] });
    expect(calls[1]).toMatchObject({ cmd: 'stellar', args: ['--version'] });
    expect(calls[2].cmd).toBe('cargo');
    expect(calls[2].args).toEqual([
      'build',
      '--target',
      'wasm32-unknown-unknown',
      '--release',
      '--locked',
    ]);
    expect(calls[2].rustflags).toContain(`--remap-path-prefix=${dir}=/build`);
    expect(calls[2].rustflags).toContain('--remap-path-prefix=/home/ci/.cargo=/build/.cargo');
    expect(new Uint8Array(built.bytes)).toEqual(expectedBytes);
  });

  it('refuses a rustc version mismatch', () => {
    const dir = tempDir();
    writeRecipe(dir);
    const builder = makeStellarBuilder({
      exec(cmd) {
        if (cmd === 'rustc') return 'rustc 1.93.1 (01f6ddf75 2026-02-11)\n';
        return '';
      },
    });
    expect(() => builder.prepare(dir)).toThrow(/pins rustc 1\.98\.1, installed rustc is 1\.93\.1/);
  });

  it('refuses a stellar-cli version mismatch', () => {
    const dir = tempDir();
    writeRecipe(dir);
    const builder = makeStellarBuilder({
      exec(cmd) {
        if (cmd === 'rustc') return 'rustc 1.98.1 (797e8a9bc 2026-08-05)\n';
        if (cmd === 'stellar') return 'stellar 26.0.0 (60f7458)\n';
        return '';
      },
    });
    expect(() => builder.prepare(dir)).toThrow(
      /pins stellar 26\.1\.0, installed stellar is 26\.0\.0/,
    );
  });

  it('verifies live on-chain WASM hash identity and fails on drift', async () => {
    const bytes = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const hash = sha256Hex(bytes);
    const otherHash = `0x${'ab'.repeat(32)}`;
    const contract = {
      name: 'stealth-announcer',
      id: 'CCJLJ2QRBJAAKIG6ELNQVXLLWMKKWVN5O2FKWUETHZGMPAD4MHK7WVWL',
      sourceCommit: 'a'.repeat(40),
      artifactHash: { algorithm: 'sha256' as const, value: hash },
    };

    const matching = makeStellarBuilder({
      fetchInstance: async () => ({
        xdr: fakeInstanceEntry(hash),
        lastModifiedLedgerSeq: 1977426,
      }),
    });
    expect(
      await matching.checkIdentity!(contract, { bytes }, 'https://soroban-testnet.stellar.org'),
    ).toBeNull();

    const drifted = makeStellarBuilder({
      fetchInstance: async () => ({
        xdr: fakeInstanceEntry(otherHash),
        lastModifiedLedgerSeq: 1977426,
      }),
    });
    expect(
      await drifted.checkIdentity!(contract, { bytes }, 'https://soroban-testnet.stellar.org'),
    ).toMatch(/on-chain wasm hash .* differs from locally built/);
  });
});
