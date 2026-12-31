#!/usr/bin/env python3
"""Read Strata's JSON /metrics and record cache reuse. Python 3.9+, no dependencies."""

import argparse
import csv
import json
import math
import os
import statistics
import sys
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from urllib import error, parse, request

FIELDS = ("observed_utc", "mode", "sequence", "prompt", "reused", "read",
          "reuse_pct", "prompt_ms", "first_engine_token_s", "flags")
MODES = ("off", "ephemeral", "stable")


def mode_from(path):
    try:
        cfg = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(cfg, dict):
            return "unknown"
        if cfg.get("enabled") is not True:
            return "disabled"
        if cfg.get("pruneOn", "agentic-auto") != "agentic-auto":
            return "other"
        if cfg.get("remindUnprunedCount") is False:
            return "off"
        if cfg.get("reminderMode") == "stable":
            n = cfg.get("reminderInterval", 10)
            return "stable-" + str(n if type(n) is int and n > 0 else 10)
        return "ephemeral"
    except (OSError, ValueError):
        return "unknown"


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None  # Never forward a bearer token elsewhere.


def fetch(url, opener):
    headers = {"Accept": "application/json"}
    if os.getenv("STRATA_API_KEY"):
        headers["Authorization"] = "Bearer " + os.environ["STRATA_API_KEY"]
    with opener.open(request.Request(url, headers=headers), timeout=5) as response:
        return json.load(response)


def num(value):
    return value if type(value) in (float, int) and math.isfinite(value) and value >= 0 else None


class Cursor:
    """Strata reports newest first. Use completion totals, not potentially repeated IDs."""
    def __init__(self):
        self.counter = self.since = None

    def advance(self, snapshot):
        if not isinstance(snapshot, dict):
            raise ValueError("Expected Strata JSON")
        totals, history = snapshot.get("totals"), snapshot.get("requests")
        if not isinstance(totals, dict) or not isinstance(history, list):
            raise ValueError("Expected totals and requests[] in Strata JSON /metrics")
        count, since = totals.get("requests"), totals.get("since")
        if type(count) is not int or count < 0:
            raise ValueError("Missing or invalid totals.requests")
        first = self.counter is None
        reset = not first and (since != self.since or count < self.counter)
        delta = 0 if first else count if reset else count - self.counter
        rows = history[:delta]
        if not all(isinstance(r, dict) for r in rows):
            raise ValueError("Invalid request history")
        self.counter, self.since = count, since
        return reset, delta - len(rows), list(enumerate(reversed(rows), count - len(rows) + 1))


def measure(record, mode, seq, previous, slow_ms, low_pct):
    total = num(record.get("prompt_tokens"))
    if total is None:
        total = num(record.get("prompt_total"))
    reused = num(record.get("reused"))
    read = num(record.get("prompt_read"))
    ms = num(record.get("prompt_ms"))
    first = num(record.get("first_engine_token_s"))
    flags = []
    if record.get("finish") in ("cancel", "cancelled", "error"):
        flags.append("INCOMPLETE")
    if previous is None:
        flags.append("START")
    if not total or reused is None or reused > total:
        pct = None
        flags.append("NO_DATA")
    else:
        pct = round(100 * reused / total, 2)
        if read is None:
            read = total - reused
        if previous is not None and "INCOMPLETE" not in flags:
            if total < previous:
                flags.append("SHORTER")
            if reused == 0:
                flags.append("ZERO")
            elif pct < low_pct:
                flags.append("LOW")
            if reused < previous and total >= previous:
                flags.append("PREFIX_DROP")
    if ms is not None and ms >= slow_ms:
        flags.append("SLOW")
    return dict(zip(FIELDS, (datetime.now(timezone.utc).isoformat(timespec="seconds"),
                mode, seq, total, reused, read, pct, ms, first, "|".join(flags))))


def show(rows):
    groups = defaultdict(list)
    for row in rows:
        if not any(x in row["flags"] for x in ("START", "INCOMPLETE", "NO_DATA")):
            groups[row["mode"]].append(row)
    print("\nSummary excluding first requests, incomplete requests and missing cache data")
    for mode, group in sorted(groups.items()):
        reuse = 100 * sum(float(r["reused"]) for r in group) / sum(float(r["prompt"]) for r in group)
        times = sorted(float(r["prompt_ms"]) for r in group if r["prompt_ms"] not in ("", None))
        latency = (f"median {statistics.median(times):.0f} ms  p95 {times[math.ceil(.95*len(times))-1]:.0f} ms"
                   if times else "prompt time unavailable")
        zero = sum(float(r["reused"]) == 0 for r in group)
        print(f"{mode:14} {len(group):4} requests  {reuse:6.2f}% reused  {zero} zero-reuse  {latency}")
    if not groups:
        print("No comparable requests yet.")


def monitor(args):
    url = args.url.rstrip("/")
    parts = parse.urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.query or parts.fragment:
        raise ValueError("Use a server URL or /metrics URL without credentials or query parameters")
    if not url.endswith("/metrics"):
        url += "/metrics"
    opener = request.build_opener(NoRedirect())
    cursor = Cursor()
    rows = []
    previous = last_mode = None
    failures = 0
    args.out.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with args.out.open("x", newline="", encoding="utf-8") as file:
        writer = csv.DictWriter(file, fieldnames=FIELDS)
        writer.writeheader()
        file.flush()
        print(f"CSV {args.out}  |  Server-wide requests  |  Ctrl+C to finish", flush=True)
        try:
            while True:
                try:
                    initial = cursor.counter is None
                    reset, missing, fresh = cursor.advance(fetch(url, opener))
                    failures = 0
                except (OSError, ValueError, error.URLError) as exc:
                    failures += 1
                    if failures >= 5 or getattr(exc, "code", 0) in (401, 403, 404):
                        raise
                    print(f"Metrics unavailable ({exc}), retrying", file=sys.stderr)
                    time.sleep(args.interval)
                    continue
                mode = args.mode or mode_from(args.settings)
                if reset or missing or mode != last_mode:
                    previous = None
                if reset or missing:
                    print(f"Discontinuity: server reset={reset}, missing requests={missing}", file=sys.stderr)
                if initial or mode != last_mode:
                    print(f"Monitoring {mode}. Waiting for new completions.", flush=True)
                    print("    Seq   Prompt   Reused     Read   Reuse%   Prep ms   First s   Flags", flush=True)
                last_mode = mode
                for seq, record in fresh:
                    row = measure(record, mode, seq, previous, args.slow_ms, args.low_pct)
                    previous = None if "INCOMPLETE" in row["flags"] else row["prompt"]
                    rows.append(row)
                    writer.writerow(row)
                    file.flush()
                    values = [str(row[k]) if row[k] is not None else "-" for k in FIELDS[2:-1]]
                    print(" ".join(v.rjust(8) for v in values), row["flags"], flush=True)
                time.sleep(args.interval)
        except KeyboardInterrupt:
            pass
        finally:
            show(rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default=os.getenv("STRATA_URL", "http://127.0.0.1:8080"))
    parser.add_argument("--interval", type=float, default=1, help="Poll interval in seconds")
    parser.add_argument("--slow-ms", type=float, default=2000)
    parser.add_argument("--low-pct", type=float, default=80)
    parser.add_argument("--mode", choices=MODES, help="Override automatic settings detection")
    agent = Path(os.getenv("PI_CODING_AGENT_DIR", str(Path.home() / ".pi/agent")))
    parser.add_argument("--settings", type=Path, default=agent / "context-prune/settings.json")
    parser.add_argument("--out", type=Path, default=Path.home() / ".local/state/pi-context-prune" /
                        datetime.now().strftime("strata-%Y%m%d-%H%M%S.csv"))
    parser.add_argument("--compare", nargs="+", type=Path, help="Compare one or more monitor CSV files offline")
    args = parser.parse_args()
    if not (0.2 <= args.interval <= 300 and 0 <= args.low_pct <= 100 and 0 < args.slow_ms < math.inf):
        parser.error("Use interval 0.2–300, low-pct 0–100 and positive slow-ms")
    try:
        if args.compare:
            rows = []
            for path in args.compare:
                with path.open(newline="", encoding="utf-8") as file:
                    reader = csv.DictReader(file)
                    if reader.fieldnames != list(FIELDS):
                        raise ValueError(f"Unrecognized CSV format in {path}")
                    rows.extend(reader)
            show(rows)
        else:
            monitor(args)
    except (OSError, ValueError, error.URLError) as exc:
        parser.exit(1, f"Monitor stopped: {exc}\n")


if __name__ == "__main__":
    main()
