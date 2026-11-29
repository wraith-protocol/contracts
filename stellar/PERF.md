# Wraith Stellar Soroban Resource Budget Report

Measured on 2026-06-01 with `soroban-sdk = 22.0.0` resolved to `22.0.11`.
The reusable harness is in `stellar/bench/` and can be re-run with:

```sh
cargo bench -p wraith-stellar-bench --bench gas
# or: cargo run -p wraith-stellar-bench
```

## Deliberate Limit Increases

When adding features that deliberately increase instruction or resource usage past the CI threshold, the PR author must:
1. Prove the feature cannot be further optimized.
2. Gain approval from two core maintainers.
3. Re-run `cargo bench -p wraith-stellar-bench --bench gas -- --format json --out results.json`.
4. Commit the new `stellar/bench/baseline.json` and updated `stellar/PERF.md`.

### Names TTL extension is relative (issue #228)

`wraith-names::extend_name_ttl` and `bulk_renew` take `extend_to` as a TTL in
ledgers from now. Before, the contract passed the current ledger as the
`extend_ttl` threshold, so in the bench the contract instance top-up was skipped.
It is now performed, because the threshold is `extend_to`. `extend_name_ttl::existing` goes from 61,349 to
63,741 instructions (+3.9%) and from 5,506 to 6,354 memory bytes (+15.4%, about
850 bytes). Ledger entries, read/write bytes and event bytes are unchanged, and
no other benched op moves, including `bulk_renew` (which does not extend the
instance). Dropping the instance top-up brings the op down to 57,407
instructions and 5,118 bytes, but then the keeper would extend names while the
contract itself could expire, so the cost is the extension doing the work it
was meant to do.

### Received-amount check (issue #227)

`stealth-sender::send`, `stealth-sender::batch_send` and
`stealth-batch-sender::batch_send` read the stealth address balance before and
after every transfer and reject the call unless it grew by exactly the amount
sent. The two extra `balance` calls add about 106,000-114,000 instructions and
16,000-23,000 memory bytes per transfer. Ledger entries, read/write bytes and
event bytes do not change, and no other benched op moves.

| Op | Instructions before | Instructions after | Delta |
|----|---:|---:|---:|
| `stealth-sender::send` (asset=xlm) | 223,328 | 330,285 | +47.9% |
| `stealth-sender::batch_send` (batch_size=100) | 21,847,884 | 33,186,529 | +51.9% |
| `stealth-batch-sender::batch_send` (count=100) | 22,037,036 | 33,411,149 | +51.6% |

The cost cannot be cut without weakening the check, short of skipping it for
tokens known to move exact amounts (for example SACs listed in the asset
policy), which this change does not do. Almost all of it is the
fixed overhead of a cross-contract call (the SAC's `balance` itself is a TTL
bump and one storage read), and a per-transfer delta needs one read before and
one after each transfer: reading only afterwards misses a shortfall whenever the
stealth address already holds a balance, for example a repeated address in a
batch. A 100-transfer batch stays below 9% of the 400,000,000-instruction and
17% of the 40 MiB per-transaction limits on Mainnet (protocol 27).

## How to Read the Units

Soroban metering separates execution and ledger access. `instructions` are modeled
CPU instructions, `mem_bytes` are modeled memory bytes, `read_entries` and
`write_entries` count ledger entries touched, `read_bytes` and `write_bytes` are
the serialized ledger bytes read or written, and `event_bytes` is the serialized
contract event payload. Fees are computed from these dimensions using network
configuration, so an optimization can matter even when it only saves ledger bytes
or event bytes. The SDK's `Env::cost_estimate().resources()` reports resources
for the last top-level invocation in the test environment; production simulation
with Soroban RPC should still be used before setting transaction fees.

References:
- https://developers.stellar.org/docs/learn/encyclopedia/network-configuration/resource-and-fee-metering
- https://docs.rs/soroban-sdk/latest/soroban_sdk/struct.Env.html

## Announcement metadata limit (issue #270)

The announcer's 4,096-byte cap is a per-announcement event budget, not a claim
that Soroban's transaction limits are reached at this size. The harness measures
valid announcements at 1, 32, 256, 1,024, 4,095, and 4,096 metadata bytes; these
rows are kept in `bench/baseline.json` and required by the benchmark comparison.
The benchmark records instruction and memory use, ledger entries and bytes, and
serialized event bytes.

At the accepted maximum, `announce` uses 15,325 instructions and 1,610 memory
bytes, reads one 104-byte ledger entry, writes no entries or bytes, and emits a
4,288-byte event. At the smallest accepted sample (one byte), the instruction,
memory, and ledger counters are identical, while the event is 196 bytes.
Therefore the fee-bearing resource that scales with metadata is the serialized
event; the 4 KiB input cap bounds it to about 4.2 KiB per announcement. That
measured envelope is about 0.0039% of the Mainnet transaction CPU and memory
limits documented above. The cap is a product-level bound on caller-controlled
event and indexing cost, rather than a network-derived maximum.

The accepted 4,095-byte sample also serializes to 4,288 event bytes because XDR
lengths are padded; 4,096 remains the chosen round-number maximum. Contract tests
reject empty metadata and payloads above the cap, and cover one byte below and
exactly at it.

## Baseline

These baseline numbers were captured before the optimization below.

| Contract | Function | Parameters | Instructions | Mem bytes | Read entries | Write entries | Read bytes | Write bytes | Event bytes |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| stealth-announcer | announce | metadata_len=0 | 15458 | 1666 | 1 | 0 | 104 | 0 | 216 |
| stealth-announcer | announce | metadata_len=32 | 15458 | 1666 | 1 | 0 | 104 | 0 | 248 |
| stealth-announcer | announce | metadata_len=256 | 15458 | 1666 | 1 | 0 | 104 | 0 | 472 |
| stealth-announcer | announce | metadata_len=1024 | 15458 | 1666 | 1 | 0 | 104 | 0 | 1240 |
| stealth-announcer | announce | metadata_len=4096 | 15458 | 1666 | 1 | 0 | 104 | 0 | 4312 |
| stealth-registry | register_keys | first_time | 33345 | 4461 | 1 | 2 | 104 | 332 | 188 |
| stealth-registry | register_keys | replacement | 44880 | 6553 | 1 | 2 | 260 | 332 | 188 |
| stealth-sender | send | asset=xlm | 182403 | 28137 | 5 | 3 | 1068 | 520 | 484 |
| stealth-sender | send | asset=issued | 182355 | 28137 | 5 | 3 | 1068 | 520 | 484 |
| stealth-sender | batch_send | batch_size=1 | 184674 | 28137 | 5 | 3 | 1068 | 520 | 484 |
| stealth-sender | batch_send | batch_size=5 | 807519 | 120229 | 5 | 7 | 1068 | 1416 | 2420 |
| stealth-sender | batch_send | batch_size=10 | 1633634 | 245649 | 5 | 12 | 1068 | 2536 | 4840 |
| stealth-sender | batch_send | batch_size=25 | 4322337 | 690609 | 5 | 27 | 1068 | 5896 | 12100 |
| wraith-names | register | name_len=3 | 59800 | 6269 | 1 | 2 | 104 | 544 | 204 |
| wraith-names | register | name_len=32 | 61413 | 6327 | 1 | 2 | 104 | 572 | 232 |
| wraith-names | resolve | hit | 46120 | 5537 | 1 | 0 | 476 | 0 | 0 |
| wraith-names | resolve | miss | 19766 | 1600 | 1 | 0 | 104 | 0 | 0 |
| wraith-names | name_of | hit | 50728 | 5554 | 1 | 0 | 476 | 0 | 0 |
| wraith-names | name_of | miss | 21581 | 1513 | 1 | 0 | 104 | 0 | 0 |

## Optimization Landed

`wraith-names::name_of()` previously stored `Reverse(meta_hash) -> name_hash`,
then loaded `Name(name_hash)` to return the human-readable name. The reverse map
now stores `Reverse(meta_hash) -> name`, removing the second lookup for reverse
resolution. This does not change public semantics for new deployments: register,
update, release, resolve, and name_of return the same values and enforce the same
ownership checks.

| Case | Instructions Before | Instructions After | Delta | Mem Before | Mem After | Delta | Read Bytes Before | Read Bytes After | Delta |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| wraith-names name_of hit | 50728 | 47042 | -3686 (-7.3%) | 5554 | 5383 | -171 (-3.1%) | 476 | 452 | -24 (-5.0%) |
| wraith-names register len=3 | 59800 | 59792 | -8 | 6269 | 6240 | -29 | 104 | 104 | 0 |
| wraith-names resolve hit | 46120 | 46096 | -24 | 5537 | 5456 | -81 | 476 | 452 | -24 |

## Current Numbers

<!-- BENCH:CURRENT:START -->
These are the harness results from this checkout (measured 2026-11-28, commit `d5a4727df481`).

| Contract | Function | Parameters | Instructions | Mem bytes | Read entries | Write entries | Read bytes | Write bytes | Event bytes |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| stealth-announcer | announce | metadata_len=1 | 15325 | 1610 | 1 | 0 | 104 | 0 | 196 |
| stealth-announcer | announce | metadata_len=32 | 15325 | 1610 | 1 | 0 | 104 | 0 | 224 |
| stealth-announcer | announce | metadata_len=256 | 15325 | 1610 | 1 | 0 | 104 | 0 | 448 |
| stealth-announcer | announce | metadata_len=1024 | 15325 | 1610 | 1 | 0 | 104 | 0 | 1216 |
| stealth-announcer | announce | metadata_len=4095 | 15325 | 1610 | 1 | 0 | 104 | 0 | 4288 |
| stealth-announcer | announce | metadata_len=4096 | 15325 | 1610 | 1 | 0 | 104 | 0 | 4288 |
| stealth-registry | register_keys | first_time | 52852 | 7481 | 3 | 2 | 156 | 280 | 372 |
| stealth-registry | register_keys | replacement | 50934 | 6801 | 3 | 2 | 364 | 280 | 372 |
| stealth-sender | send | asset=xlm | 330514 | 48932 | 6 | 3 | 1232 | 520 | 964 |
| stealth-sender | send | asset=issued | 330466 | 48932 | 6 | 3 | 1232 | 520 | 964 |
| stealth-sender | batch_send | batch_size=1 | 339526 | 49597 | 6 | 3 | 1232 | 520 | 1216 |
| stealth-sender | batch_send | batch_size=5 | 1381393 | 207985 | 6 | 7 | 1232 | 1416 | 3056 |
| stealth-sender | batch_send | batch_size=10 | 2745184 | 419335 | 6 | 12 | 1232 | 2536 | 5356 |
| stealth-sender | batch_send | batch_size=25 | 7067864 | 1142485 | 6 | 27 | 1232 | 5896 | 12256 |
| stealth-sender | batch_send | batch_size=100 | 33209429 | 6762985 | 6 | 102 | 1232 | 22696 | 46756 |
| stealth-sender | withdraw_many | entries=1 | 166455 | 24918 | 4 | 3 | 888 | 520 | 616 |
| stealth-sender | withdraw_many | entries=10 | 1478512 | 218040 | 4 | 12 | 888 | 2536 | 4756 |
| stealth-sender | withdraw_many | entries=30 | 4826570 | 760300 | 4 | 32 | 888 | 7016 | 13956 |
| wraith-names | register | name_len=3 | 88272 | 11096 | 2 | 3 | 104 | 584 | 348 |
| wraith-names | register | name_len=32 | 88820 | 11066 | 2 | 3 | 104 | 612 | 376 |
| wraith-names | resolve | hit | 39186 | 4034 | 2 | 0 | 456 | 0 | 144 |
| wraith-names | resolve | miss | 27723 | 2655 | 2 | 0 | 104 | 0 | 0 |
| wraith-names | name_of | hit | 49282 | 4889 | 3 | 0 | 620 | 0 | 0 |
| wraith-names | name_of | miss | 25374 | 2127 | 2 | 0 | 104 | 0 | 0 |
| wraith-names | bulk_register | count=5 | 537977 | 63299 | 2 | 11 | 104 | 2632 | 2060 |
| wraith-names | bulk_register | count=10 | 1183537 | 157119 | 2 | 21 | 104 | 5192 | 4000 |
| wraith-names | bulk_register | count=20 | 2814455 | 445709 | 2 | 41 | 104 | 10312 | 7880 |
| wraith-names | bulk_renew | count=5 | 351458 | 25609 | 11 | 0 | 2664 | 0 | 1032 |
| wraith-names | bulk_renew | count=10 | 719031 | 51799 | 21 | 0 | 5224 | 0 | 1812 |
| wraith-names | bulk_renew | count=20 | 1512375 | 112279 | 41 | 0 | 10344 | 0 | 3372 |
| wraith-names | extend_name_ttl | existing | 63801 | 6378 | 4 | 0 | 672 | 0 | 264 |
| stealth-splitter | create_split | beneficiaries=5 | 121823 | 14396 | 1 | 2 | 180 | 1300 | 544 |
| stealth-splitter | create_split | beneficiaries=15 | 230548 | 38036 | 1 | 2 | 180 | 2700 | 544 |
| stealth-splitter | create_split | beneficiaries=25 | 343273 | 77676 | 1 | 2 | 180 | 4100 | 544 |
| stealth-splitter | fund_split | beneficiaries=5 | 948117 | 146219 | 4 | 8 | 2116 | 2644 | 2848 |
| stealth-splitter | fund_split | beneficiaries=15 | 2758810 | 439179 | 4 | 18 | 3516 | 6284 | 7448 |
| stealth-splitter | fund_split | beneficiaries=25 | 4736030 | 777939 | 4 | 28 | 4916 | 9924 | 12048 |
| stealth-vault | deposit | asset=xlm | 262352 | 39207 | 6 | 4 | 1228 | 924 | 1084 |
| stealth-vault | deposit | asset=issued | 262112 | 39207 | 6 | 4 | 1228 | 924 | 1084 |
| stealth-vault | claim | unlocked | 201891 | 32853 | 4 | 4 | 1476 | 520 | 628 |
| stealth-vault | refund | depositor | 197513 | 30286 | 3 | 4 | 1608 | 520 | 628 |
| stealth-vault | refund_permissionless | keeper | 210287 | 32111 | 3 | 4 | 1608 | 520 | 628 |
| governance | propose | happy_path | 116975 | 18098 | 2 | 2 | 464 | 964 | 320 |
| governance | vote | happy_path | 236214 | 43742 | 4 | 3 | 1636 | 1164 | 364 |
| governance | execute | happy_path | 164625 | 29805 | 1 | 2 | 1048 | 1040 | 256 |
| stealth-batch-sender | batch_send | count=1 | 322033 | 47451 | 5 | 3 | 1136 | 520 | 1276 |
| stealth-batch-sender | batch_send | count=10 | 2747969 | 417747 | 5 | 12 | 1136 | 2536 | 5416 |
| stealth-batch-sender | batch_send | count=50 | 15084551 | 2645627 | 5 | 52 | 1136 | 11496 | 23816 |
| stealth-batch-sender | batch_send | count=100 | 33434049 | 6766977 | 5 | 102 | 1136 | 22696 | 46816 |
<!-- BENCH:CURRENT:END -->

## Gas Regression Gate

CI compares PR bench results against the weekly-rotated baseline in
`stellar/bench/baseline.json` (also published as the `stellar-bench-baseline`
workflow artifact). A PR fails when any per-op `instructions` exceeds
baseline + 5%. Re-run locally:

```sh
cargo bench -p wraith-stellar-bench --bench gas -- --format json --out /tmp/bench.json
python3 bench/compare.py bench/baseline.json /tmp/bench.json
```

## Batch vs Individual Crossover

`stealth-batch-sender` and `stealth-sender` overlap for multi-recipient pays.
Partners keep asking: at what batch size does the dedicated batch contract become
cheaper than N individual `stealth-sender::send` calls?

Re-run with:

```sh
cargo bench -p wraith-stellar-bench-crossover --bench crossover
# or
cargo run -p wraith-stellar-bench-crossover
```

Chart data is checked into [`stellar/bench/data/`](bench/data/).

### Methodology

- Entry counts: 1, 2, 5, 10, 15, 20
- **Individual**: N isolated `stealth-sender::send` transactions (instructions
  summed; Soroban `resources()` only reports the last top-level invoke)
- **Batch**: one `stealth-batch-sender::batch_send` with N transfers
- Metrics: Soroban instruction count (fee-relevant "gas") and wall-clock ns,
  reported total and per-entry
- Setup (register / init / mint) is excluded from the metered window

### Results

<!-- CROSSOVER_TABLE_START -->
| N | Individual instr | Batch instr | Indiv /entry | Batch /entry | Individual ns | Batch ns | Indiv ns/entry | Batch ns/entry | Winner |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 1 | 330285 | 321804 | 330285 | 321804 | 292000 | 254875 | 292000 | 254875 | batch |
| 2 | 660570 | 581358 | 330285 | 290679 | 547292 | 392625 | 273646 | 196312 | batch |
| 5 | 1651425 | 1368719 | 330285 | 273743 | 1227125 | 1134958 | 245425 | 226991 | batch |
| 10 | 3302850 | 2745679 | 330285 | 274567 | 2484915 | 2051250 | 248491 | 205125 | batch |
| 15 | 4954275 | 4157539 | 330285 | 277169 | 3723792 | 2562083 | 248252 | 170805 | batch |
| 20 | 6605700 | 5603009 | 330285 | 280150 | 5087330 | 3526625 | 254366 | 176331 | batch |
<!-- CROSSOVER_TABLE_END -->

### Crossover Point

<!-- CROSSOVER_SUMMARY_START -->
Instruction crossover: `stealth-batch-sender` becomes cheaper at **N = 1**.

Batch stays cheaper across the full measured range. Per-entry batch cost falls
from ~322k instructions at N=1 toward ~274–280k as N grows, while individual
`stealth-sender::send` stays flat at 330,285 instructions per entry (it always
pays for a cross-contract `announce` invoke). Both paths include the
per-transfer received-amount check (issue #227). Prefer `stealth-batch-sender`
whenever more than zero recipients share a payment.
<!-- CROSSOVER_SUMMARY_END -->

### Chart

<!-- CROSSOVER_CHART_START -->
```mermaid
xychart-beta
    title "Instructions: individual send vs batch send"
    x-axis [1, 2, 5, 10, 15, 20]
    y-axis "Instructions"
    line "individual (N x send)" [330285, 660570, 1651425, 3302850, 4954275, 6605700]
    line "batch (batch_send)" [321804, 581358, 1368719, 2745679, 4157539, 5603009]
```
<!-- CROSSOVER_CHART_END -->

Raw CSV: [`bench/data/crossover.csv`](bench/data/crossover.csv).
Mermaid source: [`bench/data/crossover-chart.md`](bench/data/crossover-chart.md).

## Top Optimization Opportunities

1. Reduce per-recipient `batch_send` overhead. Batch size 25 costs 4,322,337
   instructions and 690,609 memory bytes; the slope is dominated by repeated
   token transfers and cross-contract announcement calls. Expected savings:
   high for every multi-recipient payment.
2. Cap or compress announcement metadata. CPU is flat for `announce`, but event
   bytes scale directly from 216 bytes at empty metadata to 4,312 bytes at 4 KiB.
   Expected savings: high for users who attach large metadata.
3. Avoid the extra reverse lookup in `wraith-names::name_of`. Implemented in
   this PR. Expected savings: medium for reverse lookup-heavy clients.
4. Split name entry storage if resolve dominates. `resolve` loads the whole
   `NameEntry`, including owner and name, to return only the meta-address.
   Expected savings: medium, but it changes storage layout more broadly.
5. Avoid duplicate metadata/key vector traversal in `batch_send`. Current code
   validates lengths once and then does four indexed reads per recipient.
   Expected savings: low to medium; correctness and readability should be
   preserved.

## Concrete Diff Suggestions

1. Batch send: add a dedicated announcer batch API and invoke it once after all
   transfers. This requires extending `stealth-announcer`, so it is a protocol
   change and was not landed here.
2. Metadata: enforce a product-level metadata size cap, or store only compact
   view-tag payloads in the event. This is semantics-affecting for callers that
   rely on arbitrary metadata and should be decided at the protocol layer.
3. Reverse lookup: store the name string directly in `DataKey::Reverse`. This is
   the optimization implemented here.

