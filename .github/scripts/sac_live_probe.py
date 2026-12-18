#!/usr/bin/env python3
"""Optional live probe for the SAC compatibility matrix.

The blocking SAC gate (sac_smoke.sh) runs entirely offline, so nothing in it can
tell you what the live network is doing. This probe does one thing: it asks the
public Soroban RPC whether it is up and which protocol it runs, and compares that
with the protocol the matrix was built against
(stellar/stealth-sender/tests/fixtures/sac_matrix.txt).

It never gates a pull request or a release. It exists so the weekly run reports
the live network separately, with a network failure named as a network failure
rather than counted as a pass.

Result and exit code:
    ok                 0   RPC healthy, protocol equals the matrix protocol
    network-ahead      0   RPC healthy, protocol is newer than the matrix. Prints a
                           warning: the matrix needs re-running on a newer SDK
                           before it can be signed off for that protocol
    network-behind     0   RPC healthy, protocol is older than the matrix (warning)
    network-unreachable 10  every attempt failed on connection, timeout, 429 or 5xx
    rpc-unhealthy      11  reachable, but getHealth did not report "healthy"
    inconclusive       12  reachable, but the reply was not usable (bad JSON, an
                           error object, a 4xx, or no protocolVersion)

Settings (environment variables):
    SAC_PROBE_RPC_URL           RPC endpoint (default: public Soroban testnet RPC)
    SAC_PROBE_ATTEMPTS          tries per call before giving up (default 3)
    SAC_PROBE_BACKOFF_SECONDS   wait after try N is N times this (default 5)
    SAC_PROBE_TIMEOUT_SECONDS   per-request timeout (default 15)
"""
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

DEFAULT_RPC_URL = "https://soroban-testnet.stellar.org"
FIXTURE = (
    Path(__file__).resolve().parents[2]
    / "stellar/stealth-sender/tests/fixtures/sac_matrix.txt"
)

EXIT_OK = 0
EXIT_NETWORK = 10
EXIT_UNHEALTHY = 11
EXIT_INCONCLUSIVE = 12


class NetworkError(Exception):
    """The request did not get a usable answer because of the network or the server."""


class UnusableReply(Exception):
    """The server answered, but not with something this probe can use."""


def matrix_protocol() -> int:
    text = FIXTURE.read_text(encoding="utf-8")
    match = re.search(r"^protocol:\s*(\d+)\s*$", text, re.MULTILINE)
    if not match:
        raise SystemExit(f"{FIXTURE} has no 'protocol:' line")
    return int(match.group(1))


def rpc_call(url: str, method: str, timeout: float) -> dict:
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method}).encode()
    request = urllib.request.Request(
        url, data=body, headers={"Content-Type": "application/json"}
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
    except urllib.error.HTTPError as err:
        if err.code == 429 or err.code >= 500:
            raise NetworkError(f"HTTP {err.code} from {url}") from err
        raise UnusableReply(f"HTTP {err.code} from {url}") from err
    except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as err:
        raise NetworkError(f"{type(err).__name__}: {err}") from err

    try:
        reply = json.loads(raw)
    except ValueError as err:
        raise UnusableReply("reply is not JSON") from err
    if not isinstance(reply, dict) or "result" not in reply:
        raise UnusableReply(f"no result in reply: {str(reply)[:120]}")
    return reply["result"]


def with_retry(call, attempts: int, backoff: float):
    """Retries only NetworkError, a bounded number of times."""
    for attempt in range(1, attempts + 1):
        try:
            return call()
        except NetworkError as err:
            if attempt == attempts:
                raise
            wait = backoff * attempt
            print(f"Network error on attempt {attempt}/{attempts} ({err}); retrying in {wait:g}s.")
            time.sleep(wait)


def finish(result: str, code: int, detail: str, level: str | None = None) -> int:
    print(f"RESULT: {result}\n{detail}")
    if level:
        print(f"::{level} title=SAC live probe: {result}::{detail}")
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as handle:
            handle.write(f"## SAC live probe: {result}\n\n{detail}\n\n")
            handle.write("This probe is optional and never gates a pull request or release.\n")
    output = os.environ.get("GITHUB_OUTPUT")
    if output:
        with open(output, "a", encoding="utf-8") as handle:
            handle.write(f"result={result}\n")
    return code


def main() -> int:
    url = os.environ.get("SAC_PROBE_RPC_URL", DEFAULT_RPC_URL)
    attempts = int(os.environ.get("SAC_PROBE_ATTEMPTS", "3"))
    backoff = float(os.environ.get("SAC_PROBE_BACKOFF_SECONDS", "5"))
    timeout = float(os.environ.get("SAC_PROBE_TIMEOUT_SECONDS", "15"))
    expected = matrix_protocol()

    try:
        health = with_retry(lambda: rpc_call(url, "getHealth", timeout), attempts, backoff)
        ledger = with_retry(lambda: rpc_call(url, "getLatestLedger", timeout), attempts, backoff)
    except NetworkError as err:
        return finish(
            "network-unreachable",
            EXIT_NETWORK,
            f"{url} could not be reached after {attempts} attempts ({err}). "
            "This is a network or infrastructure failure, not a SAC regression, "
            "and nothing was checked.",
            "error",
        )
    except UnusableReply as err:
        return finish(
            "inconclusive",
            EXIT_INCONCLUSIVE,
            f"{url} answered, but the reply was not usable: {err}.",
            "error",
        )

    status = health.get("status") if isinstance(health, dict) else None
    if status != "healthy":
        return finish(
            "rpc-unhealthy",
            EXIT_UNHEALTHY,
            f"{url} is reachable but getHealth reported {status!r}, not 'healthy'.",
            "error",
        )

    protocol = ledger.get("protocolVersion") if isinstance(ledger, dict) else None
    if not isinstance(protocol, int) or isinstance(protocol, bool):
        return finish(
            "inconclusive",
            EXIT_INCONCLUSIVE,
            f"{url} is healthy but getLatestLedger returned no integer protocolVersion "
            f"(got {protocol!r}), so it cannot be compared with the matrix.",
            "error",
        )

    if protocol == expected:
        return finish(
            "ok", EXIT_OK, f"{url} is healthy and runs protocol {protocol}, the protocol the matrix was built against."
        )
    if protocol > expected:
        return finish(
            "network-ahead",
            EXIT_OK,
            f"{url} runs protocol {protocol} but the matrix was built against protocol {expected}. "
            "Re-run the matrix on a soroban-sdk for the newer protocol, then update "
            "stellar/stealth-sender/tests/fixtures/sac_matrix.txt, before signing the matrix off for it.",
            "warning",
        )
    return finish(
        "network-behind",
        EXIT_OK,
        f"{url} runs protocol {protocol}, older than the protocol {expected} the matrix was built against.",
        "warning",
    )


if __name__ == "__main__":
    sys.exit(main())
