import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ckbHashHex } from '../src/hash.js';
import { validateDeployment, type Deployment } from '../src/manifest.js';
import { CKB_RECIPE, SourceSession, ckbBuilder, readCkbRecipe } from '../src/provenance.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Export HEAD into a standalone git repo so throwaway commits never touch the main checkout. */
function createTempRepoFromHead(): string {
  const dir = makeTempDir('wraith-ckb-real-');
  const archive = path.join(dir, 'head.tar');
  execFileSync('git', ['archive', '--format=tar', '-o', archive, 'HEAD'], { cwd: repoRoot });
  execFileSync('tar', ['-xf', archive, '-C', dir]);
  fs.rmSync(archive);
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'ci@example.com');
  git(dir, 'config', 'user.name', 'ci');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'baseline');
  return dir;
}

function assertRiscv64Elf(bytes: Uint8Array, name: string): void {
  expect(bytes.length, `${name} ELF too small`).toBeGreaterThan(64);
  expect(Array.from(bytes.slice(0, 4)), `${name} ELF magic`).toEqual([0x7f, 0x45, 0x4c, 0x46]);
  expect(bytes[4], `${name} ELF class (64-bit)`).toBe(2);
  const eMachine = bytes[18] | (bytes[19] << 8);
  expect(eMachine, `${name} ELF e_machine (RISC-V)`).toBe(243);
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe.runIf(process.env.WRAITH_CKB_REAL_BUILD === '1')(
  'CKB real reproducible build fixture',
  () => {
    it(
      'reproduces identical RISC-V script hashes across independent clean worktrees',
      { timeout: 300_000 },
      async () => {
        const head = git(repoRoot, 'rev-parse', 'HEAD');
        const worktree1 = makeTempDir('wraith-ckb-wt1-');
        git(repoRoot, 'worktree', 'add', '--detach', '--force', worktree1, head);

        let lockHash: string;
        let namesHash: string;
        try {
          await ckbBuilder.prepare(worktree1);
          const lockBuilt = await ckbBuilder.collect(worktree1, 'wraith-stealth-lock');
          const namesBuilt = await ckbBuilder.collect(worktree1, 'wraith-names-type');
          assertRiscv64Elf(lockBuilt.bytes, 'wraith-stealth-lock');
          assertRiscv64Elf(namesBuilt.bytes, 'wraith-names-type');
          lockHash = ckbHashHex(lockBuilt.bytes);
          namesHash = ckbHashHex(namesBuilt.bytes);
        } finally {
          try {
            git(repoRoot, 'worktree', 'remove', '--force', worktree1);
          } catch {
            /* best effort */
          }
        }

        // Separate reproducible fixture record (historical ckb-testnet.json stays sourceCommit: null).
        const fixture: Deployment = {
          chain: 'ckb',
          network: 'ckb-reproducible-fixture',
          networkId: `0x${'00'.repeat(32)}`,
          recordedBy: 'deploy-script',
          contracts: [
            {
              name: 'wraith-stealth-lock',
              id: lockHash,
              version: '0.1.0',
              sourceCommit: head,
              provenance: { status: 'source-verified' },
              artifactHash: { algorithm: 'blake2b-256', value: lockHash },
              deployment: { height: 1 },
              ckb: {
                hashType: 'data2',
                cellDep: { txHash: `0x${'11'.repeat(32)}`, index: 0, depType: 'code' },
              },
            },
            {
              name: 'wraith-names-type',
              id: namesHash,
              version: '0.1.0',
              sourceCommit: head,
              provenance: { status: 'source-verified' },
              artifactHash: { algorithm: 'blake2b-256', value: namesHash },
              deployment: { height: 2 },
              ckb: {
                hashType: 'data2',
                cellDep: { txHash: `0x${'22'.repeat(32)}`, index: 0, depType: 'code' },
              },
            },
          ],
        };
        expect(validateDeployment(fixture)).toEqual([]);

        // Second independent worktree at a different path must reproduce the exact same hashes.
        const session = new SourceSession({ repoRoot });
        try {
          for (const contract of fixture.contracts) {
            expect(await session.check('ckb', contract)).toBeNull();
          }
        } finally {
          session.dispose();
        }
      },
    );

    it(
      'fails artifact match when CKB source or pinned toolchain versions change',
      { timeout: 300_000 },
      async () => {
        const tmpRepo = createTempRepoFromHead();
        const baselineCommit = git(tmpRepo, 'rev-parse', 'HEAD');

        const baselineSession = new SourceSession({ repoRoot: tmpRepo });
        let lockHash: string;
        try {
          await ckbBuilder.prepare(tmpRepo);
          lockHash = ckbHashHex((await ckbBuilder.collect(tmpRepo, 'wraith-stealth-lock')).bytes);
        } finally {
          baselineSession.dispose();
        }

        const lockContract = (commit: string) => ({
          name: 'wraith-stealth-lock',
          id: lockHash,
          sourceCommit: commit,
          artifactHash: { algorithm: 'blake2b-256' as const, value: lockHash },
          ckb: {
            hashType: 'data2' as const,
            cellDep: { txHash: `0x${'11'.repeat(32)}`, index: 0, depType: 'code' as const },
          },
        });

        // Confirm baseline passes before mutating source.
        const okSession = new SourceSession({ repoRoot: tmpRepo });
        try {
          expect(await okSession.check('ckb', lockContract(baselineCommit))).toBeNull();
        } finally {
          okSession.dispose();
        }

        // Mutate source -> real cargo build produces a different blake2b-256 hash.
        const lockMain = path.join(tmpRepo, 'ckb', 'contracts', 'wraith-stealth-lock', 'src', 'main.rs');
        const originalSrc = fs.readFileSync(lockMain, 'utf8');
        fs.writeFileSync(lockMain, originalSrc.replace('ArgsLengthNotEnough = 5', 'ArgsLengthNotEnough = 42'));
        git(tmpRepo, 'commit', '-qam', 'modify lock script');
        const changedSrcCommit = git(tmpRepo, 'rev-parse', 'HEAD');

        const changedSrcSession = new SourceSession({ repoRoot: tmpRepo });
        try {
          expect(await changedSrcSession.check('ckb', lockContract(changedSrcCommit))).toMatch(
            /building .* gives blake2b-256 0x/,
          );
        } finally {
          changedSrcSession.dispose();
        }

        // Mutate pinned riscvCcVersion -> rejected before build.
        const recipe = readCkbRecipe(tmpRepo);
        fs.writeFileSync(
          path.join(tmpRepo, CKB_RECIPE),
          JSON.stringify({ ...recipe, riscvCcVersion: '12.0.0' }, null, 2),
        );
        git(tmpRepo, 'commit', '-qam', 'bump gcc pin');
        const badCcCommit = git(tmpRepo, 'rev-parse', 'HEAD');

        const badCcSession = new SourceSession({ repoRoot: tmpRepo });
        try {
          expect(await badCcSession.check('ckb', lockContract(badCcCommit))).toMatch(
            /toolchain mismatch: .* pins riscv64-unknown-elf-gcc 12\.0\.0/,
          );
        } finally {
          badCcSession.dispose();
        }

        // Mutate pinned rustToolchain -> rejected before build.
        fs.writeFileSync(
          path.join(tmpRepo, CKB_RECIPE),
          JSON.stringify({ ...recipe, rustToolchain: '1.99.0' }, null, 2),
        );
        git(tmpRepo, 'commit', '-qam', 'bump rust pin');
        const badRustCommit = git(tmpRepo, 'rev-parse', 'HEAD');

        const badRustSession = new SourceSession({ repoRoot: tmpRepo });
        try {
          expect(await badRustSession.check('ckb', lockContract(badRustCommit))).toMatch(
            /toolchain mismatch: .* pins rustc 1\.99\.0/,
          );
        } finally {
          badRustSession.dispose();
        }
      },
    );
  },
);
