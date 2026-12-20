# Stellar Public Testnet Multisig Authority Rotation & Recovery Drill (#315)

**Status:** Rehearsed on public Stellar Testnet (`Test SDF Network ; September 2015`)  
**Machine-readable evidence:** [`scripts/fixtures/testnet-multisig-rotation-evidence.json`](./scripts/fixtures/testnet-multisig-rotation-evidence.json)  
**Reproducible runner:** [`scripts/rehearse-multisig-rotation.ts`](./scripts/rehearse-multisig-rotation.ts)  
**Account-level CLI automation:** [`scripts/setup-multisig.sh`](./scripts/setup-multisig.sh)

> **Safety & Redaction Notice:** No production or hardware keys were used (`productionKeysUsed: false`). All Stellar secret seeds (`S...`) were generated ephemerally in memory for public testnet use only, never written to disk, and verified absent (`secretsRedacted: true`) from all committed artifacts.

---

## 1. Drill Scope & Quorum Configuration

- **Network:** Stellar Public Testnet (`https://horizon-testnet.stellar.org`)
- **Execution timestamp (UTC):** `2026-12-18T15:58:41.257Z`
- **Ephemeral Test Authority Account:** [`GAOEUTJWJSSSZJF2KNZBEJHVPBMGIZ6WOLS44ANQ53EUHFJMR5NG5MGO`](https://stellar.expert/explorer/testnet/account/GAOEUTJWJSSSZJF2KNZBEJHVPBMGIZ6WOLS44ANQ53EUHFJMR5NG5MGO)
- **Quorum Policy:** `3-of-5` (`weight=1` per signer, `low=3`, `med=3`, `high=3`, `masterWeight=0`)

### Non-Production Testnet Roles

| Role Group | Label | Public Key (`G...`, Testnet Only) | Secret Seed |
|---|---|---|---|
| Initial 3-of-5 | `old-guardian-1` | `GAYTJXGTNDHG6NHJFOPW5YBQB3IZHEEWRETRLKDKTE2MSPCAWSQQLJ2W` | `[REDACTED]` |
| Initial 3-of-5 | `old-guardian-2` | `GCAOGTP7D6O4CL6PKUHUL2O5T2UITUTGBKDGY6ADBREJTARNLRUPZ7NM` | `[REDACTED]` |
| Initial 3-of-5 | `old-guardian-3` | `GC3ETM2QXUX6TRSLW6UL6ECFKWLTKU64P2IEYZM2J2WD2EDXPIVJRNN3` | `[REDACTED]` |
| Initial 3-of-5 | `old-guardian-4` | `GD64VHB4CFXUJ76SQEAO2WR3O3653YWCGRXXC5JJCOUII4TKTXVTCKMP` | `[REDACTED]` |
| Initial 3-of-5 | `old-guardian-5` | `GDSKZU35CKBU5HLMOJGBN4JZHXEFQRJ7T7YX3M3Z3OBYDR3AJHKG3E7Y` | `[REDACTED]` |
| Rotated 3-of-5 | `new-guardian-1` | `GBVIG6KVW6LBSFUCV2ODK6NL2NHSWR2VILYOZCP4HYR2T6BPYKE74XGJ` | `[REDACTED]` |
| Rotated 3-of-5 | `new-guardian-2` | `GCSWPRVGNU4LGWQ6N3FA3RWH7TEAW6JQ3C2QPFEA4PU275I52QCRQZXE` | `[REDACTED]` |
| Rotated 3-of-5 | `new-guardian-3` | `GCLPQ6OFHPHFEG7MXQ7WLV5FV5POFFZ46XDMNGF6DPIW2PMNVWNQDWXL` | `[REDACTED]` |
| Rotated 3-of-5 | `new-guardian-4` | `GCYMA7CQPMRWQXB3UWT2YD2Q4ENUWBEL4XTZELHPMYV3RWVR4NCYFSUZ` | `[REDACTED]` |
| Lost Signer | `new-guardian-5-lost` | `GDKN6P7RMDTW674RPPTRXSUCXVP5UBYP22BV5P6INLIKABO5GZGFASXC` | `[REDACTED]` |
| Replacement Signer | `recovery-guardian-5` | `GCBULM36QJJ6XNBBFYEKYWTZKZOWZBCFVXMPGEHOM2LXDMYUKBOMA6YQ` | `[REDACTED]` |

---

## 2. Recorded On-Chain Transactions & Artifact Hashes

Every step recorded both the unsigned and signed XDR envelope SHA-256 digests and Horizon's transaction result:

| Step | Outcome | Ledger | Transaction Hash | Signed XDR SHA-256 |
|---|---|---|---|---|
| `1-setup-initial-3-of-5` | `tx_success` | `6317167` | [`64e0f4f6...5ee8`](https://stellar.expert/explorer/testnet/tx/64e0f4f607b052597381b74340e54a256d68609de97bc74b2fd6b135b49d5ee8) | `aeb1044ae05e4b3e30dd7db13f7e18f09083a02fdcbeae1167c0e79c4743c89b` |
| `2-handoff-to-new-quorum` | `tx_success` | `6317168` | [`9fbf20b2...c502`](https://stellar.expert/explorer/testnet/tx/9fbf20b27548f7a1a95e6975292c2bca45bc3c7f4891d22b80ad9bb10c21c502) | `dc41fa957bcb03246f6c454ca2e526888ef09fdacd3966dfceefdbf619c225b5` |
| `3a-reject-old-quorum` | `tx_bad_auth` | `—` | `a9d8ce15ea1af76d0b2052447aa26a034bee828fede8184ecbbafca88de02017` | `d13e56e355fa44fe53af1f8be9c206866e3809b351013ce64214e8bd2744272d` |
| `3b-reject-master-key` | `tx_bad_auth` | `—` | `e2467cc7a4441a62c7ef26d323f82612b229a3b7014f93040ff8d90772b1bc3d` | `6bfa8cd2c88bf30a03cfac7849fb9fe018092c70726c2e59b99a2726d9828c20` |
| `4-new-quorum-operation` | `tx_success` | `6317169` | [`387bbb91...4391`](https://stellar.expert/explorer/testnet/tx/387bbb91a313746e824797897be57483f7d044978ca997e97d4468a90f304391) | `925acf32097222ff863cb7354c38d2078ae79bdada55d0c4f451a744b350f105` |
| `5a-recover-lost-signer` | `tx_success` | `6317170` | [`99ce5ce9...4401`](https://stellar.expert/explorer/testnet/tx/99ce5ce9b3351c3ce655d013f161e2eb4448ba42998d50569b3479c557774401) | `fafe09ef1b9a6882d36a8ad4c99f8051982d0ba2bbb9684577b7e56a625ba5ad` |
| `5b-reject-lost-signer` | `tx_bad_auth` | `—` | `c59ccd7aa0876bb9b59611c09c149f66cdde056cee4d9992c637da568618978c` | `b947fda7a6b5e157cafedce9e746d32081f03b4be8702e0ef974d6dd68cad65d` |
| `5c-recovery-quorum-op` | `tx_success` | `6317171` | [`d3e4acb9...9c88`](https://stellar.expert/explorer/testnet/tx/d3e4acb9129027d54b099ecd878f1e2b4d3f8de85442652fd418e0731d099c88) | `e011b8c855952fb2f747c44d58883a256cb4588472bc7e0dd219e94a8d8661b9` |
| `6a-rollback-to-initial` | `tx_success` | `6317172` | [`e445d140...dfe2`](https://stellar.expert/explorer/testnet/tx/e445d140dd179148e25baa2efe035c52702ecb059caf232bc3a81350537bdfe2) | `39ce357ec8e049be672297f9a0a6e1ef1cf4b33e413ba0cca4918837aa73dc09` |
| `6b-reject-rolled-out-quorum` | `tx_bad_auth` | `—` | `cf740100a67ce769d7d55cf3d0fc5d15c63a42c942e937dc96fde2f812ed6dac` | `e6f44f5004777d1b19a71451dc7e63ececc9c3dcd7597842a4e526e0f7794aba` |
| `6c-post-rollback-verify` | `tx_success` | `6317173` | [`ffe3df83...6f7f`](https://stellar.expert/explorer/testnet/tx/ffe3df8364c20734d8986a266d3e16b30c42d895da6f81e945a8635c97066f7f) | `9a525f81064808b84791d97c70bc54b28be9739b673a1bdde5ede3ce0e7980db` |

### Script Artifact Digests (LF-normalized SHA-256)

- `stellar/scripts/setup-multisig.sh`: `be952366e2bba0f7c533b93d82eae60472e6c181437851ddf6b868ff6efa6d33`
- `stellar/scripts/rehearse-multisig-rotation.ts`: `c965fce41df17eecc1872414d6bfb2e64acbf749ed798eb9c03fb8c8d7d61f98`

---

## 3. Redacted Operator Runbook (CLI Procedure)

Operators executing an authority rotation, lost-signer replacement, or rollback via `stellar/scripts/setup-multisig.sh` follow this atomic sequence (never passing or logging secret keys on the command line or disk):

### A. Initial 3-of-5 Setup (Bootstrap)

```bash
./stellar/scripts/setup-multisig.sh \
  --network testnet \
  --account <AUTHORITY_ACCOUNT_G> \
  --signers "<OLD_1>,<OLD_2>,<OLD_3>,<OLD_4>,<OLD_5>" \
  --threshold 3 \
  --identity <BOOTSTRAP_IDENTITY> \
  --evidence-file /tmp/step1-initial.json
```

### B. Atomic Authority Handoff (`old` → `new`)

Include `--signers` (new quorum, weight 1) and `--remove-signers` (old quorum, weight 0) in a single atomic `set-options` transaction, co-signed by `M` existing identities:

```bash
./stellar/scripts/setup-multisig.sh \
  --network testnet \
  --account <AUTHORITY_ACCOUNT_G> \
  --signers "<NEW_1>,<NEW_2>,<NEW_3>,<NEW_4>,<NEW_5>" \
  --remove-signers "<OLD_1>,<OLD_2>,<OLD_3>,<OLD_4>,<OLD_5>" \
  --threshold 3 \
  --cosigners "<OLD_ID_1>,<OLD_ID_2>,<OLD_ID_3>" \
  --evidence-file /tmp/step2-handoff.json
```

Post-handoff check:
1. Verify Horizon reports `master_weight == 0`, `thresholds == { low: 3, med: 3, high: 3 }`, and only `<NEW_1..5>` active.
2. Confirm a test transaction co-signed by `<OLD_1..3>` fails with `tx_bad_auth`.
3. Confirm `<NEW_1,NEW_2,NEW_4>` succeeds on a safe no-op (`bump-sequence` or `manage-data`).

### C. Lost / Replaced Signer Recovery

When one guardian (`<LOST_SIGNER_G>`) is unavailable or compromised, any remaining `M` signers (`3-of-4` remaining) atomically revoke weight `0` and enroll `<REPLACEMENT_G>`:

```bash
./stellar/scripts/setup-multisig.sh \
  --network testnet \
  --account <AUTHORITY_ACCOUNT_G> \
  --signers "<NEW_1>,<NEW_2>,<NEW_3>,<NEW_4>,<REPLACEMENT_G>" \
  --remove-signers "<LOST_SIGNER_G>" \
  --threshold 3 \
  --cosigners "<NEW_ID_1>,<NEW_ID_2>,<NEW_ID_3>" \
  --evidence-file /tmp/step5-recovery.json
```

### D. Emergency Rollback

Before losing quorum on the incoming set, any active `M` co-signers restore `<OLD_1..5>` and remove the incoming/replacement signers in one atomic transaction:

```bash
./stellar/scripts/setup-multisig.sh \
  --network testnet \
  --account <AUTHORITY_ACCOUNT_G> \
  --signers "<OLD_1>,<OLD_2>,<OLD_3>,<OLD_4>,<OLD_5>" \
  --remove-signers "<NEW_1>,<NEW_2>,<NEW_3>,<NEW_4>,<REPLACEMENT_G>" \
  --threshold 3 \
  --cosigners "<NEW_ID_1>,<NEW_ID_3>,<RECOVERY_ID_5>" \
  --evidence-file /tmp/step6-rollback.json
```

---

## 4. Reproducing the Automated Drill & Tests

```bash
# Re-run unit & redaction/artifact-hash verification tests (offline)
pnpm exec vitest run stellar/scripts/rehearse-multisig-rotation.test.ts stellar/scripts/setup-multisig.test.ts

# Validate dry-run execution plan without hitting public testnet
pnpm exec tsx stellar/scripts/rehearse-multisig-rotation.ts --dry-run

# Re-execute live drill against public Stellar Testnet (ephemeral keys only)
pnpm exec tsx stellar/scripts/rehearse-multisig-rotation.ts --out /tmp/drill-evidence.json
```
