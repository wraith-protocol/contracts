# Keeper Cost Model

## Overview

This document derives Wraith Names TTL Keeper costs directly from the implemented execution path in `keeper-core.ts`, `keeper-rpc.ts`, and `stellar/wraith-names/src/lib.rs`, and matches `tsx stellar/scripts/keeper/keeper.ts cost-estimate`.

## Implemented Execution Path

The `wraith-names` contract exposes two permissionless TTL renewal entrypoints:

- `bulk_renew(names, extend_to_ledger)` — extends up to `BULK_LIMIT = 20` names in a single atomic Soroban transaction (`stellar/wraith-names/src/lib.rs`). If any name in the batch is missing or is a retired subdomain, the entire transaction reverts and zero names in that batch are extended.
- `extend_name_ttl(name, extend_to_ledger)` — extends a single name (plus its reverse entry, live parent if subdomain, and contract instance TTL).

By default (`--batch-size 20`), `runKeeper` groups at-risk names into bounded chunks of up to 20:
- Chunks of `2..20` names submit one `bulk_renew` transaction.
- A trailing single-name remainder chunk (or any run with `--batch-size 1`) submits `extend_name_ttl`.
- Any batch size above `20` is rejected at configuration time because the contract enforces `BULK_LIMIT = 20` (`NamesError::BulkLimitExceeded`).

For `N` at-risk names due in the same cycle and batch size `B` (`1 <= B <= 20`):

```
transactions_per_cycle  = ceil(N / B)   # 1 Soroban contract-call op per tx
name_renewals_per_cycle = N
```

Example with `N = 21` and `B = 20`: `2` transactions (`1` `bulk_renew` of 20 names + `1` `extend_name_ttl` of 1 name) renewing `21` names.

> **Packing assumption:** The scenario tables below assume all `N` names come due in full batches within a cycle. Staggered expiries across frequent cron runs produce partially filled batches and proportionally more base-fee transactions, bounded between the `--batch-size 20` and `--batch-size 1` rows.

## Per-Operation Fee Assumptions

All totals below are computed by `estimateKeeperCost()` in `keeper-core.ts` using these explicit fee inputs:

| Component | Estimate | Unit | Notes |
|-----------|----------|------|-------|
| Base transaction fee | 100 stroops (`0.00001 XLM`) | Per submitted transaction | Stellar minimum inclusion fee |
| Soroban resource fee | 200 stroops (`0.00002 XLM`) | Per name extended | Illustrative estimate for storage I/O and hashing; live fees vary with network load and whether a name is a subdomain |

> **Note:** Actual Soroban resource fees are determined at simulation time (`prepareTransaction`) and may differ from the 200 stroops/name planning baseline.

## Batch Efficiency (Bounded by `BULK_LIMIT = 20`)

| Batch Size (`B`) | Contract Call | Tx Fee / Batch | Resource Fee / Batch | Total / Batch | Cost Per Name / Cycle |
|------------------|---------------|----------------|----------------------|---------------|-----------------------|
| 1 name | `extend_name_ttl` | `0.0000100 XLM` | `0.0000200 XLM` | `0.0000300 XLM` | **`0.0000300 XLM`** |
| 10 names | `bulk_renew` | `0.0000100 XLM` | `0.0002000 XLM` | `0.0002100 XLM` | **`0.0000210 XLM`** |
| 20 names (default max) | `bulk_renew` | `0.0000100 XLM` | `0.0004000 XLM` | `0.0004100 XLM` | **`0.0000205 XLM`** |

Batching 20 names per `bulk_renew` transaction reduces per-cycle cost by **31.7%** compared to single-name `extend_name_ttl` (`0.0000205` vs `0.0000300 XLM/name`).

## Renewal Frequency (Default Keeper Parameters)

Using the defaults in `keeper.ts` and `keeper-core.ts` (assuming ~5 seconds per Stellar ledger, `6,307,200` ledgers/year):

- `threshold`: `17,280` ledgers (~1.0 day)
- `extend-to`: `518,400` ledgers (~30.0 days)
- Renewal interval: `518,400 - 17,280 = 501,120` ledgers (~29.0 days)
- Cycles per year: `6,307,200 / 501,120 = 12.5862` cycles/year (~12.59)

## Cost Scenarios Derived From `estimateKeeperCost()`

### 1,000 Names by Batch Size

| Batch Size | Tx / Cycle | Names / Cycle | Total / Cycle | Annual Total (~12.59 cycles/yr) | Annual / Name |
|------------|------------|-------------|---------------|---------------------------------|---------------|
| 20 (default) | 50 (`50 bulk_renew`) | 1,000 | `0.02050 XLM` | **`0.2580 XLM`** | `0.000258 XLM` |
| 10 | 100 (`100 bulk_renew`) | 1,000 | `0.02100 XLM` | **`0.2643 XLM`** | `0.000264 XLM` |
| 1 (single) | 1,000 (`1,000 extend_name_ttl`) | 1,000 | `0.03000 XLM` | **`0.3776 XLM`** | `0.000378 XLM` |

Calculation for 1,000 names at default `batchSize = 20`:

```
Transactions per cycle: ceil(1,000 / 20) = 50 transactions
Tx fees per cycle:      50 * 0.00001 XLM = 0.00050 XLM
Resource fees/cycle:    1,000 * 0.00002 XLM = 0.02000 XLM
Total per cycle:        0.02050 XLM (0.0000205 XLM per name)
Annual total:           0.02050 XLM * (6,307,200 / 501,120) = 0.2580 XLM
Annual per name:        0.2580 XLM / 1,000 = 0.000258 XLM
```

### Scaling Summary (Default `--batch-size 20`, `--threshold 17280`, `--extend-to 518400`)

| Names | Tx / Cycle | Per Cycle | Per Year | Per Month (1/12 yr) | Per Day (1/365 yr) |
|-------|------------|-----------|----------|---------------------|--------------------|
| 1,000 | 50 | `0.02050 XLM` | `0.2580 XLM` | `0.0215 XLM` | `0.00071 XLM` |
| 10,000 | 500 | `0.20500 XLM` | `2.5802 XLM` | `0.2150 XLM` | `0.00707 XLM` |
| 100,000 | 5,000 | `2.05000 XLM` | `25.8017 XLM` | `2.1501 XLM` | `0.07069 XLM` |
| 1,000,000 | 50,000 | `20.50000 XLM` | `258.0172 XLM` | `21.5014 XLM` | `0.70690 XLM` |

Run the CLI directly to recompute for custom parameters:

```bash
tsx stellar/scripts/keeper/keeper.ts cost-estimate \
  --names-count 1000 \
  --batch-size 20 \
  --threshold 17280 \
  --extend-to 518400
```

## Operational Notes & Contract Caveats

- **Atomic batch reverts:** `bulk_renew` checks every name in the batch before extending. If one name fails (missing entry or retired subdomain), the transaction reverts with zero extensions applied. The keeper records every name in the failed batch as failed and exits nonzero so a failed renewal is never reported as successful. Preflight failures (missing secret key, account lookup, simulation error, or `sendTransaction` rejection) do not increment `transactionsSubmitted`. To isolate a problematic name, re-run with `--batch-size 1`.
- **Instance storage TTL:** `extend_name_ttl` extends contract instance storage TTL in addition to persistent name entries (`lib.rs:991-993`), while `bulk_renew` extends only persistent `Name`, `Reverse`, and parent entries. If a deployment runs exclusively `bulk_renew` with no trailing singletons, contract instance TTL is not extended by the keeper; schedule a periodic `--batch-size 1` run or direct `extend_name_ttl` call to keep instance storage live.
- **Paused contract difference:** `extend_name_ttl` enforces `require_not_paused` (`lib.rs:956`), whereas `bulk_renew` (`lib.rs:489-559`) does not. While the contract is paused, bulk chunks succeed while a trailing single-name remainder or `--batch-size 1` run fails.
- **Per-transaction footprint limits:** Batches of 20 names (especially subdomains, which also extend parent entries) may approach Soroban's per-transaction ledger footprint limits depending on live network settings. Simulation fails closed before any transaction is submitted, and `--batch-size` can be lowered without code changes.
- **Longer TTL extension:** Increasing `--extend-to` (up to the network's max entry TTL) reduces annual cycle count proportionally (`cycles = 6,307,200 / (extendTo - threshold)`), subject to Soroban rent charges for longer lifetimes.

## References

- [Stellar Fees and Fee-Bump Transactions](https://developers.stellar.org/docs/learn/fees)
- [Soroban Resource Costs](https://developers.stellar.org/docs/learn/soroban-resource-model)
- [Wraith Names Contract](../../wraith-names/src/lib.rs)
