import fs from 'node:fs';
import crypto from 'node:crypto';

export const RPC_URL = 'https://api.devnet.solana.com';
export const UPGRADEABLE_LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';

export function readManifest(manifestPath) {
  const raw = fs.readFileSync(manifestPath, 'utf8');
  return JSON.parse(raw);
}

export function computeProgramHash(programDataBase64) {
  const raw = Buffer.from(programDataBase64, 'base64');
  let end = raw.length;
  while (end > 0 && raw[end - 1] === 0) end--;
  return crypto.createHash('sha256').update(raw.subarray(0, end)).digest('hex');
}

export async function checkProgram(contract, rpc) {
  // Step 1: program account info.
  const acc = await rpc('getAccountInfo', [contract.id, { encoding: 'jsonParsed' }]);
  if (!acc || !acc.value) {
    throw new Error(`${contract.name}: MISSING program ID ${contract.id}`);
  }
  if (acc.value.owner !== UPGRADEABLE_LOADER) {
    throw new Error(`${contract.name} (${contract.id}): PROGRAM REPLACED, owner is ${acc.value.owner}`);
  }
  if (acc.value.executable !== true) {
    throw new Error(`${contract.name} (${contract.id}): PROGRAM NOT EXECUTABLE`);
  }
  const pdInfo = acc.value.data?.parsed?.info;
  if (!pdInfo || !pdInfo.programData) {
    throw new Error(`${contract.name} (${contract.id}): MISSING or empty programData`);
  }
  // Step 2: fetch the ProgramData *address* and its data bytes (ELF base64).
  const pdAcc = await rpc('getAccountInfo', [pdInfo.programData, { encoding: 'jsonParsed' }]);
  if (!pdAcc || !pdAcc.value) {
    throw new Error(`${contract.name} (${contract.id}): MISSING programData account`);
  }
  if (pdAcc.value.owner !== UPGRADEABLE_LOADER) {
    throw new Error(`${contract.name} (${contract.id}): programData not owned by upgradeable loader`);
  }
  const elfBase64 = pdAcc.value.data?.parsed?.info?.data?.[0];
  if (!elfBase64) {
    throw new Error(`${contract.name} (${contract.id}): MISSING program data bytes (ELF)`);
  }
  const hash = computeProgramHash(elfBase64);
  const expected = String(contract.artifactHash.value).replace('0x', '').toLowerCase();
  if (hash.toLowerCase() !== expected) {
    throw new Error(
      `${contract.name} (${contract.id}): DEPLOYED BYTECODE DOES NOT MATCH MANIFEST ARTIFACT HASH\n` +
      `  expected=${expected} got=${hash}`
    );
  }
  // Hard gate: read-only safe-query must succeed; fail with bounded diagnostics.
  try {
    await rpc('getSignaturesForAddress', [contract.id, { limit: 1 }]);
  } catch (error) {
    throw new Error(
      `${contract.name} (${contract.id}): SAFE-READONLY QUERY (getSignaturesForAddress) failed: ${error.message}`
    );
  }
  return contract.name;
}

export async function runSmoke(manifest, rpc) {
  for (const c of manifest.contracts) {
    await checkProgram(c, rpc);
  }
}

export async function main(manifestPath, rpcUrl = RPC_URL) {
  const manifest = readManifest(manifestPath);
  const rpc = async (method, params) => {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`RPC ${method} HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    const j = await res.json();
    if (j.error) {
      const msg = JSON.stringify(j.error).slice(0, 200);
      throw new Error(`RPC ${method} error: ${msg}`);
    }
    if (method === 'getSignaturesForAddress') {
      if (!Array.isArray(j.result)) {
        throw new Error(`RPC ${method} malformed: result must be array`);
      }
      // Empty array is valid — no signatures found.
    }
    return j.result;
  };
  await runSmoke(manifest, rpc);
}

// Entry point: only execute when run directly on the module file.
if (process.argv[1] && process.argv[1].endsWith('devnet-smoke.mjs')) {
  main('./deployments/solana/solana-devnet.json').catch((error) => {
    console.error(`\nSmoke check FAILED: ${error.message}`);
    process.exit(1);
  });
}
