# tools/ttal.sh <out> [--only text]: baseline tt (the patched SDK runner) against al (our own loop), on oq-pg2
cd $1; export PATH=$HOME/.bun/bin:$PATH TMPDIR=/tmp/oq-shm/qt OPENGENI_REQUIRE_REAL_DB=1 OPENGENI_TEST_PG_URL=postgres://postgres:oq@127.0.0.1:61778/postgres
b=$2; o=$3; shift 3; rm -rf $o; timeout 2400 bun scripts/verify-turn-transcripts.ts $b $o "$@"; echo "exit $?"
for f in $o/before.log $o/after.log; do grep -E "^error|AggregateError|Error:" $f 2>/dev/null | cut -c1-300 | tail -15; done
