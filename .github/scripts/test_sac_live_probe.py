#!/usr/bin/env python3
"""Offline tests for sac_live_probe.py, run against a local fake RPC server.

    python3 .github/scripts/test_sac_live_probe.py
"""
import contextlib
import importlib.util
import io
import json
import os
import socket
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

SPEC = importlib.util.spec_from_file_location(
    "sac_live_probe", Path(__file__).with_name("sac_live_probe.py")
)
probe = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(probe)

MATRIX_PROTOCOL = probe.matrix_protocol()


class FakeRpc:
    """A local JSON-RPC server. `script` maps a method to a list of replies that
    are served in order; the last reply repeats. A reply is (status, body)."""

    def __init__(self, script):
        self.script = {method: list(replies) for method, replies in script.items()}
        self.hits = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", 0))
                method = json.loads(self.rfile.read(length))["method"]
                outer.hits.append(method)
                replies = outer.script[method]
                status, body = replies.pop(0) if len(replies) > 1 else replies[0]
                payload = body if isinstance(body, bytes) else json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *args):
                pass

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def healthy():
    return (200, {"jsonrpc": "2.0", "id": 1, "result": {"status": "healthy"}})


def ledger(protocol):
    return (200, {"jsonrpc": "2.0", "id": 1, "result": {"protocolVersion": protocol, "sequence": 1}})


def run_probe(url, attempts=2):
    env = {
        "SAC_PROBE_RPC_URL": url,
        "SAC_PROBE_ATTEMPTS": str(attempts),
        "SAC_PROBE_BACKOFF_SECONDS": "0",
        "SAC_PROBE_TIMEOUT_SECONDS": "2",
    }
    out = io.StringIO()
    with mock.patch.dict(os.environ, env), contextlib.redirect_stdout(out):
        code = probe.main()
    return code, out.getvalue()


class ProbeTests(unittest.TestCase):
    def serve(self, script):
        rpc = FakeRpc(script)
        self.addCleanup(rpc.close)
        return rpc

    def test_ok_when_protocol_matches_the_matrix(self):
        rpc = self.serve({"getHealth": [healthy()], "getLatestLedger": [ledger(MATRIX_PROTOCOL)]})
        code, out = run_probe(rpc.url)
        self.assertEqual(code, 0)
        self.assertIn("RESULT: ok", out)

    def test_newer_network_warns_but_does_not_fail(self):
        rpc = self.serve({"getHealth": [healthy()], "getLatestLedger": [ledger(MATRIX_PROTOCOL + 5)]})
        code, out = run_probe(rpc.url)
        self.assertEqual(code, 0)
        self.assertIn("RESULT: network-ahead", out)
        self.assertIn("::warning title=SAC live probe: network-ahead::", out)

    def test_older_network_warns_but_does_not_fail(self):
        rpc = self.serve({"getHealth": [healthy()], "getLatestLedger": [ledger(MATRIX_PROTOCOL - 1)]})
        code, out = run_probe(rpc.url)
        self.assertEqual(code, 0)
        self.assertIn("RESULT: network-behind", out)

    def test_unhealthy_rpc_fails_with_its_own_code(self):
        bad = (200, {"jsonrpc": "2.0", "id": 1, "result": {"status": "unhealthy"}})
        rpc = self.serve({"getHealth": [bad], "getLatestLedger": [ledger(MATRIX_PROTOCOL)]})
        code, out = run_probe(rpc.url)
        self.assertEqual(code, probe.EXIT_UNHEALTHY)
        self.assertIn("RESULT: rpc-unhealthy", out)

    def test_unreachable_rpc_is_named_as_a_network_failure(self):
        with socket.socket() as sock:  # a port nothing is listening on
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        code, out = run_probe(f"http://127.0.0.1:{port}", attempts=3)
        self.assertEqual(code, probe.EXIT_NETWORK)
        self.assertIn("RESULT: network-unreachable", out)
        self.assertIn("not a SAC regression", out)
        self.assertEqual(out.count("Network error on attempt"), 2)  # 3 attempts, 2 waits

    def test_server_errors_are_retried_a_bounded_number_of_times(self):
        rpc = self.serve({"getHealth": [(503, {})], "getLatestLedger": [ledger(MATRIX_PROTOCOL)]})
        code, _ = run_probe(rpc.url, attempts=3)
        self.assertEqual(code, probe.EXIT_NETWORK)
        self.assertEqual(rpc.hits.count("getHealth"), 3)

    def test_a_transient_failure_that_recovers_is_not_reported(self):
        rpc = self.serve(
            {"getHealth": [(503, {}), (503, {}), healthy()], "getLatestLedger": [ledger(MATRIX_PROTOCOL)]}
        )
        code, out = run_probe(rpc.url, attempts=3)
        self.assertEqual(code, 0)
        self.assertIn("RESULT: ok", out)

    def test_a_client_error_is_not_retried(self):
        rpc = self.serve({"getHealth": [(404, {})], "getLatestLedger": [ledger(MATRIX_PROTOCOL)]})
        code, out = run_probe(rpc.url, attempts=3)
        self.assertEqual(code, probe.EXIT_INCONCLUSIVE)
        self.assertEqual(rpc.hits.count("getHealth"), 1)
        self.assertIn("RESULT: inconclusive", out)

    def test_unusable_replies_are_inconclusive(self):
        cases = {
            "not json": (200, b"<html>maintenance</html>"),
            "error object": (200, {"jsonrpc": "2.0", "id": 1, "error": {"code": -32601}}),
        }
        for name, reply in cases.items():
            with self.subTest(name):
                rpc = self.serve({"getHealth": [reply], "getLatestLedger": [ledger(MATRIX_PROTOCOL)]})
                code, _ = run_probe(rpc.url)
                self.assertEqual(code, probe.EXIT_INCONCLUSIVE)

    def test_a_missing_or_non_integer_protocol_is_inconclusive(self):
        cases = {
            "missing": (200, {"jsonrpc": "2.0", "id": 1, "result": {"sequence": 1}}),
            "string": (200, {"jsonrpc": "2.0", "id": 1, "result": {"protocolVersion": "22"}}),
            "boolean": (200, {"jsonrpc": "2.0", "id": 1, "result": {"protocolVersion": True}}),
        }
        for name, reply in cases.items():
            with self.subTest(name):
                rpc = self.serve({"getHealth": [healthy()], "getLatestLedger": [reply]})
                code, out = run_probe(rpc.url)
                self.assertEqual(code, probe.EXIT_INCONCLUSIVE)
                self.assertIn("RESULT: inconclusive", out)


if __name__ == "__main__":
    unittest.main(verbosity=2)
