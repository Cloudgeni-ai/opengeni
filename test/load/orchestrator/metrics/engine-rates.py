#!/usr/bin/env python3
"""Job-engine Postgres cost between two SQL snapshots (metrics/collect.sh snapshot).

   metrics/engine-rates.py <dir> <before-label> <after-label> [jobs]

Reads sql-<label>/opengeni-statements-engine.tsv (pg_stat_statements grouped by
the schema a statement touches: pg-boss opengeni_jobs, DBOS opengeni_dbos, other)
and prints one TSV row per engine group: seconds, statements, statements/s,
WAL bytes (pg_stat_statements.wal_bytes), WAL bytes/s, and with [jobs] (jobs
started in the window) statements and WAL bytes per job."""
import csv, os, sys
from datetime import datetime

d, b_label, a_label = sys.argv[1], sys.argv[2], sys.argv[3]
jobs = float(sys.argv[4]) if len(sys.argv) > 4 and float(sys.argv[4]) > 0 else None


def load(label):
    p = os.path.join(d, f"sql-{label}", "opengeni-statements-engine.tsv")
    with open(p) as f:
        return {r["engine"]: r for r in csv.DictReader(f, delimiter="\t")}


def ts(s):
    s = s.strip().replace(" ", "T")
    if s.endswith("+00"):
        s = s[:-3] + "+00:00"
    return datetime.fromisoformat(s).timestamp()


b, a = load(b_label), load(a_label)
cols = ["engine", "seconds", "statements", "statements_per_s", "wal_bytes", "wal_bytes_per_s"]
if jobs:
    cols += ["jobs", "statements_per_job", "wal_bytes_per_job"]
print("\t".join(cols))
for eng in sorted(set(a) | set(b)):
    ra, rb = a.get(eng), b.get(eng) or {"calls": 0, "wal_bytes": 0, "at": None}
    if not ra:
        continue
    secs = ts(ra["at"]) - ts(rb["at"] or ra["at"]) if rb.get("at") else None
    calls = float(ra["calls"]) - float(rb["calls"])
    wal = float(ra["wal_bytes"] or 0) - float(rb["wal_bytes"] or 0)
    row = [eng, f"{secs:.1f}" if secs else "-", f"{calls:.0f}", f"{calls / secs:.2f}" if secs else "-", f"{wal:.0f}", f"{wal / secs:.0f}" if secs else "-"]
    if jobs:
        row += [f"{jobs:.0f}", f"{calls / jobs:.2f}", f"{wal / jobs:.0f}"] if eng != "other" else [f"{jobs:.0f}", "-", "-"]
    print("\t".join(row))
