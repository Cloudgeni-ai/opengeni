#!/bin/bash
# run.sh <root>: applies the whole duplicate-helper plan to a clean tree
cd $1; python3 - <<'P'
import json,collections
p='packages/contracts/package.json'; d=json.load(open(p),object_pairs_hook=collections.OrderedDict); e=d['exports']; e['./node-values']='./src/node-values.ts' if isinstance(e['./values'],str) else {k:v.replace('values','node-values') for k,v in e['./values'].items()}; e['./image-bytes']='./src/image-bytes.ts' if isinstance(e['./values'],str) else {k:v.replace('values','image-bytes') for k,v in e['./values'].items()}; d['exports']=collections.OrderedDict(sorted(e.items())); open(p,'w').write(json.dumps(d,indent=2,ensure_ascii=False)+'\n')
for p,n in (('packages/contracts/tsup.config.ts','src/values.ts'),('packages/sdk/tsup.config.ts','@opengeni/contracts/values')):
  s=open(p).read(); a='    "'+n+'",\n'; assert a in s; open(p,'w').write(s.replace(a,a.replace('values','image-bytes')+a,1))
P
cp /work/oq/tools/dedupe-next/files/image-bytes.ts packages/contracts/src/image-bytes.ts
cp /work/oq/tools/dedupe-next/files/event-bus-observability.ts packages/core/src/application/
bun /work/oq/tools/dedupe-next/dedupe.ts $1 /work/oq/tools/dedupe-next/plan.txt > /work/oq/tmp/dd.log 2>&1; python3 /work/oq/tools/dedupe-next/after.py $1 && git diff --name-only | xargs bun fmt --no-script >/dev/null; grep -v 'NODEP scripts' /work/oq/tmp/dd.log; git diff --shortstat
bun /work/oq/tools/prune-lint.ts $1 2>&1 | grep -E "LEFT|emptied|clean" | cut -c1-200
