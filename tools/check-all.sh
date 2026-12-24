#!/bin/bash
# check-all.sh <root> [parallel]: type-checks every package; errors in /work/oq/tmp/ca/<pkg>.log
cd $1; rm -rf /work/oq/tmp/ca; mkdir -p /work/oq/tmp/ca
one() { p=$1; l=/work/oq/tmp/ca/$(echo $p | tr / _).log; (cd $p && timeout 900 bun run typecheck > $l 2>&1) && rm $l || echo "FAIL $p $(grep -cE 'error TS' $l)"; }; export -f one
for f in $(git ls-files 'apps/*/package.json' 'packages/*/package.json' 'examples/*/package.json' package.json); do grep -q '"typecheck"' $f && dirname $f; done | grep -v '^\.$' | xargs -P ${2:-3} -I{} bash -c 'one {}'; echo finished
