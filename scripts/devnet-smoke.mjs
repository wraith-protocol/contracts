import fs from 'node:fs';
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';

const RPC = 'https://api.devnet.solana.com';
const UPGRADEABLE_LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';

function readManifest() {
  const path = new URL('file://' + process.cwd() + '/deployments/solana/solana-devnet.json');
  const raw = fs.readFileSync(path, 'utf8');
  return JSON.parse(raw);
}

async function rpc(method, params) {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await res.json();
  if (j.error) throw new Error(JSON.stringify(j.error));
  return j.result;
}

function computeProgramHash(programDataBase64) {
  const raw = Buffer.from(programDataBase64, 'base64');
  let end = raw.length;
  while (end > 0 && raw[end - 1] === 0) end--;
  return crypto.createHash('sha256').update(raw.subarray(0, end)).digest('hex');
}

async function main() {
  const manifest = readManifest();
  for (const c of manifest.contracts) {
    console.log(`\n--- Checking ${c.name} (${c.id}) ---`);

    // 1. Account existence
    try {
      const acc = await rpc('getAccountInfo', [c.id, { encoding: 'jsonParsed' }]);
    } catch (e) {
      console.error(`${c.name}: ERROR fetching account info: ${e.message}`);
      process.exit(1);
    }
    if (!acc.value) {
      console.error(`${c.name}: MISSING program ID ${c.id}`);
      process.exit(1);
    }

    // 2. Ownership: must be the upgradeable BPF loader
    if (acc.value.owner !== UPGRADEABLE_LOADER) {
      console.error(`${c.name}: PROGRAM REPLACED, owner is ${acc.value.owner}`);
      process.exit(1);
    }

    // 3. Executable status
    if (acc.value.executable !== true) {
      console.error(`${c.name}: PROGRAM NOT EXECUTABLE`);
      process.exit(1);
    }

    // 4. ProgramData account existence and ownership
    const pdInfo = acc.value.data?.parsed?.info;
    if (!pdInfo || !pdInfo.programData) {
      console.error(`${c.name}: MISSING or empty programData`);
      process.exit(1);
    }
    const pdAcc = await rpc('getAccountInfo', [pdInfo.programData, { encoding: 'jsonParsed' }]);
    if (!pdAcc.value) {
      console.error(`${c.name}: MISSING programData account`);
      process.exit(1);
    }
    if (pdAcc.value.owner !== UPGRADEABLE_LOADER) {
      console.error(`${c.name}: programData not owned by upgradeable loader`);
      process.exit(1);
    }

    // 5. Version/IDL bytecode integrity: sha256 of program data (trailing zeros stripped)
    const hash = computeProgramHash(pdInfo.programData);
    const expected = c.artifactHash.value.replace('0x', '').toLowerCase();
    if (hash.toLowerCase() !== expected) {
      console.error(`${c.name}: DEPLOYED BYTECODE DOES NOT MATCH MANIFEST ARTIFACT HASH`);
      console.error(`   expected=${expected} got=${hash}`);
      process.exit(1);
    }

    // 6. Safe query path: bounded read-only signatures lookup
    try {
      await rpc('getSignaturesForAddress', [c.id, { limit: 1 }]);
    } catch (e) {
      console.warn(`${c.name}: safe query path (signatures) unavailable: ${e.message}`);
    }

    console.log(`${c.name}: devnet smoke checks passed`);
  }
  console.log('\nAll devnet smoke checks passed.');
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
