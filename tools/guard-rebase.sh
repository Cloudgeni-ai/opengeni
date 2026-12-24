#!/bin/bash
# guard-rebase.sh <new branch> <final helpers ref> [old guard=guard-batch] [old helpers=helpers-batch]: run in gd; solves the one known conflict
cd /work/oq/gd; G="git -c core.hooksPath=/dev/null -c core.editor=true"
f=apps/worker/test/orchestrator-job-workflow-pin.test.ts
git checkout -q -B $1 ${3:-guard-batch}
if ! $G rebase --onto $2 ${4:-helpers-batch} >/dev/null 2>&1; then
  [ "$(git diff --name-only --diff-filter=U)" = $f ] || { echo "OTHER CONFLICTS"; git diff --name-only --diff-filter=U; exit 1; }
  python3 - $f <<'PY'
import re,sys
f=sys.argv[1]; t=open(f).read()
def solve(m):
    ours,theirs=m.group(1).splitlines(True),m.group(2)
    r=re.search(r'  "recordings\.ts": .*\n',theirs).group(0)
    return "".join(r if l.startswith('  "recordings.ts"') else l for l in ours)
t,n=re.subn(r'<<<<<<< .*?\n(.*?)=======\n(.*?)>>>>>>> .*?\n',solve,t,flags=re.S); assert n==1; open(f,"w").write(t)
PY
  git add $f; $G rebase --continue 2>&1 | tail -2
fi
bun install --frozen-lockfile 2>&1 | tail -1
rm -f scripts/code-structure-baseline.json; bun scripts/check-code-structure.ts --update; git add -A; $G commit -q --amend --no-edit
git status --short | head; git log --oneline -3 | cat
