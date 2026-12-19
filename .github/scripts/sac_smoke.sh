#!/usr/bin/env bash
# Deterministic local SAC compatibility gate for stealth-sender.
#
# Used by .github/workflows/sac-smoke.yml, and runnable by hand from anywhere in
# the repository to reproduce the CI result:
#
#     bash .github/scripts/sac_smoke.sh
#
# The suite (stellar/stealth-sender/tests/sac_compat.rs) runs entirely in the
# in-process Soroban test environment, so the only step that needs a network is
# downloading dependencies. That step is retried a bounded number of times and
# reported under its own name; everything after it runs offline.
#
# Exit codes (the CI job fails on every non-zero one, none is ignored):
#    0   every SAC compatibility test passed
#   20   network: dependencies could not be downloaded. Infrastructure, not a
#        SAC regression; re-run the job.
#   30   build: the test binary does not compile, or Cargo.lock is out of date
#   40   test: at least one SAC compatibility test failed (a real regression)
#
# Settings (environment variables):
#   SAC_FETCH_ATTEMPTS           download attempts before giving up (default 3)
#   SAC_FETCH_BACKOFF_SECONDS    wait after attempt N is N times this (default 15)
#   SAC_RESULTS_FILE             where the full cargo output is written
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STELLAR_DIR="$REPO_ROOT/stellar"
FIXTURE="$STELLAR_DIR/stealth-sender/tests/fixtures/sac_matrix.txt"
RESULTS="${SAC_RESULTS_FILE:-$STELLAR_DIR/sac-test-results.txt}"
ATTEMPTS="${SAC_FETCH_ATTEMPTS:-3}"
BACKOFF="${SAC_FETCH_BACKOFF_SECONDS:-15}"

EXIT_NETWORK=20
EXIT_BUILD=30
EXIT_TEST=40

# Cargo messages that mean "the network let us down" rather than "the project is
# wrong". Anything else is not retried, because retrying a deterministic failure
# only delays it.
NETWORK_PATTERN='spurious network error|network failure|failed to download|failed to get|Could not resolve host|Couldn.t resolve|Temporary failure in name resolution|Connection (reset|refused|timed out)|Operation timed out|timed out|SSL|TLS|HTTP error|unable to update registry|failed to query replaced source|couldn.t connect|Failed to connect'

# A previous run's output must never be mistaken for this run's results.
rm -f "$RESULTS"

OUTCOME="PASS"
OUTCOME_DETAIL="Every SAC compatibility test passed."

# Writes the matrix from the fixture, with each test's result from the cargo
# output, as GitHub-flavoured markdown.
render_matrix() {
  local protocol
  protocol="$(sed -n 's/^protocol:[[:space:]]*//p' "$FIXTURE" | head -n 1)"
  echo "### SAC compatibility matrix (protocol ${protocol})"
  echo
  echo "| Test | Asset variant | Issuer flags | Expected locally | Audit verdict | Result |"
  echo "|---|---|---|---|---|---|"
  awk '
    # First file is the cargo output. Compare file names rather than FNR == NR,
    # which is also true for the second file when the first one is empty.
    FILENAME == ARGV[1] {
      if ($0 ~ /^test [A-Za-z0-9_]+ \.\.\. /) { split($0, parts, " "); result[parts[2]] = $NF }
      next
    }
    /^#/ || /^$/ { next }
    $0 == "---" { in_table = 1; next }
    !in_table { next }
    !skipped_header { skipped_header = 1; next }
    {
      split($0, cell, " \\| ")
      status = (cell[1] in result) ? result[cell[1]] : "not run"
      if (status == "ok") status = "pass"
      printf "| `%s` | %s | %s | %s | %s | %s |\n", cell[1], cell[2], cell[3], cell[4], cell[5], status
    }
  ' "${RESULTS_FOR_SUMMARY:-/dev/null}" "$FIXTURE"
}

# Runs on every exit so the job summary always says what happened and the matrix
# shows which variants ran.
report() {
  local status=$?
  local results_for_summary=/dev/null
  [ -f "$RESULTS" ] && results_for_summary="$RESULTS"
  {
    if [ "$status" -eq 0 ]; then
      echo "## SAC compatibility: PASS"
    else
      echo "## SAC compatibility: FAILED ($OUTCOME)"
    fi
    echo
    echo "$OUTCOME_DETAIL"
    echo
    RESULTS_FOR_SUMMARY="$results_for_summary" render_matrix
  } > "${GITHUB_STEP_SUMMARY:-/dev/stdout}"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "outcome=$OUTCOME" >> "$GITHUB_OUTPUT"
  fi
}
trap report EXIT

# fail <exit code> <outcome> <annotation title> <message>
fail() {
  local code=$1 outcome=$2 title=$3 message=$4
  OUTCOME="$outcome"
  OUTCOME_DETAIL="$message"
  echo "::error title=SAC compat: ${title}::${message}"
  exit "$code"
}

fetch_dependencies() {
  local attempt=1 log
  log="$(mktemp)"
  while true; do
    if cargo fetch --locked > "$log" 2>&1; then
      cat "$log"
      return 0
    fi
    cat "$log"
    if ! grep -qiE "$NETWORK_PATTERN" "$log"; then
      fail "$EXIT_BUILD" "build failure" "dependency resolution failed" \
        "cargo fetch failed for a reason that is not a network error (for example Cargo.lock is out of date). This is a project problem, not infrastructure."
    fi
    if [ "$attempt" -ge "$ATTEMPTS" ]; then
      fail "$EXIT_NETWORK" "network failure" "network failure" \
        "Dependencies could not be downloaded after ${ATTEMPTS} attempts. This is infrastructure, not a SAC regression, and no SAC test ran. Re-run the job."
    fi
    echo "Network error on attempt ${attempt}/${ATTEMPTS}; retrying in $((BACKOFF * attempt))s."
    sleep $((BACKOFF * attempt))
    attempt=$((attempt + 1))
  done
}

run_matrix() {
  local test_cmd=(cargo test --locked --offline --package stealth-sender --test sac_compat)

  if ! "${test_cmd[@]}" --no-run; then
    fail "$EXIT_BUILD" "build failure" "build failure" \
      "The SAC compatibility tests do not compile. No test ran."
  fi

  # tee would otherwise hide cargo's exit status: without pipefail a pipeline
  # returns the status of its last command, which is how a failing run could
  # still pass its step.
  local status
  set +e
  "${test_cmd[@]}" 2>&1 | tee "$RESULTS"
  status=${PIPESTATUS[0]}
  set -e

  if [ "$status" -ne 0 ]; then
    local failed
    failed="$(grep -E '^test .+ \.\.\. FAILED$' "$RESULTS" | sed -E 's/^test (.+) \.\.\. FAILED$/\1/' | paste -sd, - || true)"
    fail "$EXIT_TEST" "SAC regression" "SAC regression" \
      "SAC compatibility test(s) failed: ${failed:-see the log}. This is a real regression, not a network problem."
  fi
}

cd "$STELLAR_DIR"
fetch_dependencies
run_matrix
