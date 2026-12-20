#!/usr/bin/env tsx
/**
 * stellar/scripts/rehearse-multisig-rotation.ts
 *
 * Non-production public Stellar Testnet drill verifying:
 *   1. Initial 3-of-5 signer installation & master-key disablement (weight 0).
 *   2. Atomic 3-of-5 authority handoff to a new signer set.
 *   3. Negative proofs: old 3-of-5 quorum & disabled master key fail (`tx_bad_auth`).
 *   4. Positive proof: new 3-of-5 quorum executes a safe operation (`manageData`).
 *   5. Lost/replaced signer recovery path without production keys.
 *   6. Full rollback to prior authority quorum & post-rollback verification.
 *
 * Secret seeds are generated in memory only, never persisted, and verified redacted
 * before emitting any report or evidence JSON.
 *
 * Usage:
 *   pnpm exec tsx stellar/scripts/rehearse-multisig-rotation.ts [--dry-run] [--out <path>]
 */

import {
  BASE_FEE,
  Horizon,
  Keypair,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

export const TESTNET_HORIZON_URL = 'https://horizon-testnet.stellar.org';
export const TESTNET_FRIENDBOT_URL = 'https://friendbot.stellar.org';
export const TESTNET_EXPLORER_TX = 'https://stellar.expert/explorer/testnet/tx';
export const TESTNET_EXPLORER_ACCOUNT = 'https://stellar.expert/explorer/testnet/account';

export interface SignerEntrySummary {
  label: string;
  key: string;
  weight: number;
}

export interface AccountSnapshot {
  accountId: string;
  sequence: string;
  lastModifiedLedger: number;
  masterWeight: number;
  thresholds: {
    low: number;
    med: number;
    high: number;
  };
  signers: Array<{
    key: string;
    weight: number;
    type: string;
  }>;
}

export interface DrillStepEvidence {
  step: string;
  title: string;
  expectedOutcome: 'tx_success' | 'tx_bad_auth';
  actualOutcome: string;
  passed: boolean;
  txHash: string;
  ledger: number | null;
  explorerUrl: string;
  unsignedXdrSha256: string;
  signedXdrSha256: string;
  coSigners: string[];
  snapshotAfter?: AccountSnapshot;
}

export interface DrillEvidenceReport {
  issue: string;
  network: 'testnet';
  networkPassphrase: string;
  horizonUrl: string;
  executedAt: string;
  dryRun: boolean;
  productionKeysUsed: false;
  authorityAccount: string;
  authorityExplorerUrl: string;
  roles: {
    initialAuthority: SignerEntrySummary[];
    rotatedAuthority: SignerEntrySummary[];
    lostSigner: SignerEntrySummary;
    replacementSigner: SignerEntrySummary;
  };
  steps: DrillStepEvidence[];
  artifacts: Record<string, string>;
  secretsRedacted: true;
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function assertNoStellarSeeds(serialized: string): void {
  const seedPattern = /\bS[A-Z2-7]{55}\b/g;
  if (seedPattern.test(serialized)) {
    throw new Error('Refusing to emit evidence: unredacted Stellar secret seed detected');
  }
}

export function parseCliArgs(argv: string[]): {
  network: string;
  outPath: string | null;
  dryRun: boolean;
} {
  let network = 'testnet';
  let outPath: string | null = null;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--network') {
      network = argv[++i] ?? '';
    } else if (arg === '--out') {
      outPath = argv[++i] ?? null;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (network !== 'testnet') {
    throw new Error(
      `Refusing to run drill against '${network}': only non-production 'testnet' is permitted`,
    );
  }

  return { network, outPath, dryRun };
}

function summarizeSigners(prefix: string, keys: Keypair[], weight = 1): SignerEntrySummary[] {
  return keys.map((kp, idx) => ({
    label: `${prefix}-${idx + 1}`,
    key: kp.publicKey(),
    weight,
  }));
}

async function fetchAccountSnapshot(
  server: Horizon.Server,
  accountId: string,
): Promise<AccountSnapshot> {
  const acct = await server.loadAccount(accountId);
  const masterEntry = acct.signers.find((s) => s.key === accountId);
  return {
    accountId: acct.accountId(),
    sequence: acct.sequenceNumber(),
    lastModifiedLedger: acct.last_modified_ledger,
    masterWeight: masterEntry ? masterEntry.weight : acct.thresholds.low_threshold,
    thresholds: {
      low: acct.thresholds.low_threshold,
      med: acct.thresholds.med_threshold,
      high: acct.thresholds.high_threshold,
    },
    signers: acct.signers.map((s) => ({
      key: s.key,
      weight: s.weight,
      type: s.type,
    })),
  };
}

async function fundViaFriendbot(publicKey: string): Promise<void> {
  const url = `${TESTNET_FRIENDBOT_URL}/?addr=${encodeURIComponent(publicKey)}`;
  const res = await fetch(url);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Friendbot funding failed (${res.status}): ${body}`);
  }
}

function extractHorizonTxFailureCode(err: any): string {
  const txCode = err?.response?.data?.extras?.result_codes?.transaction;
  if (typeof txCode === 'string') return txCode;
  const status = err?.response?.status;
  if (status) return `http_${status}`;
  return err?.message ?? 'unknown_error';
}

async function submitStepTx(params: {
  server: Horizon.Server;
  step: string;
  title: string;
  sourceAccountId: string;
  operations: ReturnType<typeof Operation.setOptions>[];
  signers: Array<{ label: string; kp: Keypair }>;
  expectedOutcome: 'tx_success' | 'tx_bad_auth';
  captureSnapshotAfter?: boolean;
}): Promise<DrillStepEvidence> {
  const account = await params.server.loadAccount(params.sourceAccountId);
  let builder = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  }).setTimeout(60);

  for (const op of params.operations) {
    builder = builder.addOperation(op);
  }

  const unsignedTx: Transaction = builder.build();
  const unsignedXdrSha256 = sha256Hex(unsignedTx.toEnvelope().toXDR());
  const txHash = unsignedTx.hash().toString('hex');

  for (const s of params.signers) {
    unsignedTx.sign(s.kp);
  }

  const signedXdrSha256 = sha256Hex(unsignedTx.toEnvelope().toXDR());

  if (params.expectedOutcome === 'tx_success') {
    const result = await params.server.submitTransaction(unsignedTx);
    const snapshotAfter = params.captureSnapshotAfter
      ? await fetchAccountSnapshot(params.server, params.sourceAccountId)
      : undefined;

    return {
      step: params.step,
      title: params.title,
      expectedOutcome: 'tx_success',
      actualOutcome: 'tx_success',
      passed: result.successful === true,
      txHash: result.hash,
      ledger: result.ledger,
      explorerUrl: `${TESTNET_EXPLORER_TX}/${result.hash}`,
      unsignedXdrSha256,
      signedXdrSha256,
      coSigners: params.signers.map((s) => `${s.label} (${s.kp.publicKey()})`),
      ...(snapshotAfter ? { snapshotAfter } : {}),
    };
  }

  try {
    await params.server.submitTransaction(unsignedTx);
    throw new Error(`Expected ${params.step} to be rejected (tx_bad_auth), but it succeeded`);
  } catch (err: any) {
    const code = extractHorizonTxFailureCode(err);
    const passed = code === 'tx_bad_auth';
    if (!passed) {
      throw new Error(`Expected tx_bad_auth in ${params.step}, got '${code}'`);
    }
    return {
      step: params.step,
      title: params.title,
      expectedOutcome: 'tx_bad_auth',
      actualOutcome: code,
      passed,
      txHash,
      ledger: null,
      explorerUrl: `${TESTNET_EXPLORER_TX}/${txHash}`,
      unsignedXdrSha256,
      signedXdrSha256,
      coSigners: params.signers.map((s) => `${s.label} (${s.kp.publicKey()})`),
    };
  }
}

export function computeArtifactHashes(repoRoot: string): Record<string, string> {
  const files = [
    'stellar/scripts/setup-multisig.sh',
    'stellar/scripts/rehearse-multisig-rotation.ts',
  ];
  const hashes: Record<string, string> = {};
  for (const rel of files) {
    const abs = path.join(repoRoot, rel);
    if (fs.existsSync(abs)) {
      const normalized = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
      hashes[rel] = sha256Hex(normalized);
    }
  }
  return hashes;
}

export async function runDrill(options: {
  dryRun: boolean;
  repoRoot: string;
}): Promise<DrillEvidenceReport> {
  // Generate ephemeral testnet-only keypairs in memory (never written to disk).
  const authority = Keypair.random();
  const oldSigners = Array.from({ length: 5 }, () => Keypair.random());
  const newSigners = Array.from({ length: 5 }, () => Keypair.random());
  const replacementSigner = Keypair.random();

  const roles = {
    initialAuthority: summarizeSigners('old-guardian', oldSigners, 1),
    rotatedAuthority: summarizeSigners('new-guardian', newSigners, 1),
    lostSigner: {
      label: 'new-guardian-5-lost',
      key: newSigners[4].publicKey(),
      weight: 1,
    },
    replacementSigner: {
      label: 'recovery-guardian-5',
      key: replacementSigner.publicKey(),
      weight: 1,
    },
  };

  const artifacts = computeArtifactHashes(options.repoRoot);

  if (options.dryRun) {
    const planSteps: Array<{ step: string; title: string; expectedOutcome: 'tx_success' | 'tx_bad_auth' }> = [
      { step: '1-setup-initial-3-of-5', title: 'Configure initial 3-of-5 quorum & disable master key', expectedOutcome: 'tx_success' },
      { step: '2-handoff-to-new-quorum', title: 'Atomic handoff from old 3-of-5 to new 3-of-5 quorum', expectedOutcome: 'tx_success' },
      { step: '3a-reject-old-quorum', title: 'Prove old 3-of-5 quorum cannot act after handoff', expectedOutcome: 'tx_bad_auth' },
      { step: '3b-reject-master-key', title: 'Prove disabled master key cannot act', expectedOutcome: 'tx_bad_auth' },
      { step: '4-new-quorum-operation', title: 'Prove new 3-of-5 quorum performs safe manageData op', expectedOutcome: 'tx_success' },
      { step: '5a-recover-lost-signer', title: 'Replace lost new-guardian-5 with recovery-guardian-5 via 3-of-5', expectedOutcome: 'tx_success' },
      { step: '5b-reject-lost-signer', title: 'Prove lost signer + 2 signers fails quorum (weight 2 < 3)', expectedOutcome: 'tx_bad_auth' },
      { step: '5c-recovery-quorum-op', title: 'Prove recovered quorum including replacement signer succeeds', expectedOutcome: 'tx_success' },
      { step: '6a-rollback-to-initial', title: 'Rollback authority to initial 3-of-5 set and clear test data', expectedOutcome: 'tx_success' },
      { step: '6b-reject-rolled-out-quorum', title: 'Prove rolled-out quorum cannot act after rollback', expectedOutcome: 'tx_bad_auth' },
      { step: '6c-post-rollback-verify', title: 'Prove restored initial quorum can execute safe check', expectedOutcome: 'tx_success' },
    ];

    return {
      issue: '#315',
      network: 'testnet',
      networkPassphrase: Networks.TESTNET,
      horizonUrl: TESTNET_HORIZON_URL,
      executedAt: new Date().toISOString(),
      dryRun: true,
      productionKeysUsed: false,
      authorityAccount: authority.publicKey(),
      authorityExplorerUrl: `${TESTNET_EXPLORER_ACCOUNT}/${authority.publicKey()}`,
      roles,
      steps: planSteps.map((p) => ({
        ...p,
        actualOutcome: 'dry_run_skipped',
        passed: true,
        txHash: '0'.repeat(64),
        ledger: null,
        explorerUrl: `${TESTNET_EXPLORER_TX}/${'0'.repeat(64)}`,
        unsignedXdrSha256: sha256Hex(`dry-run:${p.step}`),
        signedXdrSha256: sha256Hex(`dry-run-signed:${p.step}`),
        coSigners: ['redacted-dry-run-quorum'],
      })),
      artifacts,
      secretsRedacted: true,
    };
  }

  const server = new Horizon.Server(TESTNET_HORIZON_URL);
  console.log(`[1/12] Funding ephemeral testnet authority account: ${authority.publicKey()}`);
  await fundViaFriendbot(authority.publicKey());

  const steps: DrillStepEvidence[] = [];

  // Step 1: Initial 3-of-5 setup (masterWeight = 0)
  console.log('[2/12] Installing initial 3-of-5 authority and disabling master weight...');
  steps.push(
    await submitStepTx({
      server,
      step: '1-setup-initial-3-of-5',
      title: 'Configure initial 3-of-5 quorum & disable master key',
      sourceAccountId: authority.publicKey(),
      operations: [
        ...oldSigners.map((kp) =>
          Operation.setOptions({ signer: { ed25519PublicKey: kp.publicKey(), weight: 1 } }),
        ),
        Operation.setOptions({
          masterWeight: 0,
          lowThreshold: 3,
          medThreshold: 3,
          highThreshold: 3,
        }),
      ],
      signers: [{ label: 'authority-master-bootstrap', kp: authority }],
      expectedOutcome: 'tx_success',
      captureSnapshotAfter: true,
    }),
  );

  // Step 2: Atomic handoff from old 3-of-5 to new 3-of-5 quorum
  console.log('[3/12] Executing atomic 3-of-5 handoff from old quorum to new quorum...');
  steps.push(
    await submitStepTx({
      server,
      step: '2-handoff-to-new-quorum',
      title: 'Atomic handoff from old 3-of-5 to new 3-of-5 quorum',
      sourceAccountId: authority.publicKey(),
      operations: [
        ...newSigners.map((kp) =>
          Operation.setOptions({ signer: { ed25519PublicKey: kp.publicKey(), weight: 1 } }),
        ),
        ...oldSigners.map((kp) =>
          Operation.setOptions({ signer: { ed25519PublicKey: kp.publicKey(), weight: 0 } }),
        ),
      ],
      signers: [
        { label: 'old-guardian-1', kp: oldSigners[0] },
        { label: 'old-guardian-2', kp: oldSigners[1] },
        { label: 'old-guardian-3', kp: oldSigners[2] },
      ],
      expectedOutcome: 'tx_success',
      captureSnapshotAfter: true,
    }),
  );

  // Step 3a: Prove old authority quorum cannot act
  console.log('[4/12] Verifying old 3-of-5 quorum is rejected (tx_bad_auth)...');
  steps.push(
    await submitStepTx({
      server,
      step: '3a-reject-old-quorum',
      title: 'Prove old 3-of-5 quorum cannot act after handoff',
      sourceAccountId: authority.publicKey(),
      operations: [
        Operation.manageData({ name: 'drill:old_auth_check', value: 'should_fail' }),
      ],
      signers: [
        { label: 'old-guardian-1', kp: oldSigners[0] },
        { label: 'old-guardian-2', kp: oldSigners[1] },
        { label: 'old-guardian-3', kp: oldSigners[2] },
      ],
      expectedOutcome: 'tx_bad_auth',
    }),
  );

  // Step 3b: Prove disabled master key cannot act
  console.log('[5/12] Verifying disabled master key is rejected (tx_bad_auth)...');
  steps.push(
    await submitStepTx({
      server,
      step: '3b-reject-master-key',
      title: 'Prove disabled master key cannot act',
      sourceAccountId: authority.publicKey(),
      operations: [
        Operation.manageData({ name: 'drill:master_key_check', value: 'should_fail' }),
      ],
      signers: [{ label: 'authority-master-disabled', kp: authority }],
      expectedOutcome: 'tx_bad_auth',
    }),
  );

  // Step 4: New 3-of-5 quorum performs a safe operation
  console.log('[6/12] Verifying new 3-of-5 quorum succeeds on safe manageData operation...');
  steps.push(
    await submitStepTx({
      server,
      step: '4-new-quorum-operation',
      title: 'Prove new 3-of-5 quorum performs safe manageData op',
      sourceAccountId: authority.publicKey(),
      operations: [
        Operation.manageData({ name: 'drill:handoff_verified', value: 'quorum-3-of-5-ok' }),
      ],
      signers: [
        { label: 'new-guardian-1', kp: newSigners[0] },
        { label: 'new-guardian-2', kp: newSigners[1] },
        { label: 'new-guardian-4', kp: newSigners[3] },
      ],
      expectedOutcome: 'tx_success',
    }),
  );

  // Step 5a: Lost / replaced signer recovery without production keys
  console.log('[7/12] Simulating loss of new-guardian-5; replacing via 3-of-5 recovery quorum...');
  steps.push(
    await submitStepTx({
      server,
      step: '5a-recover-lost-signer',
      title: 'Replace lost new-guardian-5 with recovery-guardian-5 via 3-of-5',
      sourceAccountId: authority.publicKey(),
      operations: [
        Operation.setOptions({ signer: { ed25519PublicKey: newSigners[4].publicKey(), weight: 0 } }),
        Operation.setOptions({
          signer: { ed25519PublicKey: replacementSigner.publicKey(), weight: 1 },
        }),
      ],
      signers: [
        { label: 'new-guardian-1', kp: newSigners[0] },
        { label: 'new-guardian-2', kp: newSigners[1] },
        { label: 'new-guardian-3', kp: newSigners[2] },
      ],
      expectedOutcome: 'tx_success',
      captureSnapshotAfter: true,
    }),
  );

  // Step 5b: Lost signer + 2 active signers fails threshold check (weight 2 < 3)
  console.log('[8/12] Verifying revoked lost signer cannot contribute toward quorum...');
  steps.push(
    await submitStepTx({
      server,
      step: '5b-reject-lost-signer',
      title: 'Prove lost signer + 2 signers fails quorum (weight 2 < 3)',
      sourceAccountId: authority.publicKey(),
      operations: [
        Operation.manageData({ name: 'drill:lost_signer_check', value: 'should_fail' }),
      ],
      signers: [
        { label: 'new-guardian-1', kp: newSigners[0] },
        { label: 'new-guardian-2', kp: newSigners[1] },
        { label: 'new-guardian-5-lost', kp: newSigners[4] },
      ],
      expectedOutcome: 'tx_bad_auth',
    }),
  );

  // Step 5c: Replacement signer participates in 3-of-5 quorum
  console.log('[9/12] Verifying recovery-guardian-5 participates in 3-of-5 quorum...');
  steps.push(
    await submitStepTx({
      server,
      step: '5c-recovery-quorum-op',
      title: 'Prove recovered quorum including replacement signer succeeds',
      sourceAccountId: authority.publicKey(),
      operations: [
        Operation.manageData({ name: 'drill:recovery_verified', value: 'replacement-ok' }),
      ],
      signers: [
        { label: 'new-guardian-1', kp: newSigners[0] },
        { label: 'new-guardian-2', kp: newSigners[1] },
        { label: 'recovery-guardian-5', kp: replacementSigner },
      ],
      expectedOutcome: 'tx_success',
    }),
  );

  // Step 6a: Rollback to initial authority set & clear drill markers
  console.log('[10/12] Rolling back authority to initial 3-of-5 quorum...');
  steps.push(
    await submitStepTx({
      server,
      step: '6a-rollback-to-initial',
      title: 'Rollback authority to initial 3-of-5 set and clear test data',
      sourceAccountId: authority.publicKey(),
      operations: [
        ...oldSigners.map((kp) =>
          Operation.setOptions({ signer: { ed25519PublicKey: kp.publicKey(), weight: 1 } }),
        ),
        ...newSigners.slice(0, 4).map((kp) =>
          Operation.setOptions({ signer: { ed25519PublicKey: kp.publicKey(), weight: 0 } }),
        ),
        Operation.setOptions({
          signer: { ed25519PublicKey: replacementSigner.publicKey(), weight: 0 },
        }),
        Operation.manageData({ name: 'drill:handoff_verified', value: null }),
        Operation.manageData({ name: 'drill:recovery_verified', value: null }),
      ],
      signers: [
        { label: 'new-guardian-1', kp: newSigners[0] },
        { label: 'new-guardian-3', kp: newSigners[2] },
        { label: 'recovery-guardian-5', kp: replacementSigner },
      ],
      expectedOutcome: 'tx_success',
      captureSnapshotAfter: true,
    }),
  );

  // Step 6b: Confirm rotated-out quorum cannot act post-rollback
  console.log('[11/12] Verifying rolled-out quorum is rejected post-rollback...');
  steps.push(
    await submitStepTx({
      server,
      step: '6b-reject-rolled-out-quorum',
      title: 'Prove rolled-out quorum cannot act after rollback',
      sourceAccountId: authority.publicKey(),
      operations: [
        Operation.manageData({ name: 'drill:post_rollback_denied', value: 'should_fail' }),
      ],
      signers: [
        { label: 'new-guardian-1', kp: newSigners[0] },
        { label: 'new-guardian-2', kp: newSigners[1] },
        { label: 'recovery-guardian-5', kp: replacementSigner },
      ],
      expectedOutcome: 'tx_bad_auth',
    }),
  );

  // Step 6c: Confirm restored initial quorum succeeds on safe check
  console.log('[12/12] Verifying restored initial quorum performs safe post-rollback check...');
  steps.push(
    await submitStepTx({
      server,
      step: '6c-post-rollback-verify',
      title: 'Prove restored initial quorum can execute safe check',
      sourceAccountId: authority.publicKey(),
      operations: [Operation.bumpSequence({ bumpTo: '0' })],
      signers: [
        { label: 'old-guardian-1', kp: oldSigners[0] },
        { label: 'old-guardian-2', kp: oldSigners[1] },
        { label: 'old-guardian-3', kp: oldSigners[2] },
      ],
      expectedOutcome: 'tx_success',
      captureSnapshotAfter: true,
    }),
  );

  return {
    issue: '#315',
    network: 'testnet',
    networkPassphrase: Networks.TESTNET,
    horizonUrl: TESTNET_HORIZON_URL,
    executedAt: new Date().toISOString(),
    dryRun: false,
    productionKeysUsed: false,
    authorityAccount: authority.publicKey(),
    authorityExplorerUrl: `${TESTNET_EXPLORER_ACCOUNT}/${authority.publicKey()}`,
    roles,
    steps,
    artifacts,
    secretsRedacted: true,
  };
}

async function main(): Promise<void> {
  const { outPath, dryRun } = parseCliArgs(process.argv.slice(2));
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(__dirname, '../..');

  const report = await runDrill({ dryRun, repoRoot });
  const serialized = JSON.stringify(report, null, 2) + '\n';
  assertNoStellarSeeds(serialized);

  if (outPath) {
    const resolvedOut = path.resolve(process.cwd(), outPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, serialized, 'utf8');
    console.log(`Redacted evidence written to: ${resolvedOut}`);
  } else {
    console.log(serialized);
  }
}

const isEntrypoint =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  main().catch((err) => {
    console.error('[ERROR]', err?.message ?? err);
    process.exit(1);
  });
}
