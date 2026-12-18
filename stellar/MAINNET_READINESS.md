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
- [ ] **Upgrade Governance**: Decision finalized and signers configured in technical controls. [#11](#11)
  - See [GOVERNANCE.md](./GOVERNANCE.md) for governance model
  - Upgrade authority enforcement tests: [Issue #57](https://github.com/wraith-protocol/contracts/issues/57)
- [ ] **Multisig Hardware Setup**: Verified by independent third party.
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

*Last Updated: 2026-05-28*
