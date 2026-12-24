#!/bin/bash
# finish.sh <worktree> [react]: unit files (resumable), React gate, web build; steps already passed on this tree are skipped after a restart
n=$1; r=/work/oq/$n; export PATH=/work/oq/tools/bin:$PATH TMPDIR=/tmp/oq-shm/qt PLAYWRIGHT_BROWSERS_PATH=/tmp/oq-shm/pw RESUME=1; mkdir -p $TMPDIR
sh /work/oq/tools/pw-up.sh | tail -1; sleep 3
t=$(git -C $r rev-parse HEAD^{tree}); s=/work/oq/logs/$n.$t; touch $s
grep -q plan $s || { bash /work/oq/tools/full.sh $n; jq -r '.unitTests[],.prSharedUnitTests[]?' /work/oq/tmp/fast.$n/plan.json | sort -u > /work/oq/tmp/$n.units; echo plan >> $s; }
wc -l < /work/oq/tmp/$n.units
grep -q units $s || { bun /work/oq/tools/run-tests.ts $r /work/oq/tmp/$n.units ${J:-6} /work/oq/tmp/$n.units.json 2>&1 | tail -15 | cut -c1-200; bun -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(Object.values(r).some(x=>x.code)?1:0)' /work/oq/tmp/$n.units.json && echo units >> $s; }
if [ "$2" = react ]; then grep -q react $s || { (cd $r && bun run test:react:clean 2>&1 | grep -E '^\(fail\)|gate passed|^ *[1-9][0-9]* fail|FAIL|rror:' | tail -10) | tee /work/oq/tmp/$n.react; grep -q 'gate passed' /work/oq/tmp/$n.react && echo react >> $s; }; fi
grep -q web $s || { sh /work/oq/tmp/web.sh $r && echo web >> $s; }
cat $s | tr '\n' ' '; echo ALLDONE
