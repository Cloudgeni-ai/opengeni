#!/usr/bin/env python3
"""Side-by-side load-level table for the DBOS head-to-head (soak/h2h.sh).

   metrics/h2h-table.py <results-dir> <prefixA> <prefixB> [levels...]   (default 1 2 3 5)

For each level <prefix>-<n>x-mt present: turns and throughput, lost (turns
not terminal) and doubled turns (completed twice, double starts seen by the
client), message → turn start, stop → attempt quiesced, wait-timer lateness and
schedule runAt → fired p50/p95/p99, Azure Monitor Postgres CPU, memory,
connections and TPS, and pg_stat rates (statements/s, rows written/s, WAL
bytes/s) from the level's SQL snapshots."""
import csv, json, os, subprocess, sys

root, pa, pb = sys.argv[1:4]
levels = sys.argv[4:] or ["1", "2", "3", "5"]
here = os.path.dirname(os.path.abspath(__file__))


def tsv(path):
    if not os.path.exists(path):
        return []
    with open(path) as f:
        return list(csv.DictReader(f, delimiter="\t"))


def ppp(o):
    if not o or not o.get("n"):
        return "–"
    return f"{o['p50']:.0f} / {o['p95']:.0f} / {o['p99']:.0f}"


def level(d):
    if not os.path.exists(os.path.join(d, "summary.json")):
        return None
    s = json.load(open(os.path.join(d, "summary.json")))
    acc = (tsv(os.path.join(d, "accounting.tsv")) or [{}])[0]
    az = {r["metric"]: r for r in tsv(os.path.join(d, "azure-pg-summary.tsv"))}
    rates = subprocess.run([sys.executable, os.path.join(here, "sql-rates.py"), d], capture_output=True, text=True).stdout.splitlines()
    rt = dict(zip(rates[0].split("\t"), rates[1].split("\t"))) if len(rates) > 1 else {}
    a = lambda m, k: az.get(m, {}).get(k, "–")
    return {
        "sessions": s.get("sessions"),
        "turns (client)": s["turns"]["total"],
        "turns/s": f"{s.get('throughputTurnsPerS', 0):.2f}",
        "timeouts (client)": s["turns"]["byOutcome"].get("timeout", 0),
        "API / stream errors": f"{s.get('apiErrors', 0)} / {s.get('streamErrors', 0)}",
        "lost turns (not terminal, DB)": acc.get("turns_not_terminal", "–"),
        "messages without turn (DB)": acc.get("messages_without_turn", "–"),
        "doubled turns (completed twice, DB)": acc.get("turns_completed_twice", "–"),
        "double starts seen by client": s["turns"].get("doubleStarts", 0),
        "message → turn start ms p50/p95/p99": ppp(s.get("messageToTurnStartMs")),
        "stop → attempt quiesced ms": ppp((s.get("cancelToStopMs") or {}).get("serverStop")),
        "wait timer lateness ms": ppp((s.get("timerLatenessMs") or {}).get("waitTimerFired")),
        "schedule runAt → fired ms": ppp((s.get("scheduledTaskFireDelayMs") or {}).get("fired")),
        "PG CPU % avg / max": f"{a('cpu_percent', 'avg_of_avg')} / {a('cpu_percent', 'max_of_max')}",
        "PG memory % max": a("memory_percent", "max_of_max"),
        "PG connections avg / max": f"{a('active_connections', 'avg_of_avg')} / {a('active_connections', 'max_of_max')}",
        "PG TPS avg / max (Azure)": f"{a('tps', 'avg_of_avg')} / {a('tps', 'max_of_max')}",
        "commits/s (opengeni)": rt.get("commits_per_s", "–"),
        "statements/s (opengeni)": rt.get("statements_per_s", "–"),
        "rows written/s (opengeni)": rt.get("rows_written_per_s", "–"),
        "WAL bytes/s (server)": rt.get("wal_bytes_per_s", "–"),
    }


rows = []
for n in levels:
    la, lb = level(os.path.join(root, f"{pa}-{n}x-mt")), level(os.path.join(root, f"{pb}-{n}x-mt"))
    if not la and not lb:
        continue
    rows.append((n, la or {}, lb or {}))
if not rows:
    sys.exit("no levels found")
keys = list((rows[0][1] or rows[0][2]).keys())
print("| metric | " + " | ".join(f"{n}x A | {n}x B" for n, _, _ in rows) + " |")
print("|---|" + "---|---|" * len(rows))
for k in keys:
    print(f"| {k} | " + " | ".join(f"{la.get(k, '–')} | {lb.get(k, '–')}" for _, la, lb in rows) + " |")
