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
IS_ABANDON=0
IS_DRY_RUN=0
for arg in "${@:3}"; do
    case "$arg" in
        --force|--resume) TOOL_FLAGS+=("$arg") ;;
        --dry-run) IS_DRY_RUN=1; TOOL_FLAGS+=("$arg") ;;
        --abandon) IS_ABANDON=1; TOOL_FLAGS+=("$arg") ;;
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

if [[ "$IS_ABANDON" -eq 0 ]]; then
    REPO_ROOT=$(cd "$STELLAR_DIR/.." && pwd)
    RECIPE="build-recipe.json"
    if [[ ! -f "$RECIPE" ]]; then
        echo "Error: missing $STELLAR_DIR/$RECIPE"
        exit 1
    fi
    read -r PINNED_RUST PINNED_STELLAR TARGET REMAP < <(
        node -e "const r = JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); console.log(r.rustToolchain, r.stellarCli, r.target, r.remapPathPrefix);" "$RECIPE"
    )

    ACTUAL_RUST=$(rustc --version | awk '{print $2}')
    if [[ "$ACTUAL_RUST" != "$PINNED_RUST" ]]; then
        echo "Error: build-recipe.json pins rustc $PINNED_RUST, found $ACTUAL_RUST"
        exit 1
    fi
    ACTUAL_STELLAR=$(stellar --version | head -n1 | awk '{print $2}')
    if [[ "$ACTUAL_STELLAR" != "$PINNED_STELLAR" ]]; then
        echo "Error: build-recipe.json pins stellar $PINNED_STELLAR, found $ACTUAL_STELLAR"
        exit 1
    fi

    CARGO_HOME_DIR="${CARGO_HOME:-$HOME/.cargo}"
    REMAP_FLAGS="--remap-path-prefix=${REPO_ROOT}=${REMAP} --remap-path-prefix=${CARGO_HOME_DIR}=${REMAP}/.cargo"
    echo "--- Building Contracts (pinned rustc $PINNED_RUST, target $TARGET, --locked) ---"
    RUSTFLAGS="${RUSTFLAGS:+$RUSTFLAGS }${REMAP_FLAGS}" \
        cargo build --target "$TARGET" --release --locked

    echo "--- Optimizing Contracts (pinned stellar $PINNED_STELLAR -> target/optimized/) ---"
    mkdir -p "$STELLAR_DIR/target/optimized"
    for contract in stealth_announcer stealth_registry stealth_sender wraith_names; do
        stellar contract optimize \
            --wasm "target/${TARGET}/release/${contract}.wasm" \
            --wasm-out "target/optimized/${contract}.wasm"
    done
fi

get_wasm_path() {
    local optimized="$STELLAR_DIR/target/optimized/$1.wasm"
    if [[ ! -f "$optimized" ]]; then
        echo "Error: missing optimized artifact $optimized (raw WASM fallback is disabled)" >&2
        exit 1
    fi
    echo "$optimized"
}

if [[ "$IS_ABANDON" -eq 0 ]]; then
    echo "--- Verifying Optimized WASM SHA-256 Hashes ---"
    for name in stealth-announcer stealth-registry stealth-sender wraith-names; do
        rel_wasm="target/optimized/${name//-/_}.wasm"
        wasm_file=$(get_wasm_path "${name//-/_}")
        actual_hash="0x$(node -e "const fs=require('fs'),c=require('crypto'); console.log(c.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'));" "$rel_wasm")"
        echo "  $name: $actual_hash ($wasm_file)"
        env_key="EXPECTED_WASM_SHA256_$(echo "${name//-/_}" | tr '[:lower:]' '[:upper:]')"
        expected_hash="${!env_key:-}"
        if [[ -z "$expected_hash" ]]; then
            if [[ "$IS_DRY_RUN" -eq 0 ]]; then
                echo "Error: $env_key is required for deployment (pass --dry-run to print candidate hashes without deploying)" >&2
                exit 1
            fi
        elif [[ "$actual_hash" != "$expected_hash" ]]; then
            echo "Error: $name SHA-256 mismatch: expected $expected_hash, got $actual_hash" >&2
            exit 1
        fi
    done
fi

crate_version() {
    grep -m1 -E '^version' "$STELLAR_DIR/$1/Cargo.toml" | sed -E 's/.*"(.*)".*/\1/'
}

ARGS=(
    --network "$NETWORK"
    --identity "$IDENTITY"
    --rpc "$RPC_URL"
)
[[ -n "$DEFAULT_RPC" ]] && ARGS+=(--public-rpc "$DEFAULT_RPC")
if [[ "$IS_ABANDON" -eq 0 ]]; then
    for name in stealth-announcer stealth-registry stealth-sender wraith-names; do
        ARGS+=(--wasm "$name=$(get_wasm_path "${name//-/_}")")
        ARGS+=(--version "$name=$(crate_version "$name")")
    done
fi

echo "🚀 Deploying Wraith Protocol to $NETWORK using $IDENTITY..."
(cd "$MANIFEST_TOOL" && npx tsx src/cli.ts deploy-stellar "${ARGS[@]}" ${TOOL_FLAGS[@]+"${TOOL_FLAGS[@]}"})
