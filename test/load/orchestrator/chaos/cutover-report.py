#!/usr/bin/env python3
"""Per-phase report for chaos/cutover.sh.

    chaos/cutover-report.py <result dir>      (uses psql through the tools pod)

Phases come from phases.tsv. For each phase window: turns started and their
outcomes, lost (no terminal state) and duplicated turns (DB), API 5xx/timeouts
seen by the load generator, scheduled-task runs per nominal fire time
(missed / doubled), background-job completions (pg-boss jobs by name, and
Temporal workflows closed per type from visibility), owner engine of turns.
"""
import json
import os
import subprocess
import sys
from datetime import datetime, timezone

out = sys.argv[1]
here = os.path.dirname(os.path.abspath(__file__))
env = dict(l.split("=", 1) for l in open(os.path.join(out, "run.env")).read().split() if "=" in l)
run_id = env["run_id"]


def psql(db, sql):
    cmd = ["kubectl", "-n", os.environ.get("LOADTEST_NAMESPACE", "opengeni-loadtest"), "exec", "-i", "loadtest-tools", "--",
           "psql", "-d", db, "-X", "-q", "-A", "-F", "\t", "-P", "footer=off", "-c", sql]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        return []
    lines = r.stdout.splitlines()
    if not lines:
        return []
    head = lines[0].split("\t")
    return [dict(zip(head, l.split("\t"))) for l in lines[1:]]


def ts(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()


phases = [l.rstrip("\n").split("\t") for l in open(os.path.join(out, "phases.tsv")) if l.strip()]
# A resumed rehearsal (RESUME_FROM) records its first phase again: keep the first record of each id.
_seen = set()
phases = [p for p in phases if not (p[0] in _seen or _seen.add(p[0]))]
windows = []
for i, (pid, label, at) in enumerate(phases):
    end = ts(phases[i + 1][2]) if i + 1 < len(phases) else ts(at) + 3600
    windows.append((pid, label, ts(at), end))


def phase_of(t):
    for pid, _, a, b in windows:
        if a <= t < b:
            return pid
    return "after" if windows and t >= windows[-1][3] else "before"


P = print
P(f"## Cutover rehearsal {env['name']} (image {env.get('image_tag')})\n")
P("| Phase | What | Started (UTC) |")
P("|---|---|---|")
for pid, label, a, _ in windows:
    P(f"| {pid} | {label} | {datetime.fromtimestamp(a, timezone.utc).strftime('%H:%M:%S')} |")

# Rollouts and drain check
try:
    ro = [l.split("\t") for l in open(os.path.join(out, "rollouts.tsv")).read().splitlines() if l]
    P("\nRollouts (helm upgrade --wait, every workload rolls): " + "; ".join(f"{b}/{d} {int(e) - int(s)} s" for b, d, s, e in ro))
except FileNotFoundError:
    pass
drain = [l.split("\t") for l in open(os.path.join(out, "drain.tsv")).read().splitlines()[1:] if l]
if drain:
    P(f"\nDrain check samples: {len(drain)}; first: `{' '.join(drain[0][1:])}`; last: `{' '.join(drain[-1][1:])}`")

# Turns per phase (by the turn's creation time)
turns = psql("opengeni", f"""
  select extract(epoch from t.created_at) created, t.status,
         (select count(*) from session_turn_attempts a where a.turn_id = t.id) attempts,
         (select string_agg(distinct case when a.temporal_workflow_run_id like 'pg:%' then 'postgres' else 'temporal' end, '+')
            from session_turn_attempts a where a.turn_id = t.id) engine,
         (select count(*) from session_events e where e.turn_id = t.id and e.type = 'turn.completed') completions
  from session_turns t join sessions s on s.id = t.session_id
  where s.metadata->>'loadRun' = '{run_id}'""")
loadgen = []
for f in sorted(os.listdir(out)):
    if f.startswith("loadgen.") and f.endswith(".ndjson"):
        for line in open(os.path.join(out, f)):
            try:
                loadgen.append(json.loads(line))
            except ValueError:
                pass
stats = {}
for t in turns:
    p = phase_of(float(t["created"]))
    s = stats.setdefault(p, dict(turns=0, completed=0, failed=0, open=0, retried=0, doubled=0, temporal=0, postgres=0, mixed=0))
    s["turns"] += 1
    st = t["status"]
    s["completed" if st == "completed" else "failed" if st == "failed" else "open" if st not in ("cancelled", "superseded", "withdrawn_for_edit") else "completed"] += 1
    s["retried"] += int(t["attempts"]) > 1
    s["doubled"] += int(t["completions"]) > 1
    eng = t["engine"] or ""
    s["mixed" if "+" in eng else eng if eng in ("temporal", "postgres") else "mixed"] += 1
errs = {}
for r in loadgen:
    if r.get("k") == "error":
        p = phase_of(r["at"] / 1000)
        errs.setdefault(p, {}).setdefault(f"{r.get('where')}:{r.get('status')}", 0)
        errs[p][f"{r.get('where')}:{r.get('status')}"] += 1
P("\nTurns by phase (by creation time; DB):\n")
P("| Phase | turns | completed | failed | not terminal (lost) | completed twice | retried attempts | ran on temporal / postgres / both | client errors |")
P("|---|---|---|---|---|---|---|---|---|")
for pid, *_ in windows:
    s = stats.get(pid, {})
    P(f"| {pid} | {s.get('turns', 0)} | {s.get('completed', 0)} | {s.get('failed', 0)} | {s.get('open', 0)} | {s.get('doubled', 0)} | {s.get('retried', 0)} | "
      f"{s.get('temporal', 0)} / {s.get('postgres', 0)} / {s.get('mixed', 0)} | {json.dumps(errs.get(pid, {})) if errs.get(pid) else 0} |")

# Scheduled task runs per nominal fire time
tasks = [r for r in loadgen if r.get("k") == "interval_task"]
if tasks:
    ids = ",".join(f"'{t['taskId']}'" for t in tasks)
    # scheduled_task_runs.scheduled_at is NULL for interval fires on both backends; the
    # producer key ends with the nominal time (`<schedule id>-workflow-<RFC 3339 nominal>`),
    # the same idempotency key both engines use, so it identifies the nominal fire exactly.
    runs = psql("opengeni", f"""select task_id, extract(epoch from coalesce(scheduled_at,
                                  (substring(producer_key from '-workflow-([0-9TZ:-]+)$'))::timestamptz)) nominal,
                                  extract(epoch from fired_at) fired, status
                                from scheduled_task_runs where task_id in ({ids}) and trigger_type <> 'manual'""")
    every = tasks[0]["everySeconds"]
    start = tasks[0]["startAt"] / 1000
    end_at = windows[-1][2] if windows else start
    per = {}
    unmatched = 0
    for r in runs:
        if not r["nominal"]:
            unmatched += 1
            continue
        per.setdefault((r["task_id"], round(float(r["nominal"]))), []).append(r)
    sched = {}
    for t in tasks:
        n = start
        while n + every <= end_at:
            p = phase_of(n)
            s = sched.setdefault(p, dict(nominal=0, fired=0, missed=0, doubled=0, delays=[]))
            s["nominal"] += 1
            got = per.get((t["taskId"], round(n)), [])
            if not got:
                s["missed"] += 1
            else:
                s["fired"] += 1
                s["doubled"] += len(got) > 1
                s["delays"].append((float(got[0]["fired"]) - n) * 1000)
            n += every
    P(f"\nScheduled tasks: {len(tasks)} tasks every {every} s; runs per nominal fire time (DB `scheduled_task_runs`, "
      "nominal time from the producer key; fire delay = `fired_at` - nominal; phase = phase at the nominal time):\n")
    P("| Phase | nominal fires | fired | missed | doubled | fire delay p50 / p95 / p99 / max ms |")
    P("|---|---|---|---|---|---|")
    for pid, *_ in windows:
        s = sched.get(pid)
        if not s:
            continue
        d = sorted(s["delays"])
        q = lambda f: round(d[min(len(d) - 1, int(f * len(d)))]) if d else "–"
        P(f"| {pid} | {s['nominal']} | {s['fired']} | {s['missed']} | {s['doubled']} | {q(0.5)} / {q(0.95)} / {q(0.99)} / {round(d[-1]) if d else '–'} |")
    if unmatched:
        P(f"\nRuns without a nominal time: {unmatched}")
    extra = [k for k in per if k[1] < start - 1]
    if extra:
        P(f"\nRuns before the first nominal time: {len(extra)}")

# Background jobs: pg-boss completions per phase and name; Temporal closes from visibility
jobs = psql("opengeni", """select name, state, extract(epoch from coalesce(completed_on, created_on)) at from opengeni_jobs.job
                           where created_on > now() - interval '1 day'""")
jstats = {}
for j in jobs:
    p = phase_of(float(j["at"]))
    key = (p, j["name"])
    jstats.setdefault(key, {}).setdefault(j["state"], 0)
    jstats[key][j["state"]] += 1
vis = psql("temporal_visibility", f"""select workflow_type_name, status, extract(epoch from close_time) at from executions_visibility
                                       where close_time > to_timestamp({windows[0][2] if windows else 0}) and workflow_type_name <> 'sessionWorkflow'""")
for v in vis:
    p = phase_of(float(v["at"]))
    key = (p, "temporal:" + v["workflow_type_name"])
    jstats.setdefault(key, {}).setdefault(f"status{v['status']}", 0)
    jstats[key][f"status{v['status']}"] += 1
if jstats:
    P("\nBackground jobs by phase (pg-boss `opengeni_jobs.job` states; Temporal closed workflows by status code, 2 = completed):\n")
    P("| Phase | queue / workflow | states |")
    P("|---|---|---|")
    for (p, name), st in sorted(jstats.items()):
        P(f"| {p} | {name} | {', '.join(f'{k}={v}' for k, v in sorted(st.items()))} |")

# Readiness / restarts. Events are cumulative across snapshots (and each event carries a
# count), so attribute each occurrence to the phase of its last timestamp and keep the
# highest count seen per event across snapshots.
try:
    occ = {}
    for f in sorted(os.listdir(out)):
        if f.startswith("events-") and f.endswith(".json"):
            items = json.load(open(os.path.join(out, f))).get("items", [])
            for e in items:
                if e.get("reason") not in ("Unhealthy", "BackOff", "Failed", "FailedScheduling", "Killing") or e.get("involvedObject", {}).get("namespace") != "opengeni":
                    continue
                uid = e.get("metadata", {}).get("uid") or e.get("metadata", {}).get("name")
                first = e.get("firstTimestamp") or e.get("eventTime") or e.get("metadata", {}).get("creationTimestamp")
                last = e.get("lastTimestamp") or e.get("eventTime") or first
                prev = occ.get(uid)
                cnt = e.get("count") or (e.get("series") or {}).get("count") or 1
                if not prev or cnt > prev["count"]:
                    occ[uid] = dict(reason=e["reason"], obj=e["involvedObject"]["name"].rsplit("-", 2)[0], first=first, last=last,
                                    count=cnt, msg=(e.get("message") or "")[:120])
    if occ:
        P("\nPod warnings in namespace `opengeni` (Kubernetes events; first/last seen; `Killing` is the normal rollout stop):\n")
        P("| Phase (first seen) | Phase (last seen) | reason | workload | count | message |")
        P("|---|---|---|---|---|---|")
        for o in sorted(occ.values(), key=lambda o: o["first"] or ""):
            pf = phase_of(ts(o["first"])) if o["first"] else "?"
            pl = phase_of(ts(o["last"])) if o["last"] else "?"
            if o["reason"] == "Killing":
                continue
            P(f"| {pf} | {pl} | {o['reason']} | {o['obj']} | {o['count']} | {o['msg'].replace('|', '/')} |")
        kills = {}
        for o in occ.values():
            if o["reason"] == "Killing" and o["first"]:
                kills.setdefault(phase_of(ts(o["first"])), 0)
                kills[phase_of(ts(o["first"]))] += 1
        if kills:
            P("\nPods stopped by rollouts per phase: " + ", ".join(f"{k}={v}" for k, v in sorted(kills.items())))
except Exception as exc:  # noqa: BLE001
    P(f"\n(events unreadable: {exc})")
