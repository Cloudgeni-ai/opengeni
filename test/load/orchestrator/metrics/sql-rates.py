#!/usr/bin/env python3
"""Postgres work rates between two SQL snapshots (metrics/collect.sh snapshot).

   metrics/sql-rates.py <dir> [before-label] [after-label]   (default before / after)

Prints one TSV row (header first) for the application database `opengeni`:
seconds between the snapshots, statements/s and statement rows/s (sum over
pg_stat_statements for the database), commits/s, rows written/s (inserted +
updated + deleted, pg_stat_database), WAL bytes/s and records/s (server-wide
pg_stat_wal: includes the other databases on the server), and the client
connections at the after snapshot by application name for `opengeni`."""
import csv, os, sys
from datetime import datetime

d = sys.argv[1]
b_label = sys.argv[2] if len(sys.argv) > 2 else "before"
a_label = sys.argv[3] if len(sys.argv) > 3 else "after"


def rows(label, name):
    p = os.path.join(d, f"sql-{label}", name)
    if not os.path.exists(p):
        return []
    with open(p) as f:
        return list(csv.DictReader(f, delimiter="\t"))


def ts(s):
    s = s.strip().replace(" ", "T")
    if s.endswith("+00"):
        s = s[:-3] + "+00:00"
    return datetime.fromisoformat(s).timestamp()


def one(label, name, db=None):
    for r in rows(label, name):
        if db is None or r.get("datname") == db:
            return r
    return None


out = {}
sb, sa = one(b_label, "opengeni-statements-total.tsv"), one(a_label, "opengeni-statements-total.tsv")
db_b, db_a = one(b_label, "databases.tsv", "opengeni"), one(a_label, "databases.tsv", "opengeni")
wb, wa = one(b_label, "wal.tsv"), one(a_label, "wal.tsv")
secs = None
if sb and sa:
    secs = ts(sa["at"]) - ts(sb["at"])
    out["statements_per_s"] = (float(sa["calls"]) - float(sb["calls"])) / secs
    out["statement_rows_per_s"] = (float(sa["rows"]) - float(sb["rows"])) / secs
if db_b and db_a:
    s2 = ts(db_a["at"]) - ts(db_b["at"])
    secs = secs or s2
    out["commits_per_s"] = (float(db_a["xact_commit"]) - float(db_b["xact_commit"])) / s2
    out["rollbacks_per_s"] = (float(db_a["xact_rollback"]) - float(db_b["xact_rollback"])) / s2
    w = sum(float(db_a[k]) - float(db_b[k]) for k in ("tup_inserted", "tup_updated", "tup_deleted"))
    out["rows_written_per_s"] = w / s2
if wb and wa:
    s3 = ts(wa["at"]) - ts(wb["at"])
    out["wal_bytes_per_s"] = (float(wa["wal_bytes"]) - float(wb["wal_bytes"])) / s3
    out["wal_records_per_s"] = (float(wa["wal_records"]) - float(wb["wal_records"])) / s3
conns = {}
for r in rows(a_label, "connections.tsv"):
    if r.get("datname") == "opengeni":
        conns[r["application_name"]] = conns.get(r["application_name"], 0) + int(r["count"])
keys = ["seconds", "statements_per_s", "statement_rows_per_s", "commits_per_s", "rollbacks_per_s",
        "rows_written_per_s", "wal_bytes_per_s", "wal_records_per_s", "opengeni_connections", "by_application"]
out["seconds"] = secs
out["opengeni_connections"] = sum(conns.values())
out["by_application"] = ",".join(f"{k}={v}" for k, v in sorted(conns.items(), key=lambda x: -x[1]))
print("\t".join(keys))
print("\t".join("" if out.get(k) is None else (f"{out[k]:.1f}" if isinstance(out[k], float) else str(out[k])) for k in keys))
