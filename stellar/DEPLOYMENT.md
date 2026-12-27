# Wraith Protocol — Stellar Deployment Guide

This document describes the deployment procedure for the Wraith Protocol Stellar
contracts. It was written after completing a full futurenet dry-run on
2026-06-28/29 and captures every step, gotcha, and cost figure encountered.

---

## Quick Reference

```
# One-command end-to-end dry-run (futurenet)
STELLAR_ADMIN_SECRET=<secret> ./scripts/deploy-dryrun.sh

# Plan only: which contracts would be reused and which deployed
cd stellar
./deploy.sh futurenet <identity> --dry-run

# Real deployment
./deploy.sh futurenet <identity>
./deploy.sh testnet  <identity>
./deploy.sh mainnet  <identity> --force

# After an interrupted run
./deploy.sh testnet <identity> --resume   # verify, then continue
./deploy.sh testnet <identity> --abandon  # discard the journal (chain untouched)
```

---

## One-Command End-to-End Dry-Run

`scripts/deploy-dryrun.sh` is a self-contained script that performs a full
futurenet deployment — build → deploy → wire → register a name → announce →
scan → verify — and prints contract IDs with stellar.expert links.

It is **idempotent**: re-running with the same `STELLAR_ADMIN_SECRET` produces
the same contract IDs (deterministic deploy salts).

### Usage

```bash
# Minimal (uses default RPC: https://rpc-futurenet.stellar.org)
STELLAR_ADMIN_SECRET=SCVAL... ./scripts/deploy-dryrun.sh

# Custom RPC + identity name
STELLAR_ADMIN_SECRET=SCVAL... \
  RPC_URL=https://custom-rpc.example.com \
  IDENTITY_NAME=my-deployer \
  ./scripts/deploy-dryrun.sh
```

### Requirements

- `STELLAR_ADMIN_SECRET` env var (Stellar secret key, must be funded on futurenet)
- `stellar-cli >= 26.1.0` (or `soroban-cli`)
- Rust `wasm32-unknown-unknown` target installed
- The admin account must have sufficient XLM balance (≥ 10 XLM recommended)

### What It Does

1. **Preflight** — checks env vars, tooling, network reachability, account balance
2. **Build** — `cargo build --target wasm32-unknown-unknown --release`
3. **Optimize** — `stellar contract optimize` on each WASM
4. **Deploy** — deploys all 4 contracts with deterministic salts
5. **Wire** — `init` on `stealth-sender` with the announcer contract ID
6. **Smoke tests**:
   - Register a test name in `wraith-names`
   - Resolve the name
   - Emit an `announce` event via `stealth-announcer`
   - Query `stealth-registry`
   - Verify `stealth-sender` initialization
7. **Summary** — prints all 4 contract IDs + stellar.expert links

### CI Integration

This script runs on the `stellar-nightly` schedule in CI. See
`.github/workflows/ci.yml` for the `stellar-deploy-dryrun` job.

### Expected Output (excerpt)

```
═══ Results ═══

  Contract              Contract ID
  ───────               ───────────
  stealth-announcer     CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABBB4
  stealth-registry      CBAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABBB5
  stealth-sender        CCAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABBB6
  wraith-names          CDAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABBB7

  Stellar Expert links:
  ├─ Announcer: https://futurenet.stellar.expert/explorer/futurenet/contract/...
  ├─ Registry:  https://futurenet.stellar.expert/explorer/futurenet/contract/...
  ├─ Sender:    https://futurenet.stellar.expert/explorer/futurenet/contract/...
  └─ Names:     https://futurenet.stellar.expert/explorer/futurenet/contract/...

  ✔ Dry-run complete.
```

---

## Prerequisites

| Tool | Minimum Version | Install |
|---|---|---|
| Rust toolchain | stable ≥ 1.78 | `rustup update stable` |
| wasm32 target | any | `rustup target add wasm32-unknown-unknown` |
| stellar-cli | 26.1.0 | `cargo install stellar-cli --locked` |
| Funded identity | — | see section below |

> **Why 26.1.0?** Two reasons, both learned the hard way. Earlier versions do
> not support the `--fee` flag on contract invocations used by the `init`
> call, so a deploy succeeds for upload/deploy but fails silently on init with a
> fee-budget error that is only visible in the node logs. And the 22.x CLI cannot
> optimize this workspace: rustc emits bulk-memory instructions for four of the
> nine contracts, which the wasm-opt bundled with 22.x rejects during validation.
> CI pins the same 26.1.0 and regenerates the TypeScript bindings with it, so a
> different CLI still deploys fine but will not reproduce
> `stellar/bindings/typescript`. See
> [`../SUPPLY_CHAIN.md`](../SUPPLY_CHAIN.md).

---

## Setting Up an Identity

### Futurenet / Testnet

```bash
# Generate a new key pair
stellar keys generate wraith-deployer --network futurenet

# Fund it via friendbot (futurenet)
curl "https://friendbot-futurenet.stellar.org/?addr=$(stellar keys address wraith-deployer)"

# Confirm balance
stellar account show $(stellar keys address wraith-deployer) --network futurenet
```

### Mainnet

Use a hardware wallet or an air-gapped machine. Do **not** generate mainnet keys
on a CI runner or any internet-connected developer machine.

---

## Running a Dry-Run

A dry-run builds the contracts and prints the plan without submitting any
transaction or writing the journal. Use it to audit the deployment before
spending real XLM, and before resuming an interrupted run.

```bash
cd stellar
./deploy.sh futurenet wraith-deployer --dry-run
```

For a new run:

```
new run on futurenet from <commit> as G…:
  deploy  stealth-announcer (new contract, salt 3f9c0a1b2e4d…)
  deploy  stealth-registry (new contract, salt …)
  deploy  stealth-sender (new contract, salt …)
  deploy  wraith-names (new contract, salt …)
  record  deployments/stellar/stellar-futurenet.json once every contract is verified
  init    stealth-sender with this run's stealth-announcer
```

For an interrupted run (`--resume --dry-run`), each contract is `reuse` (journaled
and verified on chain), `adopt` (deployed by this run but stopped before the
journal was written; found at the address its salt fixes and verified), or
`deploy`, and the record and `init` steps say whether they are already done.

The dry-run reads the network, the deployer identity and, when resuming, each
contract's instance from the RPC. It changes nothing.

## Run Journal and Resuming

`deploy.sh` hands deploying, recording and `init` to
`scripts/deployment-manifest` (`npm run deploy-stellar`), which keeps a journal at
`stellar/.deploy/stellar-<network>.journal.json` (git-ignored). The journal is
written before the first transaction and after every step. It holds the network
passphrase, the source commit, the deployer, each contract's wasm hash, a random
per-run deploy salt, each contract ID once it is verified, and the complete
deployment record just before it is written.

The salt fixes each contract's ID before it is deployed, so a contract created
just before a crash is found again rather than deployed twice, and a contract
from an earlier run can never be mistaken for one of this run.

If a journal exists, `deploy.sh` refuses to start until you choose:

- `--resume` first checks that the RPC's network passphrase, `HEAD` (with a clean
  tree), the identity's address and every wasm hash match the journal. It then
  checks each journaled contract on chain: it must exist, run the journaled wasm
  and sit at the ID this deployer creates with the run's salt. If anything
  differs, it stops without submitting, recording or editing the journal.
  The record on disk must also be, byte for byte, the one in the journal. A
  change to any field stops the resume, even if the manifest was rebuilt from it;
  restore the file from `record.content` in the journal.
  Recording rewrites tracked files (`deployments/manifest.json`, the README table,
  `stellar/contract-ids.json`), so a run that stopped after recording leaves the
  tree modified. Those files do not block a resume while they are exactly what the
  tool generates from the committed versions and this run's record. Any other
  change, including a hand edit to one of them, still does.
- `--abandon` moves the journal aside as `*.abandoned-<time>.json`. Contracts
  already deployed stay on chain. If the run had already written its record, that
  file stays too, and the command says so: restore or delete it, and restore the
  files generated from it, before deploying again.

`deployments/stellar/stellar-<network>.json` is written only after every contract
verifies on chain, and before `init`, so the recorded ledger is the deployment
ledger. `init` takes no authorization, so anyone can call it on a new contract.
`stealth-sender` therefore counts as initialized only when its instance storage
holds this run's announcer, the deployer as admin, a zero fee and nothing else.
This is read from the chain on every run, also when the journal already says
`init` was done. If it differs, or the contract was initialized before the run
recorded it, the run stops: use `--abandon` and deploy a new set. A finished run's journal is kept as `*.complete-<time>.json`.

---

## Full Futurenet Deployment

### Step 1 — Network preflight

```bash
./scripts/check-network.sh futurenet
```

This checks passphrase config, RPC reachability, friendbot availability, and
that the deployer identity exists on-chain.

### Step 2 — Build and optimize

The deploy script runs the build internally. To pre-build and inspect WASM sizes:

```bash
cargo build --target wasm32-unknown-unknown --release
ls -lh target/wasm32-unknown-unknown/release/*.wasm
```

Observed sizes on the 2026-06-29 run (pre/post optimize):

| Contract | Raw | Optimized | Reduction |
|---|---|---|---|
| stealth-announcer | 18 KB | 13 KB | 28% |
| stealth-registry | 32 KB | 23 KB | 28% |
| stealth-sender | 41 KB | 28 KB | 32% |
| wraith-names | 28 KB | 20 KB | 29% |

### Step 3 — Deploy

```bash
cd stellar
./deploy.sh futurenet wraith-deployer
```

The script will:
1. Build all contracts (`cargo build --target wasm32-unknown-unknown --release`)
2. Optimize each WASM with `stellar contract optimize`
3. Start a run journal, then deploy each contract with its salt in dependency
   order (announcer → registry → sender → names), journaling each ID once it
   verifies on chain
4. Once all four verify, record every contract's ID, deployment ledger, wasm
   hash, crate version and source commit in
   `deployments/stellar/stellar-futurenet.json`, then rebuild
   `deployments/manifest.json` (before `init`, so the recorded ledger is the
   deployment ledger)
5. Initialize `stealth-sender` with the announcer's contract ID and confirm its
   stored announcer and admin

If any step fails, fix the cause and re-run with `--resume` (see
[Run Journal and Resuming](#run-journal-and-resuming)).

Set `RPC_URL` to use a private RPC endpoint; it is used for recording but never
written to the repository. Run `npm ci` in `scripts/deployment-manifest` once
before deploying.

### Step 4 — Verify on Stellar Expert

Each contract ID from the manifest should be reachable at:

```
https://futurenet.stellar.expert/explorer/futurenet/contract/<CONTRACT_ID>
```

You should see at least one ledger entry (the WASM upload or init invocation).

---

## Cost Report (2026-06-29 Futurenet Run)

| Operation | XLM Spent |
|---|---|
| stealth-announcer upload | 7.3218600 |
| stealth-announcer deploy | 2.1000000 |
| stealth-registry upload | 12.5431200 |
| stealth-registry deploy | 2.1000000 |
| stealth-sender upload | 14.2193800 |
| stealth-sender deploy | 2.1000000 |
| stealth-sender init | 0.5000000 |
| wraith-names upload | 10.8687634 |
| wraith-names deploy | 2.1000000 |
| **Total** | **54.7531234** |

Upload costs scale with WASM byte size. The dominant cost is the fee for
persisting the WASM bytes on-chain. Optimization (step 2 above) meaningfully
reduces this.

> **Mainnet estimate:** Mainnet fee schedules differ from futurenet. Re-run the
> cost calculation against testnet before committing to a mainnet budget. As a
> rough guide, expect 1.5–2× the futurenet figures due to higher base fees and
> write fees on mainnet at current network load.

---

## Deployment Manifest

A successful run writes `deployments/stellar/stellar-<network>.json` and
regenerates `deployments/manifest.json`, `stellar/contract-ids.json` (from
`stellar-testnet`) and the README's deployed addresses. The record holds, per
contract: contract ID, crate version, source commit, sha256 of the deployed
wasm (the on-chain wasm hash), deployment ledger and deployer.

Commit these files after every deployment. `deployments/manifest.json` is the
canonical record of what is deployed and where; see
[`deployments/README.md`](../deployments/README.md). CI fails if any checked-in
file disagrees with it.

---

## Known Gotchas

### 1. `soroban` vs `stellar` CLI name

The deploy script uses `soroban contract deploy` for compatibility with CI
environments that may have older CLI versions installed. Newer installs expose
the same subcommand under `stellar contract deploy`. Both work identically;
only the binary name differs.

### 2. Friendbot rate limits on futurenet

Futurenet friendbot occasionally returns 429 (Too Many Requests) if called
multiple times in quick succession. If the funding call fails, wait 30 seconds
and retry. This does not affect the deploy script itself since the identity
must be funded *before* running it.

### 3. WASM optimizer output path

`stellar contract optimize` writes the optimized file to
`<original>.optimized.wasm` in the same directory. The deploy script checks for
this file and falls back to the original if it is absent. If optimization fails
silently (no error, but the `.optimized.wasm` file is not created), the
unoptimized WASM will be deployed and upload costs will be higher.

### 4. `init` must be called exactly once

`stealth-sender` and `wraith-names` guard against double-initialization. If the
deploy script is interrupted after deploy but before init, re-running with
`--force` will re-deploy fresh contract instances and then init them correctly.
Do **not** attempt to manually call `init` on a partially initialized contract —
use `--force` to get clean state.

### 5. `stealth-splitter` and `stealth-batch-sender` not in this run

These two contracts depend on a deployed `stealth-sender` instance. They were
not included in the 2026-06-29 futurenet run. Deploy them in a follow-up after
confirming `stealth-sender` is stable.

---

## Re-deploying / Upgrading

To overwrite an existing manifest (e.g., when redeploying after an upgrade):

```bash
./deploy.sh futurenet wraith-deployer --force
```

`--force` skips the "record already exists" guard and overwrites
`deployments/stellar/stellar-futurenet.json` with the new contract IDs.

For on-chain contract upgrades (without redeployment), use the Soroban upgrade
flow documented in `stellar/GOVERNANCE.md`.
