"""Offline regression tests, including a loopback Strata fixture."""
import csv
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

SCRIPT = Path(__file__).with_name("strata-cache.py")
spec = importlib.util.spec_from_file_location("monitor", SCRIPT)
monitor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(monitor)


def snapshot(count, records, since=10):
    return {"totals": {"requests": count, "since": since}, "requests": records}


class TestMonitor(unittest.TestCase):
    def test_cursor(self):
        cursor = monitor.Cursor()
        self.assertEqual(cursor.advance(snapshot(9, [{}])), (False, 0, []))
        data = snapshot(11, [{"id": 11}, {"id": 10}, {"id": 9}])
        self.assertEqual(cursor.advance(data), (False, 0, [(10, {"id": 10}), (11, {"id": 11})]))
        self.assertEqual(cursor.advance(data), (False, 0, []))
        self.assertEqual(cursor.advance(snapshot(15, [{}])), (False, 3, [(15, {})]))
        self.assertEqual(cursor.advance(snapshot(1, [{}], since=11)), (True, 0, [(1, {})]))
        with self.assertRaises(ValueError):
            cursor.advance({"requests": []})

    def test_flags(self):
        def read(**fields):
            return monitor.measure(dict(prompt_tokens=5000, **fields), "off", 2, 4000, 2000, 80)
        self.assertEqual(read(reused=4050)["flags"], "")
        self.assertEqual(read(reused=4050)["read"], 950)
        self.assertEqual(read(reused=4050, prompt_read=970)["read"], 970)
        self.assertEqual(read(reused=0, prompt_ms=2500)["flags"], "ZERO|PREFIX_DROP|SLOW")
        self.assertEqual(read(reused=2500)["flags"], "LOW|PREFIX_DROP")
        self.assertEqual(read(reused=None)["flags"], "NO_DATA")
        self.assertEqual(read(reused=6000)["flags"], "NO_DATA")
        self.assertEqual(read(reused=0, finish="cancel")["flags"], "INCOMPLETE")

    def test_settings(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "settings.json"
            self.assertEqual(monitor.mode_from(path), "unknown")
            for cfg, mode in [({"remindUnprunedCount": False}, "off"), ({}, "ephemeral"),
                              ({"enabled": False}, "disabled"), ({"pruneOn": "on-demand"}, "other"),
                              ({"reminderMode": "stable"}, "stable-1"),
                              ({"reminderMode": "stable", "reminderInterval": 12}, "stable-12")]:
                path.write_text(json.dumps({"enabled": True, **cfg}))
                self.assertEqual(monitor.mode_from(path), mode)

    def test_http_and_compare(self):
        seen = []
        first = {"prompt_tokens": 4000, "reused": 0, "prompt_ms": 4000}
        second = {"prompt_tokens": 4100, "reused": 4000, "prompt_ms": 100}
        third = {"prompt_tokens": 4200, "reused": 0, "prompt_ms": 3500}
        data = [snapshot(9, [{}]), snapshot(11, [second, first]), snapshot(11, [second, first]),
                snapshot(12, [third, second, first])]

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                seen.append((self.path, self.headers.get("Accept")))
                if not data:
                    self.send_error(403)
                    return
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(data.pop(0)).encode())

        with tempfile.TemporaryDirectory() as temp, HTTPServer(("127.0.0.1", 0), Handler) as server:
            path = Path(temp) / "run.csv"
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                run = subprocess.run([sys.executable, str(SCRIPT), "--interval", "0.2", "--mode", "stable",
                                      "--out", str(path), "--url", "http://127.0.0.1:%s" % server.server_port],
                                     env={"PATH": os.environ["PATH"], "HOME": temp},
                                     capture_output=True, text=True, timeout=10)
            finally:
                server.shutdown()
                thread.join()
            self.assertEqual(run.returncode, 1)
            self.assertIn("403", run.stderr)
            self.assertEqual(seen, [("/metrics", "application/json")] * 5)
            with path.open() as file:
                rows = list(csv.DictReader(file))
            self.assertEqual([r["sequence"] for r in rows], ["10", "11", "12"])
            self.assertIn("SLOW", rows[-1]["flags"])
            output = subprocess.check_output([sys.executable, str(SCRIPT), "--compare", str(path)], text=True)
            self.assertIn("2 requests", output)
            self.assertIn("48.19% reused", output)
            self.assertIn("1 zero-reuse", output)


if __name__ == "__main__":
    unittest.main()
