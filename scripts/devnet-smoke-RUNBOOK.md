# Devnet Smoke Test Runbook

## Purpose

Scheduled read‑only smoke test that verifies each Solana devnet program:

1. **Account existence** – program ID must be recorded on‑chain.
2. **Ownership** – must be the upgradeable BPF loader; a replaced program fails.
3. **Executable flag** – non‑executable programs fail.
4. **Bytecode integrity** – deployed ELF hash (sha256 of the base‑64 program data, trailing zeros stripped) must match the manifest `artifactHash`.
5. **Safe‑read‑only query** – `getSignaturesForAddress` is executed against each program ID; failures produce bounded diagnostics and surface the runbook.

## Failure diagnostics (output when the smoke script exits 1)

| Failure | Reason | Bounded diagnostic |
|---|---|---|
| `MISSING program ID <id>` | Account does not exist at the manifest‑recorded address. | RPC returned `null` for `getAccountInfo`. |
| `PROGRAM REPLACED, owner is <owner>` | Owner is not the upgradeable BPF loader. | Indicates a new program has been deployed; investigate the new owner. |
| `PROGRAM NOT EXECUTABLE` | `executable` flag is `false`. | The program cannot be loaded; a non‑upgradeable or disabled program. |
| `MISSING or empty programData` | The program account has no `programData` field in its JSON‑parsed info. | The program may have been initialised without a data account. |
| `DEPLOYED BYTECODE DOES NOT MATCH MANIFEST ARTIFACT HASH expected=<hex> got=<hex>` | Computed `sha256` of the program ELF does not equal the manifest artifact hash. | Run `npx solana program show <programId>` to inspect deployed version; compare hashes and bump manifest if a new version is intended. |
| `SAFE‑READONLY QUERY (getSignaturesForAddress) failed: <msg>` | The read‑only RPC call returned an error. | RPC may be temporarily unavailable; re‑run the smoke job. If persistent, verify RPC endpoint connectivity and network access. |

## Runbook steps (manual)

1. **Re‑run the test** – go to the GitHub Actions workflow `.github/workflows/solana-devnet-smoke.yml` and trigger “Run devnet smoke test (read‑only)” manually, or wait for the weekly Monday 04:00 UTC schedule.
2. **Inspect the failing step** – the job log will contain one of the diagnostics above. The console output also prints the exact error message.
3. **If bytecode mismatch** – confirm the deployed program version:
   ```bash
   solana program show <programId>
   ```
   If a newer version was intentionally deployed, update `deployments/solana/solana-devnet.json` with the new `id`, `artifactHash`, and deployment metadata.
4. **If ownership / executable issue** – similarly update the manifest or roll back the program deployment.
5. **If RPC unavailable** – check connectivity to `https://api.devnet.solana.com`. If the endpoint is down, the test exits 1 with a bounded diagnostic (e.g., `RPC getAccountInfo HTTP 503: ...` or `RPC getAccountInfo error: ...`); re‑run once the RPC is healthy.

## Related

- Issue: [#311](https://github.com/wraith-protocol/contracts/issues/311)
- CI workflow: `.github/workflows/solana-devnet-smoke.yml`
- Manifest file: `deployments/solana/solana-devnet.json`
