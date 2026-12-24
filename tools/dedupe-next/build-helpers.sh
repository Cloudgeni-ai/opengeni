#!/bin/bash
# build-helpers.sh <root> <branch> <base>: the whole helper branch, generated and hand-written commits
cd $1; G="git -c core.hooksPath=/dev/null"; git am --abort 2>/dev/null; git checkout -q -f -B $2 $3; git clean -fdq packages apps scripts test
bash /work/oq/tools/dedupe-next/run2.sh $1; git add -A; bun /work/oq/tools/prune-lint.ts $1 2>&1 | tail -1; git add -A
python3 /work/oq/tools/dedupe-next/unused-type.py; git add -A; git ls-files -z -- "*.ts" "*.tsx" | xargs -0 -I{} sh -c '[ -s "{}" ] || git rm -qf "{}"'; $G commit -qm "Give each copied helper one home (generated)"
git apply --index /work/oq/tools/dedupe-next/startup-leaves.patch && $G commit -qm "Load the import-free startup modules as one chunk"
python3 /work/oq/tools/dedupe-next/session-entry.py && $G commit -qam "List the two new leaf modules in the session-only bundle"
git am --3way /work/oq/tools/dedupe-next/handwritten.patch 2>&1 | tail -1
git apply --index /work/oq/tools/dedupe-next/values-tests.patch && $G commit -q --amend --no-edit
python3 /work/oq/tools/dedupe-next/source-tests.py && $G commit -qam "Point two tests that read route source at the shared helpers"
cp /work/oq/tools/dedupe-next/changeset.md .changeset/shared-helpers.md && git add -A && $G commit -qm "Changeset for the exports that were copies"
git apply --index --3way /work/oq/tools/dedupe-next/business-record-tool.patch && $G commit -qm "Share the tool builder of the three Dynamics servers"
bun /work/oq/tools/prune-lint.ts $1 2>&1 | tail -1; git status --short | head; bun /work/oq/tools/scc.ts $1; git log --oneline -6 | cat; n=$(git rev-list --count $3..HEAD); [ $n = 7 ] && ! git grep -qE "^(<<<<<<<|>>>>>>>) " && echo BUILT || echo "INCOMPLETE $n"
