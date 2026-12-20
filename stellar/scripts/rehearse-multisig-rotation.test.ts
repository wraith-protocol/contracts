/**
 * rehearse-multisig-rotation.test.ts
 *
 * Unit and invariant tests for the public-testnet multisig rotation,
 * lost-signer recovery, and rollback drill runner (#315).
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  assertNoStellarSeeds,
  parseCliArgs,
  runDrill,
  sha256Hex,
  type DrillStepEvidence,
} from './rehearse-multisig-rotation.js';

describe('rehearse-multisig-rotation.ts CLI and safety guards', () => {
  it('defaults to non-production testnet and rejects non-testnet networks', () => {
    expect(parseCliArgs([])).toEqual({
      network: 'testnet',
      outPath: null,
      dryRun: false,
    });
    expect(parseCliArgs(['--dry-run', '--out', 'evidence.json'])).toEqual({
      network: 'testnet',
      outPath: 'evidence.json',
      dryRun: true,
    });
    expect(() => parseCliArgs(['--network', 'mainnet'])).toThrow(/only non-production 'testnet'/);
    expect(() => parseCliArgs(['--network', 'futurenet'])).toThrow(/only non-production 'testnet'/);
  });

  it('rejects unredacted Stellar secret seeds in evidence output', () => {
    const fakeSeed = 'S' + 'A'.repeat(55);
    expect(() => assertNoStellarSeeds(`{"secret":"${fakeSeed}"}`)).toThrow(/secret seed/);
    expect(() =>
      assertNoStellarSeeds(`{"publicKey":"G${'B'.repeat(55)}"}`),
    ).not.toThrow();
  });

  it('produces complete redacted dry-run drill report covering handoff, recovery, and rollback', async () => {
    const repoRoot = path.resolve(__dirname, '../..');
    const report = await runDrill({ dryRun: true, repoRoot });

    expect(report.issue).toBe('#315');
    expect(report.network).toBe('testnet');
    expect(report.productionKeysUsed).toBe(false);
    expect(report.secretsRedacted).toBe(true);
    expect(report.roles.initialAuthority).toHaveLength(5);
    expect(report.roles.rotatedAuthority).toHaveLength(5);
    expect(report.roles.lostSigner.key).toBe(report.roles.rotatedAuthority[4].key);
    expect(report.roles.replacementSigner.key).toMatch(/^G[A-Z2-7]{55}$/);

    const stepIds = report.steps.map((s: DrillStepEvidence) => s.step);
    expect(stepIds).toEqual([
      '1-setup-initial-3-of-5',
      '2-handoff-to-new-quorum',
      '3a-reject-old-quorum',
      '3b-reject-master-key',
      '4-new-quorum-operation',
      '5a-recover-lost-signer',
      '5b-reject-lost-signer',
      '5c-recovery-quorum-op',
      '6a-rollback-to-initial',
      '6b-reject-rolled-out-quorum',
      '6c-post-rollback-verify',
    ]);

    expect(report.artifacts['stellar/scripts/setup-multisig.sh']).toMatch(/^[a-f0-9]{64}$/);
    expect(report.artifacts['stellar/scripts/rehearse-multisig-rotation.ts']).toMatch(/^[a-f0-9]{64}$/);
    expect(() => assertNoStellarSeeds(JSON.stringify(report))).not.toThrow();
  });

  it('committed testnet drill evidence matches recorded script hashes and contains no secrets', () => {
    const evidencePath = path.resolve(
      __dirname,
      'fixtures/testnet-multisig-rotation-evidence.json',
    );
    if (!fs.existsSync(evidencePath)) {
      return;
    }
    const raw = fs.readFileSync(evidencePath, 'utf8');
    assertNoStellarSeeds(raw);

    const parsed = JSON.parse(raw);
    expect(parsed.dryRun).toBe(false);
    expect(parsed.productionKeysUsed).toBe(false);
    expect(parsed.network).toBe('testnet');
    expect(parsed.steps.length).toBeGreaterThanOrEqual(11);
    for (const step of parsed.steps) {
      expect(step.passed).toBe(true);
      expect(step.txHash).toMatch(/^[a-f0-9]{64}$/);
      expect(step.unsignedXdrSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(step.signedXdrSha256).toMatch(/^[a-f0-9]{64}$/);
    }

    const setupSh = fs.readFileSync(path.resolve(__dirname, 'setup-multisig.sh'), 'utf8').replace(/\r\n/g, '\n');
    expect(parsed.artifacts['stellar/scripts/setup-multisig.sh']).toBe(sha256Hex(setupSh));
  });
});
