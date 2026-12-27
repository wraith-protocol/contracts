#!/bin/bash

# Stellar Deployment Script for Wraith Protocol
# Usage: ./deploy.sh <testnet|futurenet|mainnet> <identity> [--force] [--dry-run] [--resume|--abandon]
#
# Deploying, recording and initializing are done by the deployment-manifest tool
# (`deploy-stellar`), which journals every step in stellar/.deploy/. If a run stops
# part-way, re-run with --resume: the network, source commit, deployer, wasm and
# every journaled contract are verified on chain before anything continues.
# --dry-run prints which contracts would be reused and which deployed.

set -euo pipefail

NETWORK=${1:-}
IDENTITY=${2:-}

if [[ -z "$NETWORK" || -z "$IDENTITY" ]]; then
    echo "Usage: ./deploy.sh <network> <identity> [--force] [--dry-run] [--resume|--abandon]"
    exit 1
fi

TOOL_FLAGS=()
for arg in "${@:3}"; do
    case "$arg" in
        --force|--dry-run|--resume|--abandon) TOOL_FLAGS+=("$arg") ;;
        *) echo "Unknown option: $arg"; exit 1 ;;
    esac
done

STELLAR_DIR=$(cd "$(dirname "$0")" && pwd)
MANIFEST_TOOL="$STELLAR_DIR/../scripts/deployment-manifest"

case "$NETWORK" in
    testnet)   DEFAULT_RPC="https://soroban-testnet.stellar.org" ;;
    futurenet) DEFAULT_RPC="https://rpc-futurenet.stellar.org" ;;
    *)         DEFAULT_RPC="" ;;
esac
RPC_URL="${RPC_URL:-$DEFAULT_RPC}"

if [[ -z "$RPC_URL" ]]; then
    echo "Error: set RPC_URL for network $NETWORK."
    exit 1
fi

if [[ ! -d "$MANIFEST_TOOL/node_modules" ]]; then
    echo "Error: run 'npm ci' in scripts/deployment-manifest first."
    exit 1
fi

cd "$STELLAR_DIR"

if [[ " ${TOOL_FLAGS[*]} " != *" --abandon "* ]]; then
    echo "--- Building Contracts ---"
    cargo build --target wasm32-unknown-unknown --release

    echo "--- Optimizing Contracts ---"
    for contract in stealth_announcer stealth_registry stealth_sender wraith_names; do
        stellar contract optimize --wasm "target/wasm32-unknown-unknown/release/${contract}.wasm"
    done
fi

get_wasm_path() {
    local base="target/wasm32-unknown-unknown/release/$1"
    if [[ -f "${base}.optimized.wasm" ]]; then
        echo "$STELLAR_DIR/${base}.optimized.wasm"
    else
        echo "$STELLAR_DIR/${base}.wasm"
    fi
}

crate_version() {
    grep -m1 -E '^version' "$STELLAR_DIR/$1/Cargo.toml" | sed -E 's/.*"(.*)".*/\1/'
}

ARGS=(
    --network "$NETWORK"
    --identity "$IDENTITY"
    --rpc "$RPC_URL"
)
[[ -n "$DEFAULT_RPC" ]] && ARGS+=(--public-rpc "$DEFAULT_RPC")
for name in stealth-announcer stealth-registry stealth-sender wraith-names; do
    ARGS+=(--wasm "$name=$(get_wasm_path "${name//-/_}")")
    ARGS+=(--version "$name=$(crate_version "$name")")
done

echo "🚀 Deploying Wraith Protocol to $NETWORK using $IDENTITY..."
(cd "$MANIFEST_TOOL" && npx tsx src/cli.ts deploy-stellar "${ARGS[@]}" ${TOOL_FLAGS[@]+"${TOOL_FLAGS[@]}"})
