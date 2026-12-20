import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  DEFAULT_ATTEMPTS,
  DEFAULT_TIMEOUT_MS,
  exitCodeFor,
  smokeCkbRecord,
  type Finding,
} from './ckb-smoke.js';
import type { Deployment } from './manifest.js';
import { REPO_ROOT } from './paths.js';

const USAGE = `Usage: npm run smoke:ckb -- [--record <file>] [--rpc <url>] [--timeout-ms <n>] [--attempts <n>]

Read-only check that every script cell in a CKB deployment record is still live
on the chain and still hashes to the recorded artifact hash. It never signs or
spends anything.

  --record      deployment record (default: deployments/ckb/ckb-testnet.json)
  --rpc         RPC endpoint (default: the record's rpcUrl)
  --timeout-ms  per-request timeout in milliseconds (default: ${DEFAULT_TIMEOUT_MS})
  --attempts    tries per request before giving up on the network (default: ${DEFAULT_ATTEMPTS})

Exit status:
  0  every cell is live and matches its record
  1  the record disagrees with the chain (wrong network, missing, spent, stale, different hash)
  2  no usable reply because of the network or the server (not a problem with the record)
  3  the RPC answered with something unusable
  4  bad arguments or an unreadable record`;

const EXIT_BAD_INPUT = 4;

function positiveInteger(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive whole number`);
  return n;
}

/** The record's path as shown in messages: relative to the repository, with forward slashes. */
function displayPath(file: string): string {
  const relative = path.relative(REPO_ROOT, path.resolve(REPO_ROOT, file));
  return (relative.startsWith('..') ? file : relative).split(path.sep).join('/');
}

function writeSummary(rpcUrl: string, recordFile: string, passed: string[], findings: Finding[]) {
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (!summary) return;
  const lines = [
    `## CKB testnet smoke: ${findings.length === 0 ? 'PASS' : 'FAILED'}`,
    '',
    `Read-only check of \`${recordFile}\` against \`${rpcUrl}\`. It never signs or spends.`,
    '',
  ];
  if (passed.length)
    lines.push(`Matched the chain: ${passed.map((n) => `\`${n}\``).join(', ')}`, '');
  if (findings.length) {
    lines.push('| Problem | Record reference | Detail |', '|---|---|---|');
    for (const f of findings)
      lines.push(`| ${f.kind} | \`${f.reference}\` | ${f.message.replace(/\|/g, '\\|')} |`);
    lines.push('');
  }
  fs.appendFileSync(summary, `${lines.join('\n')}\n`);
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      record: { type: 'string' },
      rpc: { type: 'string' },
      'timeout-ms': { type: 'string' },
      attempts: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }

  let record: Deployment;
  const recordFile = displayPath(values.record ?? 'deployments/ckb/ckb-testnet.json');
  try {
    record = JSON.parse(fs.readFileSync(path.resolve(REPO_ROOT, recordFile), 'utf8')) as Deployment;
  } catch (err) {
    console.error(`cannot read the record ${recordFile}: ${(err as Error).message}`);
    return EXIT_BAD_INPUT;
  }
  const rpcUrl = values.rpc ?? record.rpcUrl;
  if (!rpcUrl) {
    console.error(`${recordFile} has no rpcUrl and --rpc was not given`);
    return EXIT_BAD_INPUT;
  }
  const timeoutMs = positiveInteger('timeout-ms', values['timeout-ms'], DEFAULT_TIMEOUT_MS);
  const attempts = positiveInteger('attempts', values.attempts, DEFAULT_ATTEMPTS);

  console.log(
    `CKB testnet smoke (read-only): ${recordFile} against ${rpcUrl}, timeout ${timeoutMs} ms, up to ${attempts} attempts per request`,
  );
  let result;
  try {
    result = await smokeCkbRecord(record, { rpcUrl, recordFile, timeoutMs, attempts });
  } catch (err) {
    console.error(`cannot smoke-test ${recordFile}: ${(err as Error).message}`);
    return EXIT_BAD_INPUT;
  }

  for (const name of result.passed)
    console.log(`✓ ${name}: live, data and script id match the record`);
  for (const f of result.findings) {
    console.error(`✗ [${f.kind}] ${f.reference}\n    ${f.message}`);
    if (process.env.GITHUB_ACTIONS) {
      console.log(`::error title=CKB testnet smoke: ${f.kind}::${f.reference} ${f.message}`);
    }
  }
  writeSummary(rpcUrl, recordFile, result.passed, result.findings);

  const code = exitCodeFor(result.findings);
  if (code === 0) console.log('✓ every CKB script cell is live and matches its record');
  return code;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error((err as Error).stack ?? String(err));
    process.exitCode = EXIT_BAD_INPUT;
  },
);
