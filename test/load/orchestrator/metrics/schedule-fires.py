#!/usr/bin/env python3
"""Scheduled-task fire delay, split into its parts, from the database.

    metrics/schedule-fires.py <result dir>     (psql through the tools pod)

Tasks come from the load generator's NDJSON in the result directory
(`once_task` and `interval_task` records). For every fire:

- nominal time: the once task's runAt, or the interval fire's nominal time from
  the run's producer key (`...-workflow-<RFC 3339 nominal>`, both engines);
- `scheduled_task_runs.fired_at` (both engines);
- on the Postgres engine, the pg-boss jobs of the fire workflow
  (`opengeni_jobs.job`, data.workflowType = scheduledTaskFireWorkflow, matched
  on data.workflowId = scheduled-task-<task>-workflow-<nominal>): step
  `reserve` (created by the schedule tick, then reserves a start-pacing slot)
  and step `dispatch` (start_after = the pacing slot, records the run).

Columns (ms, p50 / p95 / p99 / max):
- nominal → fire enqueued: the tick's lateness (reserve job created_on);
- nominal → fire job start: reserve job started_on, the orchestrator's whole
  share before the product's own work;
- start pacing: dispatch start_after − reserve completed_on (the product's
  per-organization pacing, not the orchestrator);
- dispatch lane lateness: dispatch started_on − start_after;
- orchestrator delay: (nominal → dispatch start) − start pacing;
- nominal → fired_at: what a user sees in the run list.
Missed = nominal fire without a run; doubled = more than one run. With
phases.tsv (cutover) fires are grouped by the phase at their nominal time.
"""
import glob
import json
import os
import subprocess
import sys
from datetime import datetime, timezone

out = sys.argv[1]


def psql(sql):
    cmd = ["kubectl", "-n", os.environ.get("LOADTEST_NAMESPACE", "opengeni-loadtest"), "exec", "-i", "loadtest-tools", "--",
           "psql", "-d", "opengeni", "-X", "-q", "-A", "-F", "\t", "-P", "footer=off", "-c", sql]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        sys.stderr.write(r.stderr)
        return []
    lines = r.stdout.splitlines()
    if not lines:
        return []
    head = lines[0].split("\t")
    return [dict(zip(head, l.split("\t"))) for l in lines[1:]]


def pct(v):
    v = sorted(x for x in v if x is not None)
    if not v:
        return "–"
    q = lambda p: v[min(len(v) - 1, max(0, -(-int(p * len(v) * 1000) // 1000) - 1))]
    return f"{q(0.5):.0f} / {q(0.95):.0f} / {q(0.99):.0f} / {v[-1]:.0f}"


def f(x):
    return float(x) if x not in (None, "") else None


recs = []
for p in sorted(glob.glob(os.path.join(out, "loadgen.*.ndjson"))):
    for line in open(p):
        if '"once_task"' in line or '"interval_task"' in line:
            recs.append(json.loads(line))
once = {r["taskId"]: r for r in recs if r["k"] == "once_task"}
every = {r["taskId"]: r for r in recs if r["k"] == "interval_task"}
if not once and not every:
    print("No scheduled tasks in this run.")
    sys.exit(0)
ids = ",".join(f"'{t}'" for t in list(once) + list(every))

runs = psql(f"""select task_id, extract(epoch from coalesce(scheduled_at,
                 (substring(producer_key from '-workflow-([0-9TZ:-]+)$'))::timestamptz)) nominal,
                 extract(epoch from fired_at) fired, status
               from scheduled_task_runs where task_id in ({ids}) and trigger_type <> 'manual'""")
jobs = psql(f"""select data->'input'->>'taskId' task_id, data->>'step' step,
                 extract(epoch from (substring(data->>'workflowId' from '-workflow-([0-9TZ:-]+)$'))::timestamptz) nominal,
                 extract(epoch from created_on) created, extract(epoch from start_after) start_after,
                 extract(epoch from started_on) started, extract(epoch from completed_on) completed, state
               from opengeni_jobs.job
               where data->>'workflowType' = 'scheduledTaskFireWorkflow' and data->'input'->>'taskId' in ({ids})""") \
    if psql("select to_regclass('opengeni_jobs.job') is not null ok")[0:1] == [{"ok": "t"}] else []

phases = []
pt = os.path.join(out, "phases.tsv")
if os.path.exists(pt):
    for line in open(pt):
        pid, label, at = line.rstrip("\n").split("\t")
        phases.append((pid, datetime.fromisoformat(at.replace("Z", "+00:00")).timestamp()))


def phase_of(t):
    p = "-"
    for pid, at in phases:
        if at <= t:
            p = pid
    return p


per_run = {}
for r in runs:
    if r["nominal"]:
        per_run.setdefault((r["task_id"], round(float(r["nominal"]))), []).append(r)
per_job = {}
for j in jobs:
    if j["nominal"]:
        per_job.setdefault((j["task_id"], round(float(j["nominal"]))), {})[j["step"]] = j

end_at = max([f(r["fired"]) or 0 for r in runs] + [0])


def nominals():
    for tid, t in once.items():
        yield "one-shot", tid, round(t["runAt"] / 1000)
    for tid, t in every.items():
        n = t["startAt"] / 1000
        while n <= end_at:
            yield f"every {t['everySeconds']} s", tid, round(n)
            n += t["everySeconds"]


groups = {}
for kind, tid, n in nominals():
    g = groups.setdefault((kind, phase_of(n)), dict(nominal=0, missed=0, doubled=0, pg=0, paced=0,
                                                      enq=[], start=[], pacing=[], lane=[], orch=[], fired=[]))
    got = per_run.get((tid, n), [])
    g["nominal"] += 1
    if not got:
        g["missed"] += 1
        continue
    g["doubled"] += len(got) > 1
    g["fired"].append((f(got[0]["fired"]) - n) * 1000)
    js = per_job.get((tid, n), {})
    res, dis = js.get("reserve"), js.get("dispatch")
    if res and f(res["started"]):
        g["pg"] += 1
        g["enq"].append((f(res["created"]) - n) * 1000)
        g["start"].append((f(res["started"]) - n) * 1000)
        if dis and f(dis["started"]) and f(res["completed"]):
            pacing = max(0.0, f(dis["start_after"]) - f(res["completed"])) * 1000
            g["paced"] += pacing > 50
            g["pacing"].append(pacing)
            g["lane"].append(max(0.0, f(dis["started"]) - f(dis["start_after"])) * 1000)
            g["orch"].append((f(dis["started"]) - n) * 1000 - pacing)

print("| Schedule | phase | nominal fires | missed | doubled | via Postgres jobs | paced (> 50 ms) | "
      "nominal → fire enqueued | nominal → fire job start | start pacing | dispatch lane lateness | "
      "orchestrator delay (excl. pacing) | nominal → fired_at |")
print("|---|---|---|---|---|---|---|---|---|---|---|---|---|")
for (kind, ph), g in sorted(groups.items()):
    print(f"| {kind} | {ph} | {g['nominal']} | {g['missed']} | {g['doubled']} | {g['pg']} | {g['paced']} | "
          f"{pct(g['enq'])} | {pct(g['start'])} | {pct(g['pacing'])} | {pct(g['lane'])} | {pct(g['orch'])} | {pct(g['fired'])} |")
print("\nCells are p50 / p95 / p99 / max ms. Fires still due after the last recorded run are not counted.")
