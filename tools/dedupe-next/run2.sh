#!/bin/bash
# run2.sh <root>: the plan in plan2.txt (private homes per package, no new entry points)
cd $1; bun /work/oq/tools/dedupe-next/dedupe.ts $1 /work/oq/tools/dedupe-next/plan2.txt > /work/oq/tmp/dd3.log 2>&1; python3 /work/oq/tools/dedupe-next/after2.py $1 && git diff --name-only | xargs bun fmt --no-script >/dev/null; grep -v 'NODEP scripts' /work/oq/tmp/dd3.log; git diff --shortstat
bun /work/oq/tools/prune-lint.ts $1 2>&1 | grep -E "LEFT|emptied|clean" | cut -c1-200
(cd $1 && bun scripts/generate-site-browser-runtime.ts 2>&1 | tail -1)
