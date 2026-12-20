#!/usr/bin/env bash
# stellar/scripts/setup-multisig.sh
#
# Idempotent Stellar multisig signer setup.
#
# Usage:
#   ./setup-multisig.sh [OPTIONS]
#
# Required options:
#   --network     <testnet|futurenet|mainnet>
#   --account     <G... source account to configure>
#   --signers     <comma-separated G... signer addresses to add/keep with weight 1>
#   --threshold   <M-of-N integer threshold>
#
# Optional flags:
#   --remove-signers <comma-separated G... signer addresses to revoke (weight 0)>
#   --master-weight  <0-255 weight for master key; default: 0 (disabled)>
#   --cosigners      <comma-separated stellar identity names for M-of-N signing>
#   --evidence-file  <path to write redacted JSON rotation evidence>
#   --dry-run        Print resulting account config without submitting
#   --identity       <stellar identity name for signing; default: $STELLAR_IDENTITY or "default">
#   --log-file       <path to append audit log; default: multisig-setup.log>
#
# Examples:
#   # 3-of-5 dry-run on futurenet
#   ./setup-multisig.sh \
#     --network futurenet \
#     --account GABC... \
#     --signers "GA1...,GA2...,GA3...,GA4...,GA5..." \
#     --threshold 3 \
#     --dry-run
#
#   # Live setup
#   ./setup-multisig.sh \
#     --network futurenet \
#     --account GABC... \
#     --signers "GA1...,GA2...,GA3...,GA4...,GA5..." \
#     --threshold 3 \
#     --identity deployer

set -euo pipefail

# ---------- defaults --------------------------------------------------------
NETWORK=""
ACCOUNT=""
SIGNERS_RAW=""
REMOVE_SIGNERS_RAW=""
THRESHOLD=""
MASTER_WEIGHT="0"
DRY_RUN=0
IDENTITY="${STELLAR_IDENTITY:-default}"
COSIGNERS_RAW=""
EVIDENCE_FILE=""
LOG_FILE="multisig-setup.log"

# ---------- helpers ---------------------------------------------------------
log() {
  local level="$1"; shift
  local msg="[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] [$level] $*"
  echo "$msg"
  echo "$msg" >> "$LOG_FILE"
}

die() {
  local msg="[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] [ERROR] $*"
  echo "$msg" >&2
  echo "$msg" >> "$LOG_FILE"
  exit 1
}

# Validates that a string is a Stellar G... public key (56 chars, base32).
is_valid_gaddress() {
  local addr="$1"
  [[ "$addr" =~ ^G[A-Z2-7]{55}$ ]]
}

compute_sha256_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 -r "$file" | awk '{print $1}'
  else
    echo "unavailable"
  fi
}

# ---------- arg parsing -----------------------------------------------------
while [[ $# -gt 0 ]]; do
  case "$1" in
    --network)        NETWORK="$2";            shift 2 ;;
    --account)        ACCOUNT="$2";            shift 2 ;;
    --signers)        SIGNERS_RAW="$2";        shift 2 ;;
    --remove-signers) REMOVE_SIGNERS_RAW="$2"; shift 2 ;;
    --threshold)      THRESHOLD="$2";          shift 2 ;;
    --master-weight)  MASTER_WEIGHT="$2";      shift 2 ;;
    --cosigners)      COSIGNERS_RAW="$2";      shift 2 ;;
    --evidence-file)  EVIDENCE_FILE="$2";      shift 2 ;;
    --dry-run)        DRY_RUN=1;               shift   ;;
    --identity)       IDENTITY="$2";           shift 2 ;;
    --log-file)       LOG_FILE="$2";           shift 2 ;;
    *) die "Unknown argument: $1" ;;
  esac
done

# ---------- validate required args ------------------------------------------
[[ -n "$NETWORK" ]]    || die "--network is required"
[[ -n "$ACCOUNT" ]]    || die "--account is required"
[[ -n "$SIGNERS_RAW" ]] || die "--signers is required"
[[ -n "$THRESHOLD" ]]  || die "--threshold is required"

declare -A PASSPHRASES=(
  [testnet]="Test SDF Network ; September 2015"
  [futurenet]="Test SDF Future Network ; October 2022"
  [mainnet]="Public Global Stellar Network ; September 2015"
)
[[ -n "${PASSPHRASES[$NETWORK]+x}" ]] || die "Unknown network '$NETWORK'"

# ---------- parse + validate signers ----------------------------------------
IFS=',' read -ra SIGNERS <<< "$SIGNERS_RAW"
declare -a VALID_SIGNERS=()

for s in "${SIGNERS[@]}"; do
  s="${s// /}"  # strip spaces
  [[ -z "$s" ]] && continue
  if is_valid_gaddress "$s"; then
    VALID_SIGNERS+=("$s")
  else
    die "Invalid signer address: '$s' (must be a 56-char G... Stellar public key)"
  fi
done

N="${#VALID_SIGNERS[@]}"
[[ "$N" -gt 0 ]] || die "At least one signer is required"

declare -a REMOVE_SIGNERS=()
if [[ -n "$REMOVE_SIGNERS_RAW" ]]; then
  IFS=',' read -ra REM_LIST <<< "$REMOVE_SIGNERS_RAW"
  for s in "${REM_LIST[@]}"; do
    s="${s// /}"
    [[ -z "$s" ]] && continue
    if is_valid_gaddress "$s"; then
      REMOVE_SIGNERS+=("$s")
    else
      die "Invalid --remove-signers address: '$s' (must be a 56-char G... Stellar public key)"
    fi
  done
fi

if ! [[ "$THRESHOLD" =~ ^[0-9]+$ ]] || [[ "$THRESHOLD" -lt 1 ]]; then
  die "--threshold must be a positive integer"
fi

if [[ "$THRESHOLD" -gt "$N" ]]; then
  die "Threshold ($THRESHOLD) cannot exceed number of signers ($N)"
fi

if ! [[ "$MASTER_WEIGHT" =~ ^[0-9]+$ ]] || [[ "$MASTER_WEIGHT" -gt 255 ]]; then
  die "--master-weight must be an integer between 0 and 255"
fi

# Validate the target account address
is_valid_gaddress "$ACCOUNT" || die "Invalid --account address: '$ACCOUNT'"

declare -a COSIGNERS=()
if [[ -n "$COSIGNERS_RAW" ]]; then
  IFS=',' read -ra CS_LIST <<< "$COSIGNERS_RAW"
  for cs in "${CS_LIST[@]}"; do
    cs="${cs// /}"
    [[ -n "$cs" ]] && COSIGNERS+=("$cs")
  done
fi
if [[ "${#COSIGNERS[@]}" -eq 0 ]]; then
  COSIGNERS=("$IDENTITY")
fi

# ---------- compute signer weight -------------------------------------------
# Each active signer gets weight 1. Master weight defaults to 0 (disabled).
# low/med/high thresholds all set to THRESHOLD for uniform policy.
WEIGHT_PER_SIGNER=1
if [[ "$MASTER_WEIGHT" -eq 0 ]]; then
  MASTER_NOTE="$MASTER_WEIGHT (disabled)"
else
  MASTER_NOTE="$MASTER_WEIGHT"
fi

# ---------- print plan -------------------------------------------------------
log "INFO" "=== Multisig Setup Plan ==="
log "INFO" "Network:       $NETWORK"
log "INFO" "Account:       $ACCOUNT"
log "INFO" "Signers (N=$N):"
for s in "${VALID_SIGNERS[@]}"; do
  log "INFO" "  $s (weight=$WEIGHT_PER_SIGNER)"
done
if [[ "${#REMOVE_SIGNERS[@]}" -gt 0 ]]; then
  log "INFO" "Remove signers (${#REMOVE_SIGNERS[@]}):"
  for s in "${REMOVE_SIGNERS[@]}"; do
    log "INFO" "  $s (weight=0)"
  done
fi
log "INFO" "Co-signers:    ${#COSIGNERS[@]} configured"
log "INFO" "Threshold:     $THRESHOLD-of-$N"
log "INFO" "Master weight: $MASTER_NOTE"
log "INFO" "Low threshold: $THRESHOLD"
log "INFO" "Med threshold: $THRESHOLD"
log "INFO" "High threshold: $THRESHOLD"

if [[ "$DRY_RUN" -eq 1 ]]; then
  log "INFO" "[DRY-RUN] No transactions submitted."
  exit 0
fi

# ---------- check stellar CLI available -------------------------------------
command -v stellar >/dev/null 2>&1 || die "'stellar' CLI not found in PATH"

# ---------- build set_options transaction -----------------------------------
# Stellar CLI: set_options per signer, then master weight + thresholds.
# We compose a single XDR envelope with all operations for atomicity.

log "INFO" "Building set_options transaction..."

# Temp file for XDR ops
TMPXDR=$(mktemp /tmp/multisig-setup.XXXXXX.xdr)
trap 'rm -f "$TMPXDR"' EXIT

# Build signer add and removal operations
SIGNER_ARGS=()
for s in "${VALID_SIGNERS[@]}"; do
  SIGNER_ARGS+=(--signer "${s}:${WEIGHT_PER_SIGNER}")
done
for s in "${REMOVE_SIGNERS[@]}"; do
  SIGNER_ARGS+=(--signer "${s}:0")
done

stellar tx new set-options \
  --network "$NETWORK" \
  --source "$ACCOUNT" \
  --build-only \
  --master-weight "$MASTER_WEIGHT" \
  --low-threshold "$THRESHOLD" \
  --med-threshold "$THRESHOLD" \
  --high-threshold "$THRESHOLD" \
  "${SIGNER_ARGS[@]}" \
  --xdr-out "$TMPXDR" \
  2>&1 | while IFS= read -r line; do log "STELLAR" "$line"; done

UNSIGNED_XDR_SHA256=$(compute_sha256_file "$TMPXDR")
log "INFO" "Transaction built. Unsigned XDR sha256=$UNSIGNED_XDR_SHA256"

for cosigner in "${COSIGNERS[@]}"; do
  log "INFO" "Co-signing with identity '$cosigner'..."
  stellar tx sign \
    --network "$NETWORK" \
    --sign-with-key "$cosigner" \
    --xdr-in "$TMPXDR" \
    --xdr-out "$TMPXDR" \
    2>&1 | while IFS= read -r line; do log "STELLAR" "$line"; done
done

SIGNED_XDR_SHA256=$(compute_sha256_file "$TMPXDR")
log "INFO" "Signed XDR sha256=$SIGNED_XDR_SHA256"
log "INFO" "Submitting transaction..."

SUBMIT_OUT=$(stellar tx submit \
  --network "$NETWORK" \
  --xdr-in "$TMPXDR" 2>&1) || {
    log "ERROR" "$SUBMIT_OUT"
    die "Transaction submission failed"
  }
while IFS= read -r line; do
  [[ -n "$line" ]] && log "STELLAR" "$line"
done <<< "$SUBMIT_OUT"
TX_HASH=$(echo "$SUBMIT_OUT" | grep -oE '[0-9a-f]{64}' | head -n 1 || echo "")
if [[ -n "$TX_HASH" ]]; then
  log "INFO" "Transaction submitted. txHash=$TX_HASH"
fi

# ---------- verification step -----------------------------------------------
log "INFO" "Verifying account configuration..."

ACCOUNT_JSON=$(stellar account show \
  --network "$NETWORK" \
  --account "$ACCOUNT" \
  --json 2>/dev/null) || die "Failed to read back account state"

# Check master weight is 0
ACTUAL_MASTER=$(echo "$ACCOUNT_JSON" | grep -o '"master_weight":[^,}]*' | grep -o '[0-9]*' || echo "")
if [[ "$ACTUAL_MASTER" == "$MASTER_WEIGHT" ]]; then
  log "INFO" "✓ Master weight confirmed: $ACTUAL_MASTER"
else
  log "WARN" "Master weight mismatch: expected $MASTER_WEIGHT, got $ACTUAL_MASTER"
fi

# Check threshold
ACTUAL_HIGH=$(echo "$ACCOUNT_JSON" | grep -o '"high_threshold":[^,}]*' | grep -o '[0-9]*' || echo "")
if [[ "$ACTUAL_HIGH" == "$THRESHOLD" ]]; then
  log "INFO" "✓ High threshold confirmed: $ACTUAL_HIGH"
else
  log "WARN" "High threshold mismatch: expected $THRESHOLD, got $ACTUAL_HIGH"
fi

# Count signers
SIGNER_COUNT=$(echo "$ACCOUNT_JSON" | grep -o '"key":"G[A-Z2-7]*"' | wc -l || echo "0")
log "INFO" "Signers found on-chain: $SIGNER_COUNT (expected $N)"

if [[ -n "$EVIDENCE_FILE" ]]; then
  cat > "$EVIDENCE_FILE" <<EOF
{
  "network": "$NETWORK",
  "account": "$ACCOUNT",
  "threshold": $THRESHOLD,
  "masterWeight": $MASTER_WEIGHT,
  "cosignerCount": ${#COSIGNERS[@]},
  "unsignedXdrSha256": "$UNSIGNED_XDR_SHA256",
  "signedXdrSha256": "$SIGNED_XDR_SHA256",
  "txHash": "$TX_HASH",
  "verifiedSigners": $SIGNER_COUNT,
  "timestamp": "$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
}
EOF
  log "INFO" "Evidence written to: $EVIDENCE_FILE"
fi

log "INFO" "=== Setup complete. Audit log: $LOG_FILE ==="
