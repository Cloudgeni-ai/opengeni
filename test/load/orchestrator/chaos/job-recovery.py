#!/usr/bin/env python3
"""Report background-job recovery after a worker kill (see job-recovery.sh).

   chaos/job-recovery.py <outdir>   → job-recovery.md

A job counts as held by the killed worker when, after the kill time in
action.json, pg-boss starts it again (a later started_on) or DBOS hands its
run to another executor or counts a recovery attempt. retried = kill → the
job (or step) started again; done = kill → finished."""
import json, os, statistics, sys

out = sys.argv[1]
kill = json.load(open(os.path.join(out, "action.json")))["at"]
engine = open(os.path.join(out, "job-recovery-engine.txt")).read().strip()
start = [l.rstrip("\n").split("\t") for l in open(os.path.join(out, "job-recovery-start.tsv")) if l.strip()]
polls = [l.rstrip("\n").split("\t") for l in open(os.path.join(out, "job-recovery-poll.tsv")) if l.strip()]
info = {r[1]: r for r in start}
by_id = {}
for p in polls:
    by_id.setdefault(p[1], []).append(p)
held, others = [], 0
for jid, rows in by_id.items():
    rows.sort(key=lambda r: int(r[0]))
    s = info.get(jid)
    retried = done = None
    if engine == "pgboss":
        first_start = int(s[6]) if s and s[6] else 0
        for r in rows:
            st = int(r[4]) if r[4] else None
            if st and st > first_start and st > kill and retried is None:
                retried = st - kill
            if r[5] and done is None and (retried is not None or int(r[5]) > kill):
                done = int(r[5]) - kill
        is_held = retried is not None
    else:
        ex0 = s[4] if s else None
        rec0 = int(s[5]) if s and s[5] else 0
        for r in rows:
            moved = r[4] != ex0 or int(r[3] or 0) > rec0
            if moved and retried is None and int(r[0]) > kill:
                step = int(r[6]) if r[6] else None
                retried = (step - kill) if step and step > kill else int(r[0]) - kill
            if r[2] in ("SUCCESS", "ERROR", "CANCELLED") and done is None:
                done = int(r[5]) - kill if r[5] else int(r[0]) - kill
        is_held = retried is not None
    if is_held:
        held.append((jid, s[2] if s else "?", retried, done))
    else:
        others += 1
lines = [f"# Job recovery after the kill ({engine})", "",
         f"Jobs running at the kill: {len(start)}; held by the killed worker (started again or recovered): {len(held)}; finished on live workers: {others}.", ""]
if held:
    lines += ["| job | type | kill → retried (s) | kill → done (s) |", "|---|---|---|---|"]
    for jid, t, r, d in sorted(held, key=lambda x: x[2]):
        lines.append(f"| {jid[:12]} | {t} | {r/1000:.1f} | {'' if d is None else f'{d/1000:.1f}'} |")
    rs = [h[2] / 1000 for h in held]
    lines += ["", f"kill → retried: min {min(rs):.1f} s, median {statistics.median(rs):.1f} s, max {max(rs):.1f} s"]
print("\n".join(lines))
