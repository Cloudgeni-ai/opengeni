#!/usr/bin/env python3
"""Side-by-side Markdown table of several load levels (for example a Temporal
level next to the same level in Postgres mode).

    metrics/compare.py $HARNESS_STATE_DIR/results/T-1x-mt $HARNESS_STATE_DIR/results/P-1x-mt ...

Cells are "p50 / p95 / p99" in ms unless the row says otherwise. Reads
summary.json, stages.json, accounting.tsv, azure-pg-summary.tsv,
prom-summary.tsv and waits.tsv written by level-collect.sh.
"""
import json
import os
import sys


def load(d, name):
    try:
        return json.load(open(os.path.join(d, name)))
    except Exception:
        return {}


def tsv(d, name):
    try:
        lines = open(os.path.join(d, name)).read().splitlines()
    except Exception:
        return []
    if not lines:
        return []
    head = lines[0].split("\t")
    return [dict(zip(head, line.split("\t"))) for line in lines[1:] if line.strip()]


def pct(s):
    if not s or not s.get("n"):
        return "–"
    return f"{s['p50']} / {s['p95']} / {s['p99']}"


def pgstage(c, name):
    q = c["pgst"].get(name)
    if not q:
        return None
    return f"{q.get('0.5', '–')} / {q.get('0.95', '–')} / {q.get('0.99', '–')}"


def wal_rate(d):
    """WAL MB/s and records/s between sql-before and sql-after (server-wide)."""
    from datetime import datetime
    a, b = tsv(os.path.join(d, "sql-before"), "wal.tsv"), tsv(os.path.join(d, "sql-after"), "wal.tsv")
    if not a or not b:
        return None
    t = lambda r: datetime.fromisoformat(r["at"].split("+")[0].replace(" ", "T") + "+00:00").timestamp()
    dt = t(b[0]) - t(a[0])
    if dt <= 0:
        return None
    mb = (int(b[0]["wal_bytes"]) - int(a[0]["wal_bytes"])) / dt / 1e6
    rec = (int(b[0]["wal_records"]) - int(a[0]["wal_records"])) / dt
    return f"{mb:.2f} ({rec:.0f})"


def get(obj, *path):
    for p in path:
        if not isinstance(obj, dict):
            return None
        obj = obj.get(p)
    return obj


dirs = sys.argv[1:]
if not dirs:
    sys.exit(__doc__)
cols = []
for d in dirs:
    s, st, lvl = load(d, "summary.json"), load(d, "stages.json"), load(d, "level.json")
    acc = (tsv(d, "accounting.tsv") or [{}])[0]
    az = {r["metric"]: r for r in tsv(d, "azure-pg-summary.tsv")}
    prom = {(r["query"], r["series"]): r for r in tsv(d, "prom-summary.tsv")}
    waits = tsv(d, "waits.tsv")
    samples = len({w["at"] for w in waits}) or 1
    notify = [int(w["count"]) for w in waits if w["wait_event"] == "notify_commit_queue"]
    lockobj = [int(w["count"]) for w in waits if w["wait_event"] == "object"]
    pgst = {}
    for r in tsv(d, "orchestrator-stages.tsv"):
        try:
            pgst.setdefault(r["stage"], {})[r["quantile"]] = round(float(r["seconds"]) * 1000)
        except ValueError:
            pass
    cols.append(dict(d=d, s=s, st=st, lvl=lvl, acc=acc, az=az, prom=prom, notify=notify, lockobj=lockobj, samples=samples, pgst=pgst))

rows = []


def row(label, fn):
    vals = []
    for c in cols:
        try:
            v = fn(c)
        except Exception:
            v = None
        vals.append("–" if v in (None, "") else str(v))
    rows.append(f"| {label} | " + " | ".join(vals) + " |")


def az(c, m, k="avg_of_avg"):
    r = c["az"].get(m)
    return None if not r else f"{r['avg_of_avg']} / {r['max_of_max']}"


def comp(c, q, comp_name):
    r = c["prom"].get((q, comp_name))
    if not r:
        return None
    f = 1 if q.startswith("cpu") else 1 / 2**30
    return f"{float(r['avg']) * f:.2f} / {float(r['max']) * f:.2f}"


print("| Metric | " + " | ".join(os.path.basename(c["d"].rstrip("/")) for c in cols) + " |")
print("|---|" + "---|" * len(cols))
row("Orchestrator", lambda c: c["lvl"].get("orchestrator"))
row("Sessions (concurrent)", lambda c: c["s"].get("sessions"))
row("Turn workers", lambda c: c["lvl"].get("turnReplicas"))
row("Turns observed (outcomes)", lambda c: f"{get(c['s'], 'turns', 'total')} {json.dumps(get(c['s'], 'turns', 'byOutcome'))}")
row("Throughput, turns/s", lambda c: c["s"].get("throughputTurnsPerS"))
row("DB: turns completed per second of run", lambda c: f"{int(c['acc']['turns']) / c['s']['durationS']:.2f}")
row("API errors (5xx/429/timeouts)", lambda c: c["s"].get("apiErrors"))
row("API send_message", lambda c: pct(get(c["s"], "apiLatencyMs", "send_message")))
row("API create_session", lambda c: pct(get(c["s"], "apiLatencyMs", "create_session")))
row("API pause (control)", lambda c: pct(get(c["s"], "apiLatencyMs", "control_pause")))
row("Message accepted → turn.started (dispatch, stages 2–5)", lambda c: pct(c["s"].get("messageToTurnStartMs")))
row("Client send → turn.started received", lambda c: pct(c["s"].get("clientSendToTurnStartedRecvMs")))
row("Stage 1: client send → message accepted (API)", lambda c: pct(c["s"].get("stage1_clientSendToAcceptedMs")))
row("Stage 2 (wake latency): accepted → wake recorded in session loop", lambda c: pct(get(c["st"], "cumulativeFromAcceptedMs", "signal")))
row("Stage 3a: accepted → loop task running", lambda c: pct(get(c["st"], "cumulativeFromAcceptedMs", "loopTaskStarted")))
row("Stage 3b: accepted → loop found the work", lambda c: pct(get(c["st"], "cumulativeFromAcceptedMs", "workFound")))
row("Stage 4: accepted → turn dispatched to turn worker", lambda c: pct(get(c["st"], "cumulativeFromAcceptedMs", "turnDispatched")))
row("Stage 5a: accepted → turn worker picked it up", lambda c: pct(get(c["st"], "cumulativeFromAcceptedMs", "turnWorkerStarted")))
row("Stage 5b: accepted → turn.started (claimed)", lambda c: pct(get(c["st"], "cumulativeFromAcceptedMs", "turnStartedEvent")))
row("Stage 7: accepted → first model request (history sample)", lambda c: pct(get(c["st"], "cumulativeFromAcceptedMs", "modelRequest")))
row("Stage 7→8: first model request → first delta at client (incl. 1000 ms fake TTFB)", lambda c: pct(c["s"].get("stage7to8_modelRequestToFirstDeltaRecvMs")))
row("Postgres engine: wake_to_loop (metric)", lambda c: pgstage(c, "wake_to_loop"))
row("Postgres engine: loop_to_dispatch (metric)", lambda c: pgstage(c, "loop_to_dispatch"))
row("Postgres engine: dispatch_to_start (metric)", lambda c: pgstage(c, "dispatch_to_start"))
row("Postgres engine: timer_lateness (metric)", lambda c: pgstage(c, "timer_lateness"))
row("Postgres engine: cancel_to_stop (metric)", lambda c: pgstage(c, "cancel_to_stop"))
row("Postgres engine: takeover (metric)", lambda c: pgstage(c, "takeover"))
row("turn.started → first model request (stages 6–7)", lambda c: pct(c["s"].get("stage5to7_turnStartedToModelRequestMs")))
row("Time to first streamed event (client send → first delta)", lambda c: pct(c["s"].get("timeToFirstStreamedEventMs")))
row("Timer lateness: wait_for_input fired", lambda c: pct(get(c["s"], "timerLatenessMs", "waitTimerFired")))
row("Timer lateness: next turn started", lambda c: pct(get(c["s"], "timerLatenessMs", "waitTimerNextTurnStarted")))
row("Human-input expiry lateness", lambda c: pct(get(c["s"], "timerLatenessMs", "humanInputExpired")))
row("Cancel (pause) → attempt stopped", lambda c: pct(get(c["s"], "cancelToStopMs", "serverStop")))
row("Scheduled task runAt → fired", lambda c: pct(get(c["s"], "scheduledTaskFireDelayMs", "fired")))
row("Scheduled task runAt → turn.started", lambda c: pct(get(c["s"], "scheduledTaskFireDelayMs", "turnStarted")))
row("DB: messages without a turn / double turns", lambda c: f"{c['acc'].get('messages_without_turn', '?')} / {c['acc'].get('messages_with_multiple_turns', '?')}")
row("DB: turns completed twice / retried attempts", lambda c: f"{c['acc'].get('turns_completed_twice', '?')} / {c['acc'].get('turns_with_retried_attempts', '?')}")
row("Postgres CPU % (avg / max)", lambda c: az(c, "cpu_percent"))
row("Postgres memory % (avg / max)", lambda c: az(c, "memory_percent"))
row("Postgres IOPS (avg / max)", lambda c: az(c, "iops"))
row("Postgres disk IOPS consumed % (avg / max)", lambda c: az(c, "disk_iops_consumed_percentage"))
row("Postgres connections (avg / max)", lambda c: az(c, "active_connections"))
row("Postgres tps (max)", lambda c: (c["az"].get("tps") or {}).get("max_of_max"))
row("WAL written, MB/s over the run (records/s)", lambda c: wal_rate(c["d"]))
row("Commits queued on NOTIFY lock (mean / max per sample)", lambda c: f"{sum(c['notify']) / c['samples']:.0f} / {max(c['notify'])}" if c["notify"] else None)
row("Sessions waiting on Lock:object (mean / max per sample)", lambda c: f"{sum(c['lockobj']) / c['samples']:.0f} / {max(c['lockobj'])}" if c["lockobj"] else None)
row("API CPU cores (avg / max)", lambda c: comp(c, "cpu_cores_by_component", "opengeni-api"))
row("API memory GiB (avg / max)", lambda c: comp(c, "memory_bytes_by_component", "opengeni-api"))
row("Turn workers CPU cores (avg / max)", lambda c: comp(c, "cpu_cores_by_component", "opengeni-worker-turns"))
row("Turn workers memory GiB (avg / max)", lambda c: comp(c, "memory_bytes_by_component", "opengeni-worker-turns"))
row("Control worker CPU cores (avg / max)", lambda c: comp(c, "cpu_cores_by_component", "opengeni-worker-control"))
row("Temporal history CPU cores (avg / max)", lambda c: comp(c, "cpu_cores_by_component", "opengeni-temporal-history"))
row("Temporal frontend CPU cores (avg / max)", lambda c: comp(c, "cpu_cores_by_component", "opengeni-temporal-frontend"))
print("\n".join(rows))
