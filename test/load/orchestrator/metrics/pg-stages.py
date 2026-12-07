#!/usr/bin/env python3
"""Stage breakdown of message → turn start for the Postgres orchestrator.

    pg-stages.py loadgen.*.ndjson > stages.json

SQL twin of temporal-stages.py, same output shape. For every completed
follow-up turn the load generator saw (not a sample: this is one query), it
reads the first attempt's dispatch row (orchestrator_turn_dispatches, kept
for 6 hours) and derives, relative to the server time the API accepted the
message (user.message occurredAt):

  stage 4  turn dispatched to a turn worker = dispatch row queued_at
  stage 5  turn worker starts               = dispatch row started_at (claim)
           turn.started event               = product event, from the loadgen record
  stage 7  first model request              = fake model, from the loadgen record

Stages 2 and 3 (wake reaches the session loop, loop picks up the work) have
no per-turn row: they come from the engine's histogram
opengeni_orchestrator_stage_seconds{stage="wake_to_loop"|"loop_to_dispatch"}
(orchestrator-stages.tsv, collected by `metrics/collect.sh prom`).
Turns of sessions still owned by Temporal have no dispatch row and are
counted as `noDispatchRow`.
"""
import json, os, subprocess, sys

NS = os.environ.get("LOADTEST_NAMESPACE", "opengeni-loadtest")


def pct(values):
    v = sorted(x for x in values if x is not None)
    if not v:
        return {"n": 0}
    q = lambda p: v[min(len(v) - 1, max(0, -(-int(p * len(v) * 1000) // 1000) - 1))]
    return {"n": len(v), "p50": round(q(0.5)), "p95": round(q(0.95)), "p99": round(q(0.99)), "max": round(v[-1])}


def main():
    recs = {}
    for f in sys.argv[1:]:
        for line in open(f):
            r = json.loads(line)
            if (r.get("k") == "turn" and r.get("kind") == "normal" and not r.get("viaCreate")
                    and r.get("outcome") == "completed" and r.get("msgAt") and r.get("turnId")):
                recs[r["turnId"]] = r
    if not recs:
        json.dump({"samples": 0, "requested": 0}, sys.stdout)
        return
    values = ",".join(f"('{t}'::uuid)" for t in recs)
    q = f"""
      with t(turn_id) as (values {values}),
      first_attempt as (
        select distinct on (a.turn_id) a.turn_id, a.id
        from session_turn_attempts a join t using (turn_id)
        order by a.turn_id, a.started_at nulls last, a.id)
      select f.turn_id,
             (extract(epoch from d.queued_at) * 1000)::bigint,
             (extract(epoch from d.started_at) * 1000)::bigint
      from first_attempt f left join orchestrator_turn_dispatches d on d.attempt_id = f.id"""
    cmd = ["kubectl", "-n", NS, "exec", "-i", "loadtest-tools", "--", "psql", "-d", "opengeni", "-At", "-F", "\t", "-v", "ON_ERROR_STOP=1"]
    out = subprocess.run(cmd, input=q, check=True, capture_output=True, text=True, timeout=300).stdout
    rows, missing = [], 0
    for line in out.splitlines():
        tid, queued, started = (line.split("\t") + ["", ""])[:3]
        r = recs.get(tid)
        if not r:
            continue
        if not queued:
            missing += 1
            continue
        msg = r["msgAt"]
        d = lambda x: None if x in (None, "") else float(x) - msg
        rows.append({
            "turnDispatched": d(queued), "turnWorkerStarted": d(started),
            "turnStartedEvent": d(r.get("startedAt")), "modelRequest": d(r.get("modelReqAt")),
        })
    keys = ["turnDispatched", "turnWorkerStarted", "turnStartedEvent", "modelRequest"]
    cumulative = {k: pct([r[k] for r in rows]) for k in keys}
    inc, prev = {}, None
    for k in keys:
        inc[k] = pct([r[k] - (r[prev] if prev else 0) for r in rows if r[k] is not None and (prev is None or r[prev] is not None)])
        prev = k
    json.dump({"source": "postgres-dispatch-rows", "samples": len(rows), "requested": len(recs), "noDispatchRow": missing,
               "cumulativeFromAcceptedMs": cumulative, "stageIncrementMs": inc}, sys.stdout, indent=2)


if __name__ == "__main__":
    main()
