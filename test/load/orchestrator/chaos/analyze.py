#!/usr/bin/env python3
"""Chaos outcome for one results directory (loadgen NDJSON + action.json + accounting).

Definitions (all times server-side event times unless noted):
  in flight      turn started before the action and not finished at the action
  recovered      in-flight turn that started again (a new attempt) after the action
  recovery time  action → first turn.started of a recovered turn after the action
  lost           a turn that never finished (generator timeout) or failed
  double exec    a turn completed twice or delivered two final answers (database),
                 or the fake model saw a turn's first request again without a planned re-run
  dispatch gap   longest time after the action with no turn.started anywhere
"""
import csv, glob, json, os, sys

d = sys.argv[1]
recs = [json.loads(l) for f in sorted(glob.glob(os.path.join(d, "loadgen.*.ndjson"))) for l in open(f) if l.strip()]
action = json.load(open(os.path.join(d, "action.json"))) if os.path.exists(os.path.join(d, "action.json")) else {}
turns = [r for r in recs if r.get("k") == "turn"]
T = action.get("at")


def pct(v):
    v = sorted(x for x in v if x is not None)
    if not v:
        return "n=0"
    q = lambda p: v[min(len(v) - 1, max(0, int(-(-p * len(v) // 1)) - 1))]
    return f"p50 {q(0.5):.0f} / p95 {q(0.95):.0f} / p99 {q(0.99):.0f} / max {v[-1]:.0f} ms (n={len(v)})"


P = print
P(f"## Chaos: {action.get('scenario', '?')} ({os.path.basename(d)})")
P("")
P("Action: `" + json.dumps(action)[:400] + "`")
P("")
outcomes = {}
for t in turns:
    outcomes[t["outcome"]] = outcomes.get(t["outcome"], 0) + 1
lost = [t for t in turns if t["outcome"] in ("timeout", "failed")]
P(f"- Turns observed: {len(turns)} {outcomes}")
P(f"- Turns the client never saw finish (no terminal event within --turn-timeout) or failed: {len(lost)} (the database accounting below is authoritative for lost turns)")
if T:
    inflight = [t for t in turns if t.get("startedAt") and t["startedAt"] < T and (t.get("completedAt") or 1e18) > T]
    recovered = [t for t in inflight if any(s and s > T for s in (t.get("startTimes") or [])[1:])]
    rec_times = [min(s for s in t["startTimes"][1:] if s and s > T) - T for t in recovered]
    P(f"- Turns in flight at the action: {len(inflight)}; restarted on another attempt: {len(recovered)}; finished without restart: {sum(1 for t in inflight if t not in recovered and t['outcome'] == 'completed')}; lost: {sum(1 for t in inflight if t['outcome'] in ('timeout', 'failed'))}")
    P(f"- Recovery time (action → interrupted turn running again): {pct(rec_times)}")
    starts = sorted(s for t in turns for s in (t.get("startTimes") or []) if s and s > T)
    gaps = [b - a for a, b in zip([T] + starts, starts)]
    P(f"- Dispatch gap (longest time after the action with no turn starting anywhere): {max(gaps) if gaps else 'n/a'} ms; first turn start after the action: {starts[0] - T if starts else 'n/a'} ms")
    after = [t for t in turns if t.get("msgAt") and T <= t["msgAt"] <= T + 120_000]
    before = [t for t in turns if t.get("msgAt") and t["msgAt"] < T]
    m2s = lambda ts: [x["startedAt"] - x["msgAt"] for x in ts if x.get("startedAt")]
    P(f"- Message → turn start before the action: {pct(m2s(before))}")
    P(f"- Message → turn start for messages in the 2 minutes after the action: {pct(m2s(after))}")
    for k in ("serverReadyAt", "rolloutDoneAt", "healedAt"):
        if action.get(k):
            P(f"- {k} − action: {action[k] - T} ms")
storm = next((r for r in recs if r.get("k") == "storm"), None)
if storm:
    woken = [t for t in turns if t.get("turnNo") == 2]
    P(f"- Wake storm: {storm['sessions']} sessions woken at once; message → turn start {pct([t['startedAt'] - t['msgAt'] for t in woken if t.get('startedAt') and t.get('msgAt')])}")
    P(f"- Wake storm: client send → first streamed delta {pct([t['firstDeltaRecv'] - t['sendAt'] for t in woken if t.get('firstDeltaRecv')])}; outcomes {dict((o, sum(1 for t in woken if t['outcome'] == o)) for o in set(t['outcome'] for t in woken))}")
timers = [t for t in turns if t["kind"] in ("timer", "human") and t.get("deadlineAt")]
if timers:
    P(f"- Timer lateness (deadline → timer fired): {pct([t['waitFinishedAt'] - t['deadlineAt'] for t in timers if t.get('waitFinishedAt')])}; missed {sum(1 for t in timers if not t.get('waitFinishedAt'))} of {len(timers)}")
    P(f"- Timer → next turn started: {pct([t['followStartedAt'] - t['deadlineAt'] for t in timers if t.get('followStartedAt')])}")
cancels = [t for t in turns if t["kind"] == "cancel"]
if cancels:
    P(f"- Stop (pause) → attempt quiesced: {pct([t['stoppedAt'] - t['cancelSentAt'] for t in cancels if t.get('stoppedAt') and t.get('cancelSentAt')])}; not stopped {sum(1 for t in cancels if t.get('cancelSentAt') and not t.get('stoppedAt'))}")
acc = os.path.join(d, "accounting.tsv")
if os.path.exists(acc):
    rows = list(csv.DictReader(open(acc), delimiter="\t"))
    if rows:
        r = rows[0]
        P(f"- Database: messages without a turn {r.get('messages_without_turn')}, messages with several turns {r.get('messages_with_multiple_turns')}, turns not terminal {r.get('turns_not_terminal')}, "
          f"turns completed twice {r.get('turns_completed_twice')}, duplicate final answers {r.get('turns_with_duplicate_final_answer')}, turns with retried attempts {r.get('turns_with_retried_attempts')} (max attempts {r.get('max_attempts')})")
prom = os.path.join(d, "prom-summary.tsv")
if os.path.exists(prom):
    for r in csv.DictReader(open(prom), delimiter="\t"):
        if r["query"] == "fake_model_repeat_first_requests":
            P(f"- Fake model: unplanned repeated first requests of a turn during the run {r.get('delta', '?')}")
errs = [r for r in recs if r.get("k") == "error"]
if errs:
    by = {}
    for e in errs:
        by[f"{e.get('where')}:{e.get('status', '')}"] = by.get(f"{e.get('where')}:{e.get('status', '')}", 0) + 1
    P(f"- Client-visible errors: {by}")
print()
