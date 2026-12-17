#!/usr/bin/env tsx
/**
 * Wraith Names TTL Keeper
 *
 * Permissionless keeper that finds registered names, reads their remaining TTL
 * from Soroban RPC and submits real `bulk_renew` / `extend_name_ttl` transactions
 * for names below the threshold. Exits nonzero if names cannot be enumerated, a
 * TTL cannot be read, or a submission fails.
 *
 * Usage:
 *   tsx keeper.ts extend --network testnet --contract <id> --start-ledger <n> [--batch-size 20] [--index-file names.json] [--dry-run]
 */

import { Command } from 'commander';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_EXTEND_TO_LEDGERS,
  DEFAULT_THRESHOLD_LEDGERS,
  KeeperError,
  MAX_BULK_RENEW_BATCH_SIZE,
  estimateKeeperCost,
  loadIndexFile,
  runKeeper,
} from './keeper-core';
import { SorobanKeeperRpc } from './keeper-rpc';

const DEFAULT_THRESHOLD = DEFAULT_THRESHOLD_LEDGERS; // ~1 day, matches TTL_THRESHOLD in the contract
const DEFAULT_EXTEND_TO = DEFAULT_EXTEND_TO_LEDGERS; // ~30 days, matches TTL_EXTEND_TO in the contract

const NETWORKS = {
  testnet: { passphrase: Networks.TESTNET, rpcUrl: 'https://soroban-testnet.stellar.org' },
  mainnet: { passphrase: Networks.PUBLIC, rpcUrl: 'https://mainnet.sorobanrpc.com' },
} as const;

function parseStrictInt(raw: string): number {
  const trimmed = raw.trim();
  return /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

async function main() {
  const program = new Command();
  program.name('wraith-names-keeper').description('TTL keeper for the Wraith Names contract');

  program
    .command('extend')
    .description('Extend the TTL of registered names that are close to expiry')
    .option('--network <network>', 'testnet or mainnet', 'testnet')
    .option('--contract <id>', 'Wraith Names contract ID', process.env.WRAITH_NAMES_CONTRACT_ID)
    .option('--start-ledger <n>', 'first ledger to scan events from (contract deployment ledger)')
    .option('--index-file <path>', 'JSON array of names from an off-chain index (merged with events)')
    .option('--threshold <ledgers>', 'extend when remaining TTL is below this', String(DEFAULT_THRESHOLD))
    .option('--extend-to <ledgers>', 'ledgers from now to extend to', String(DEFAULT_EXTEND_TO))
    .option(
      '--batch-size <n>',
      `names per bulk_renew transaction (1..${MAX_BULK_RENEW_BATCH_SIZE}; 1 forces extend_name_ttl)`,
      String(DEFAULT_BATCH_SIZE),
    )
    .option('--secret-key <key>', 'keeper secret key (or WRAITH_KEEPER_SECRET)', process.env.WRAITH_KEEPER_SECRET)
    .option('--rpc-url <url>', 'Soroban RPC URL')
    .option('--dry-run', 'read TTLs and report, but submit nothing', false)
    .action(async (o) => {
      try {
        if (!o.contract) throw new KeeperError('config', '--contract or WRAITH_NAMES_CONTRACT_ID required');
        if (o.network !== 'testnet' && o.network !== 'mainnet') {
          throw new KeeperError('config', `unknown network ${o.network}`);
        }
        if (!o.dryRun && !o.secretKey) {
          throw new KeeperError('config', 'set WRAITH_KEEPER_SECRET or --secret-key (not needed with --dry-run)');
        }
        const net = NETWORKS[o.network as 'testnet' | 'mainnet'];
        const rpc = new SorobanKeeperRpc(
          o.rpcUrl ?? net.rpcUrl,
          o.contract,
          net.passphrase,
          o.secretKey ? Keypair.fromSecret(o.secretKey) : undefined,
        );
        const report = await runKeeper(
          rpc,
          {
            threshold: parseStrictInt(o.threshold),
            extendTo: parseStrictInt(o.extendTo),
            batchSize: parseStrictInt(o.batchSize),
            dryRun: o.dryRun,
            startLedger: o.startLedger !== undefined ? parseStrictInt(o.startLedger) : undefined,
            indexedNames: o.indexFile ? loadIndexFile(o.indexFile) : undefined,
          },
          (m) => console.log(m),
        );
        console.log(
          `done: ${report.total} names, ${report.atRisk} below threshold, ${report.operationsSucceeded} extended in ${report.transactionsSucceeded} tx(s) (batch size ${report.effectiveBatchSize})${report.dryRun ? ' (dry run)' : ''}`,
        );
      } catch (e) {
        const stage = e instanceof KeeperError ? e.stage : 'unexpected';
        console.error(`keeper failed [${stage}]: ${(e as Error).message}`);
        if (e instanceof KeeperError && e.report) {
          console.error(
            `summary: ${e.report.operationsSucceeded}/${e.report.atRisk} at-risk name(s) extended, ${e.report.failed.length} failed, ${e.report.transactionsSubmitted} tx(s) submitted`,
          );
        }
        process.exit(1);
      }
    });

  program
    .command('cost-estimate')
    .description('Estimate cost of extending names using the implemented keeper execution path')
    .option(
      '--network <network>',
      'Stellar network (testnet or mainnet)',
      'testnet',
    )
    .option(
      '--names-count <count>',
      'Number of names to estimate for',
      '1000',
    )
    .option(
      '--batch-size <n>',
      `Names per bulk_renew transaction (1..${MAX_BULK_RENEW_BATCH_SIZE})`,
      String(DEFAULT_BATCH_SIZE),
    )
    .option(
      '--threshold <ledgers>',
      'TTL renewal threshold in ledgers',
      String(DEFAULT_THRESHOLD),
    )
    .option(
      '--extend-to <ledgers>',
      'TTL extension target in ledgers',
      String(DEFAULT_EXTEND_TO),
    )
    .action((options) => {
      try {
        const est = estimateKeeperCost({
          namesCount: parseStrictInt(options.namesCount),
          batchSize: parseStrictInt(options.batchSize),
          threshold: parseStrictInt(options.threshold),
          extendTo: parseStrictInt(options.extendTo),
        });

        console.log(`\nCost Estimate for Wraith Names TTL Extensions`);
        console.log(`  Network: ${options.network}`);
        console.log(`  Names: ${est.namesCount}`);
        console.log(`  Batch size: ${est.batchSize} (contract BULK_LIMIT=${MAX_BULK_RENEW_BATCH_SIZE})`);
        console.log(
          `  Transactions per cycle: ${est.transactionsPerCycle} (${est.bulkTransactionsPerCycle} bulk_renew, ${est.singleTransactionsPerCycle} extend_name_ttl; 1 contract call per tx)`,
        );
        console.log(`  Name renewals per cycle: ${est.operationsPerCycle}`);
        console.log(`  Cost per name per cycle: ~${est.costPerNamePerCycleXlm.toFixed(7)} XLM`);
        console.log(`  Total per cycle: ~${est.totalXlmPerCycle.toFixed(5)} XLM`);
        console.log(
          `  Estimated annual cost (~${est.cyclesPerYear.toFixed(2)} cycles/yr): ~${est.annualTotalXlm.toFixed(4)} XLM (~${est.annualCostPerNameXlm.toFixed(6)} XLM/name/yr)\n`,
        );
      } catch (e) {
        const stage = e instanceof KeeperError ? e.stage : 'unexpected';
        console.error(`keeper failed [${stage}]: ${(e as Error).message}`);
        if (e instanceof KeeperError && e.report) {
          console.error(
            `summary: ${e.report.operationsSucceeded}/${e.report.atRisk} at-risk name(s) extended, ${e.report.failed.length} failed, ${e.report.transactionsSubmitted} tx(s) submitted`,
          );
        }
        process.exit(1);
      }
    });

  await program.parseAsync(process.argv);
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
