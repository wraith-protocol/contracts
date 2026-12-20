# Stellar Mainnet Readiness Checklist

This document tracks the requirements and status for launching the Stellar Smart Contracts on mainnet. This is a living document and serves as the source of truth for the go/no-go decision.

## Code Quality

- [ ] **Contract Audits**: All four contract audits completed with zero unresolved Critical or High findings.
  - [Audit #01](#01)
  - [Audit #02](#02)
  - [Audit #03](#03)
  - [Audit #04](#04)
- [ ] **Property-based Fuzz Tests**: Fuzz tests running nightly with no failures for 30 days. [#05](#05)
- [ ] **Wasm Size Budget**: Size budget under threshold for every contract. [#17](#17)
- [ ] **SAC Compatibility Matrix**: Signed off for current protocol version. [#15](#15)
  - Matrix of protocol and asset variants: [`stealth-sender/tests/fixtures/sac_matrix.txt`](./stealth-sender/tests/fixtures/sac_matrix.txt), backed by [`audits/2026-06-sac-compatibility.md`](./audits/2026-06-sac-compatibility.md)
  - CI gate: the `SAC Integration Smoke Tests / SAC compat (local matrix)` job runs the matrix on every Stellar change and weekly, and fails on a regression. It has no `continue-on-error`; a failed dependency download is retried a bounded number of times and reported as a network failure, never as a pass. Reproduce it from the repository root with `bash .github/scripts/sac_smoke.sh`. A repository admin still has to add it to the required status checks.
  - The matrix runs against protocol 22 (soroban-sdk 22.x). The optional weekly live probe (`SAC live probe`, never blocking) reports the protocol the public network runs, so a gap shows up before sign-off.
- [ ] **Reproducible Build Attestation**: CI pipeline verified and reproducible. [#18](#18)

---

## Operations

- [x] **Deployment Script**: Tested on Futurenet; dry-run performed for Mainnet. [#07](#07) — completed in [#54](https://github.com/wraith-protocol/contracts/issues/54); see `stellar/DEPLOYMENT.md`. The earlier `stellar/deployments/futurenet.json` held placeholder IDs that are not valid contract IDs and was removed in #191; a Futurenet run now records to `deployments/stellar/stellar-futurenet.json`.
- [ ] **Upgrade Governance**: Governance model finalized and public testnet quorum rotation/recovery/rollback rehearsed ([#315](https://github.com/wraith-protocol/contracts/issues/315)); mainnet production guardian keys remain to be populated during mainnet deployment. [#11](#11)
  - [x] Governance policy & Security Council model documented: [GOVERNANCE.md](./GOVERNANCE.md)
  - [x] Local upgrade & signer-rotation enforcement tests: [Issue #57](https://github.com/wraith-protocol/contracts/issues/57), [Issue #299](https://github.com/wraith-protocol/contracts/issues/299) ([UPGRADE_AUTH_TESTS.md](./UPGRADE_AUTH_TESTS.md))
  - [x] Public testnet 3-of-5 authority handoff, negative old-quorum proof (`tx_bad_auth`), lost-signer replacement recovery & rollback drill: [MULTISIG_ROTATION_DRILL.md](./MULTISIG_ROTATION_DRILL.md) | [Redacted Evidence JSON](./scripts/fixtures/testnet-multisig-rotation-evidence.json)
    - Initial 3-of-5 setup: [`64e0f4f607b052597381b74340e54a256d68609de97bc74b2fd6b135b49d5ee8`](https://stellar.expert/explorer/testnet/tx/64e0f4f607b052597381b74340e54a256d68609de97bc74b2fd6b135b49d5ee8) (ledger `6317167`)
    - Handoff to new 3-of-5 quorum: [`9fbf20b27548f7a1a95e6975292c2bca45bc3c7f4891d22b80ad9bb10c21c502`](https://stellar.expert/explorer/testnet/tx/9fbf20b27548f7a1a95e6975292c2bca45bc3c7f4891d22b80ad9bb10c21c502) (ledger `6317168`)
    - New quorum operation: [`387bbb91a313746e824797897be57483f7d044978ca997e97d4468a90f304391`](https://stellar.expert/explorer/testnet/tx/387bbb91a313746e824797897be57483f7d044978ca997e97d4468a90f304391) (ledger `6317169`)
    - Lost-signer recovery & verification: [`99ce5ce9b3351c3ce655d013f161e2eb4448ba42998d50569b3479c557774401`](https://stellar.expert/explorer/testnet/tx/99ce5ce9b3351c3ce655d013f161e2eb4448ba42998d50569b3479c557774401) (ledger `6317170`), [`d3e4acb9129027d54b099ecd878f1e2b4d3f8de85442652fd418e0731d099c88`](https://stellar.expert/explorer/testnet/tx/d3e4acb9129027d54b099ecd878f1e2b4d3f8de85442652fd418e0731d099c88) (ledger `6317171`)
    - Rollback & post-rollback verification: [`e445d140dd179148e25baa2efe035c52702ecb059caf232bc3a81350537bdfe2`](https://stellar.expert/explorer/testnet/tx/e445d140dd179148e25baa2efe035c52702ecb059caf232bc3a81350537bdfe2) (ledger `6317172`), [`ffe3df8364c20734d8986a266d3e16b30c42d895da6f81e945a8635c97066f7f`](https://stellar.expert/explorer/testnet/tx/ffe3df8364c20734d8986a266d3e16b30c42d895da6f81e945a8635c97066f7f) (ledger `6317173`)
  - [ ] Populate mainnet guardian public keys in [MULTISIG.md](./MULTISIG.md) and execute production `setup-multisig.sh`
- [ ] **Multisig Hardware Setup**: Verified by independent third party.
  - [x] Non-production software quorum drill (3-of-5 rotation, lost-signer recovery & rollback) verified on public Stellar Testnet without production keys: [MULTISIG_ROTATION_DRILL.md](./MULTISIG_ROTATION_DRILL.md)
  - [ ] Mainnet hardware wallet key ceremony and independent third-party audit sign-off
- [ ] **Incident Response Runbook**: Documented and distributed to on-call team.
- [ ] **On-call Rotation**: Defined and active.

---

## Ecosystem

- [ ] **SDK Stability**: Tagged at semver-stable release.
- [ ] **Documentation**: Docs reflect mainnet contract addresses and latest interface.
- [ ] **Demo UI**: Deployable against mainnet (toggle enabled on Stellar wallet).
- [ ] **Spectre Agent**: Verified end-to-end on a small mainnet test transaction.

---

## Communication

- [ ] **Blog Post**: Preview published to stakeholders.
- [ ] **Status Page**: Monitoring mainnet endpoints and contract health.
- [ ] **Security Contact**: `security@usewraith.xyz` email actively monitored.
- [ ] **Bounty Program**: Live with payment infrastructure ready.

---

## Risk Acknowledgments

- **Known Limitations of v1**:
  - Social recovery (Postponed for v1.1) - Rationale: Prioritizing core asset safety over complex recovery UX.
  - Vault contract refinements - Rationale: Current implementation meets security requirements; gas optimizations planned for v2.

---

## Sign-off

- [ ] **Maintainer Consensus**: Recorded in internal governance repo.
- [ ] **Go/No-Go Meeting**: Date-stamped meeting minutes committed.

---

*Last Updated: 2026-12-18*
