#!/usr/bin/env python3
"""Stage breakdown of message → turn start from Temporal workflow history.

    temporal-stages.py [--samples 40] loadgen.*.ndjson > stages.json

For a deterministic sample of completed turns (non-create, i.e. follow-up
messages on an existing session) it reads the session workflow history through
the temporal CLI in the loadtest temporal-cli pod and derives, relative to the
server time the API accepted the message (user.message occurredAt):

  stage 2  wake reaches session loop  = signal (queueChanged) recorded / run started
  stage 3  loop picks up the work      = first workflow task started after the signal
           (work found)                = peekSessionWork completed
  stage 4  turn dispatched             = runAgentTurn activity scheduled
  stage 5  turn worker starts          = runAgentTurn activity started (worker poll)
           turn.started event          = product event (claim done), from the loadgen record

Times come from three clocks (API/Postgres, Temporal server, client) that are
NTP synced inside one region; expect a few ms of skew.
"""
import argparse, json, os, subprocess, sys
from datetime import datetime

NS = os.environ.get("LOADTEST_NAMESPACE", "opengeni-loadtest")
POD = os.environ.get("TEMPORAL_CLI_POD", "temporal-cli")


def tctl(*args):
    cmd = ["kubectl", "-n", NS, "exec", POD, "--", "temporal", *args, "-o", "json"]
    return json.loads(subprocess.run(cmd, check=True, capture_output=True, text=True, timeout=60).stdout or "null")


def ms(iso):
    # 2026-12-07T11:14:52.758456981Z → epoch ms (float)
    iso = iso.rstrip("Z")
    base, _, frac = iso.partition(".")
    t = datetime.fromisoformat(base + "+00:00").timestamp()
    return t * 1000 + float("0." + (frac or "0")) * 1000


def pct(values):
    v = sorted(x for x in values if x is not None)
    if not v:
        return {"n": 0}
    q = lambda p: v[min(len(v) - 1, max(0, -(-int(p * len(v) * 1000) // 1000) - 1))]
    return {"n": len(v), "p50": round(q(0.5)), "p95": round(q(0.95)), "p99": round(q(0.99)), "max": round(v[-1])}


def stages_for(rec, runs_cache, histories):
    wid = f"session-{rec['session']}"
    msg = rec["msgAt"]
    if wid not in runs_cache:
        runs_cache[wid] = [(ms(r["startTime"]), ms(r["closeTime"]) if r.get("closeTime") else float("inf"), r["execution"]["runId"])
                           for r in (tctl("workflow", "list", "--query", f"WorkflowId='{wid}'", "--limit", "1000") or [])]
    events = []
    for start, close, rid in runs_cache[wid]:
        if close < msg - 1000 or start > msg + 60_000:
            continue  # only runs alive around the message
        if rid not in histories:
            histories[rid] = tctl("workflow", "show", "-w", wid, "-r", rid)["events"]
        for e in histories[rid]:
            events.append((ms(e["eventTime"]), e))
    events.sort(key=lambda x: x[0])
    # first signal at or after the message (allow small clock skew)
    sig = next(((t, e) for t, e in events if t >= msg - 50 and e["eventType"] in ("EVENT_TYPE_WORKFLOW_EXECUTION_SIGNALED",)), None)
    if not sig:
        return None
    t_sig = sig[0]
    after = [(t, e) for t, e in events if t >= t_sig]
    wft = next((t for t, e in after if e["eventType"] == "EVENT_TYPE_WORKFLOW_TASK_STARTED"), None)
    sched = {}
    peek_done = None
    run_sched = run_start = None
    for t, e in after:
        attrs = e.get("activityTaskScheduledEventAttributes")
        if attrs:
            sched[e["eventId"]] = attrs["activityType"]["name"]
            if attrs["activityType"]["name"] == "runAgentTurn" and run_sched is None:
                run_sched = (t, e["eventId"])
        done = e.get("activityTaskCompletedEventAttributes")
        if done and peek_done is None and sched.get(done.get("scheduledEventId")) == "peekSessionWork":
            peek_done = t
        st = e.get("activityTaskStartedEventAttributes")
        if st and run_sched and run_start is None and st.get("scheduledEventId") == run_sched[1]:
            run_start = t
            break
    d = lambda t: None if t is None else t - msg
    return {
        "signal": d(t_sig), "loopTaskStarted": d(wft), "workFound": d(peek_done),
        "turnDispatched": d(run_sched[0] if run_sched else None), "turnWorkerStarted": d(run_start),
        "turnStartedEvent": d(rec.get("startedAt")), "modelRequest": d(rec.get("modelReqAt")),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--samples", type=int, default=40)
    ap.add_argument("files", nargs="+")
    a = ap.parse_args()
    recs = []
    for f in a.files:
        for line in open(f):
            r = json.loads(line)
            if r.get("k") == "turn" and r.get("kind") == "normal" and not r.get("viaCreate") and r.get("outcome") == "completed" and r.get("msgAt"):
                recs.append(r)
    recs.sort(key=lambda r: r["id"])
    step = max(1, len(recs) // max(1, a.samples))
    sample = recs[::step][: a.samples]
    runs_cache, histories, rows = {}, {}, []
    for r in sample:
        try:
            s = stages_for(r, runs_cache, histories)
        except Exception as exc:  # keep going; report the failure count
            print(f"stage sample {r['id']} failed: {exc}", file=sys.stderr)
            s = None
        if s:
            rows.append(s)
    keys = ["signal", "loopTaskStarted", "workFound", "turnDispatched", "turnWorkerStarted", "turnStartedEvent", "modelRequest"]
    cumulative = {k: pct([r[k] for r in rows]) for k in keys}
    # per-stage increments
    inc = {}
    prev = None
    for k in keys:
        inc[k] = pct([r[k] - (r[prev] if prev else 0) for r in rows if r[k] is not None and (prev is None or r[prev] is not None)])
        prev = k
    json.dump({"samples": len(rows), "requested": len(sample), "cumulativeFromAcceptedMs": cumulative, "stageIncrementMs": inc, "rows": rows}, sys.stdout, indent=2)


if __name__ == "__main__":
    main()
