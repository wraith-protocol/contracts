# Deployments

[`manifest.json`](./manifest.json) is the single machine-readable record of every
Wraith deployment on EVM, Stellar, Solana and CKB. Read contract addresses, start
heights, artifact hashes and ABIs from it rather than from other files or docs.

```
deployments/
  schema/v1.json             JSON Schema (draft 2020-12) for the manifest and records
  manifest.json              generated: every record, sorted by chain then network
  evm/horizen-testnet.json   one record per deployed network, written at deploy time
  solana/solana-devnet.json
  ckb/ckb-testnet.json
  stellar/                   written by stellar/deploy.sh on first deployment
```

Do not edit `manifest.json` by hand. It is built from the records, and CI fails
if the two disagree.

## Schema (version 1)

```jsonc
{
  "schemaVersion": 1,
  "deployments": [
    {
      "chain": "evm", // evm | stellar | solana | ckb
      "network": "horizen-testnet", // slug; also the record's file name
      "networkId": "2651420", // see "Network identity" below
      "rpcUrl": "https://…", // public endpoint used by `verify`
      "recordedBy": "chain-query", // deploy-script | chain-query
      "contracts": [
        {
          "name": "ERC5564Announcer", // contract, crate or Anchor program name
          "id": "0x8AE6…", // address / contract ID / program ID / code hash
          "version": "0.1.0", // package or crate version, null if unknown
          "sourceCommit": "…", // full 40-hex git commit; null only when unverifiable
          "provenance": { "status": "source-verified" }, // or { "status": "unverifiable", "reason": "…" }
          "artifactHash": { "algorithm": "keccak256", "value": "0x…" },
          "abi": { "path": "evm/subgraph/abis/ERC5564Announcer.json", "sha256": "0x…" },
          "deployment": {
            "height": 14202900,
            "txHash": "0x…",
            "deployer": "0x…",
            "timestamp": "…Z",
          },
        },
      ],
    },
  ],
}
```

A change that breaks existing readers bumps `schemaVersion` and adds `schema/v2.json`.
Adding an optional field does not.

### Per-chain meaning

| Chain   | `networkId`        | `id`               | `deployment.height`              | `artifactHash`                                                                    |
| ------- | ------------------ | ------------------ | -------------------------------- | --------------------------------------------------------------------------------- |
| EVM     | decimal chain ID   | contract address   | block of the creation tx         | keccak256 of runtime bytecode (`EXTCODEHASH`)                                     |
| Stellar | network passphrase | contract ID (`C…`) | ledger that created the instance | sha256 of the wasm (the on-chain wasm hash)                                       |
| Solana  | genesis hash       | program ID         | slot of the last (re)deploy      | sha256 of the program ELF without zero padding (`solana-verify get-program-hash`) |
| CKB     | genesis block hash | script code hash   | block of the cell dep tx         | CKB blake2b-256 of the cell data                                                  |

Every value can be checked against the chain: `npm run verify` (below) does exactly
that. Chain-specific extras: EVM contracts carry `abi` (hash over the canonical ABI,
so formatting does not matter). Solana programs carry `solana.programData` and
`solana.upgradeAuthority`. CKB scripts carry `ckb.hashType` and `ckb.cellDep`, and
`external: true` marks third-party scripts Wraith depends on (ckb-auth).

### Every supported contract needs an explicit record

For EVM, a network's record must account for every contract the repository supports
(`ERC5564Announcer`, `ERC6538Registry`, `WraithSender`, `WraithNames`,
`WraithWithdrawer`; the list is `EXPECTED_CONTRACTS` in
[`catalogue.ts`](../scripts/deployment-manifest/src/catalogue.ts)). Each one is either:

- in `contracts`, with its deployment transaction (`deployment.txHash`), block
  (`deployment.height`), `artifactHash` and `abi` (path and canonical hash), or
- in `undeployed`, with a reason:

```jsonc
"undeployed": [
  { "name": "WraithSender", "reason": "Not deployed on horizen-testnet yet." }
]
```

A name in both lists, a name that is not a supported contract, or a supported contract
in neither list fails `npm run check`, `npm run build` and `npm run verify`. Recording a
contract removes it from `undeployed`.

`recordedBy: "chain-query"` means the record was reconstructed from chain state after
the fact.

### Source provenance

Every first-party contract carries `provenance`:

- `source-verified`: `sourceCommit` is a full 40-hex commit and building it reproduces
  `artifactHash`. `npm run verify-source` rebuilds and checks this (EVM via Hardhat,
  Stellar via the `stellar/deploy.sh` build, Solana and CKB via the recipes below;
  contracts with Solidity immutables are compared against the deployed code everywhere
  except the immutable slots).
- `unverifiable`: a historical record. `sourceCommit` is `null` and `reason` says why.
  The current EVM, Solana and CKB records are of this kind, because they predate the
  manifest and no build has been shown to reproduce them.

Records written by a deploy script must be `source-verified`: `record` rejects a missing
or malformed `--source-commit` (only `HEAD` or a full hash), a working tree with
uncommitted changes, and a commit whose build does not reproduce the artifact hash.
Re-recording unchanged bytecode keeps its existing provenance; changed bytecode resets
it to `unverifiable` unless a commit is supplied.

To upgrade a historical record, prove the commit offline:

```bash
npm run attest -- evm --network horizen-testnet --contract ERC5564Announcer --search
npm run attest -- evm --network horizen-testnet --contract ERC5564Announcer --commit <full sha>
```

A record is only changed when a build reproduces the recorded hash.

### Solana builds

`solana/build-recipe.json` pins how a commit's programs are rebuilt: the Solana CLI
whose `cargo build-sbf` builds them (`solanaCli`, kept equal to the CLI `ci.yml`
builds with), the platform tools passed as `--tools-version`, and the prefix the
checkout and `CARGO_HOME` are remapped under so the ELF embeds no local paths. The
recipe is read from the commit being checked, so a commit is always rebuilt with the
toolchain it declares. The builder:

1. refuses to build when the installed `cargo build-sbf` is not the pinned version;
2. builds the whole workspace with `cargo build-sbf --tools-version <pin> -- --locked`;
3. normalizes `target/deploy/<program>.so` as the recorder normalizes the deployed
   ProgramData (trailing zero padding removed) and compares its sha256 with
   `artifactHash`;
4. checks the program-data identity: `solana.programData` must be the upgradeable
   loader's program-derived address for the program ID, and, when the record has an
   `rpcUrl`, the program must still point at it and its ELF must hash to the build.

A changed source, a different toolchain, or a redeployed program each fail. The
current devnet records stay `unverifiable` until a commit is attested with this recipe:

```bash
npm run attest -- solana --network solana-devnet --contract wraith_announcer --search
```

### CKB builds

`ckb/build-recipe.json` pins how a commit's RISC-V scripts are rebuilt: the Rust
toolchain (`rustToolchain`, kept equal to `RUST_TOOLCHAIN` in `ci.yml`), the RISC-V
target (`riscv64imac-unknown-none-elf`), the cross-compiler (`riscvCc` and exact
`riscvCcVersion`, checked via `-dumpfullversion` and kept equal to `RISCV_GCC_VERSION`
in `ci.yml`), the prefix the checkout and `CARGO_HOME` are remapped under so
the ELF embeds no local paths, and the workspace `packages` to build. The recipe is
read from the commit being checked, so a commit is always rebuilt with the toolchain
it declares. The builder:

1. refuses to build when the installed `rustc` or `riscvCc` does not match the pinned
   versions;
2. builds the pinned packages with `cargo build --target <target> --release --locked`
   using `-C link-arg=-s`, `--remap-path-prefix`, `CFLAGS_<target>` `-ffile-prefix-map`,
   and `CARGO_INCREMENTAL=0`;
3. collects `target/<target>/release/<script>` and compares its CKB `blake2b-256`
   hash with `artifactHash`;
4. checks the script identity: for `data*` hash types, `id` must equal the built
   data hash, and, when the record has an `rpcUrl`, the cell dep output must still
   hash to the build and match `id`.

`ci.yml`'s `ckb` job runs `npm run test:ckb-reproducible` to execute a real deterministic
build/hash fixture across independent clean worktrees under the pinned toolchain.
A changed source, a different toolchain, or a changed deployed cell each fail. The
historical `ckb-testnet` records (`wraith-stealth-lock` and `wraith-names-type`,
deployed on 2026-04-17/18 before this recipe existed) cannot be attested from a
pinned source commit and remain `unverifiable` until redeployed; `ckb-auth` is
marked `external: true`.

```bash
npm run attest -- ckb --network ckb-testnet --contract wraith-stealth-lock --search
```

## Consumers

`npm run check` fails if any of these disagree with the manifest:

| File                                                             | Checked                                                                       | Generated by `build` |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------- | -------------------- |
| `evm/subgraph/subgraph.template.yaml`                            | each `source.abi` is an EVM contract; no `network`, `address` or `startBlock` | no                   |
| `evm/subgraph/<network>/instant-config.json`                     | address, chain, `startBlock`                                                  | yes                  |
| `evm/subgraph/abis/*.json`, `evm/subgraph/<network>/abis/*.json` | canonical ABI hash                                                            | no                   |
| `evm/hardhat.config.ts`                                          | `chainId` of the matching network                                             | no                   |
| `solana/Anchor.toml`, `solana/programs/*/src/lib.rs`             | `[programs.<cluster>]` and `declare_id!`                                      | no                   |
| `ckb/<network>.toml`                                             | code hashes and cell deps                                                     | no                   |
| `stellar/contract-ids.json`                                      | IDs from `stellar-testnet` (used by the TS bindings)                          | yes                  |
| `README.md` (between `deployments:begin/end`)                    | deployed addresses tables                                                     | yes                  |

## Recording a deployment

The tool lives in [`scripts/deployment-manifest`](../scripts/deployment-manifest):

```bash
cd scripts/deployment-manifest
npm ci
```

- **EVM**: `evm/scripts/deploy.ts` records automatically on any non-local network, using
  each contract's deployment receipt. Then regenerate the subgraph manifest from the
  record (see [Subgraph manifest](#subgraph-manifest)).
- **Stellar**: `stellar/deploy.sh` records automatically, before `init`, through
  `npm run deploy-stellar`. That command journals each step and writes the record only
  once every contract verifies on chain. An interrupted run is resumed with
  `--resume`, after the network, commit, deployer, wasm and contracts are re-verified
  (see `stellar/DEPLOYMENT.md`).
- **Solana, CKB**, or anything deployed by hand: record from the chain.

```bash
npm run record -- solana --network solana-devnet --rpc https://api.devnet.solana.com \
  --public-rpc https://api.devnet.solana.com \
  --program wraith_announcer=<program id> \
  --recorded-by deploy-script --source-commit HEAD --version 0.1.0

npm run record -- ckb --network ckb-testnet --rpc https://testnet.ckbapp.dev \
  --public-rpc https://testnet.ckbapp.dev \
  --script wraith-stealth-lock=<cell dep tx hash>:0:data2

npm run record -- evm --network horizen-testnet --rpc <rpc> \
  --contract WraithSender=<address>@<deploy tx hash>

# a supported contract that is not deployed on this network
npm run record -- evm --network horizen-testnet --rpc <rpc> \
  --undeployed WraithNames="Not deployed on horizen-testnet yet."
```

`record` reads heights and artifact hashes from the chain, merges into the existing
record for that network, and runs `build`. `--rpc` is only used for queries, so it
may contain an API key; only `--public-rpc` is written to the record. Commit the
record, `manifest.json` and every file `build` regenerated.

## Subgraph manifest

`evm/subgraph/subgraph.yaml` is not checked in. It is generated for one network from
`evm/subgraph/subgraph.template.yaml` and `deployments/evm/<network>.json`:

```bash
npm run subgraph -- --network horizen-testnet
```

Each data source gets `network`, `source.address` and `source.startBlock` from the
contract its `source.abi` names. If any contract is not recorded, has no start block
(or start block 0), or has the placeholder address `0x…dead`, nothing is written and
every such contract is listed. `npm run subgraph -- --check` fails unless the
existing `subgraph.yaml` is exactly what `--network` would write now for the network
it names; `npm run deploy` and `npm run deploy-local` in `evm/subgraph` run it before
`graph deploy`.

## Commands

| Command                  | What it does                                                                                    |
| ------------------------ | ----------------------------------------------------------------------------------------------- |
| `npm run build`          | Validate records, write `manifest.json`, regenerate the generated consumers.                    |
| `npm run check`          | Offline validation of records, manifest and consumers. Runs in CI.                              |
| `npm run verify-source`  | Rebuild each source-verified contract from its commit and compare artifact hashes.              |
| `npm run attest`         | Backfill: mark a historical record source-verified once a commit reproduces it.                 |
| `npm run verify`         | Re-read every deployment from its chain and compare IDs, heights and hashes. Runs weekly in CI. |
| `npm run smoke:ckb`      | Read-only check that every CKB script cell is live and matches its record. Runs daily in CI.    |
| `npm run deploy-stellar` | Journaled, resumable Stellar deploy used by `stellar/deploy.sh`; `--dry-run` prints the plan.   |
| `npm run subgraph`       | Write `evm/subgraph/subgraph.yaml` for `--network <slug>`; `--check` verifies it.               |
| `npm test`               | Unit and end-to-end tests for the tool.                                                         |

### CKB testnet smoke

`npm run smoke:ckb` (workflow: `ckb-testnet-smoke.yml`) asks the testnet for each
script cell in `ckb/ckb-testnet.json` and checks that it is still live and that its
data hashes to the recorded `artifactHash` (and, for `hashType: "type"`, that its type
script is the recorded `id`). It is read-only: it holds no key and may only send
`get_block_hash` and `get_live_cell`. Every request has a timeout, and each failure
names the record entry, for example `deployments/ckb/ckb-testnet.json#/contracts/1`.

`npm run verify` also reads CKB, but from the committed transaction, so it cannot tell
that a cell has since been spent, and it shares one run (and one failure) with every
other chain. The smoke covers CKB only.

| Exit | Meaning                                                                          |
| ---- | -------------------------------------------------------------------------------- |
| 0    | every cell is live and matches its record                                        |
| 1    | the record disagrees with the chain: wrong network, missing, spent, stale, other |
| 2    | no usable reply: network or server problem, not a problem with the record        |
| 3    | the RPC answered with something unusable                                         |
| 4    | bad arguments or an unreadable record                                            |

A cell reported `missing` or `spent` means the record points at code that cannot be
used as a cell dep. Fix the record (or redeploy) rather than the smoke.
