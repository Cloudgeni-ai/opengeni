# Session list: planning and large workspaces

The sidebar's session list spent about as long planning as executing, and in a
workspace much larger than the average one it read every sub-chat several times.

## Planning

Every row security policy on every table is expanded into a statement's plan, so
planning one list statement takes 5 to 80 ms. PostgreSQL plans a statement for
its first five runs on a connection before it may keep a plan, and idle pool
connections close after 30 seconds, so most reads planned again.

`packages/db/src/plan-affinity.ts` names a family of transactions that run the
same statements. A family prefers an idle connection that served it before, and
sets `plan_cache_mode = force_generic_plan` for its own transaction. It never
waits for a connection or opens one because of its family.

Only reads whose plan does not depend on the bound values belong in a family.
`readsInPlanFamily` in `packages/db/src/sessions/list.ts` lists the options that
were measured. The filters left out were slower with one plan for all values:

- "mine" totals: 95 ms to 1.8 s,
- the "needs you" page of a large workspace among many small ones: minutes.

Measure a read both alone and after the others on one connection. PostgreSQL
chooses between planning again and a kept plan from that connection's earlier
runs, so chats by name took 280 ms alone and 120 ms after 20 root reads with
the same code. In the family the same read takes 180 ms and 128 ms.

## Plans for a workspace larger than the average

With one large workspace among many small ones, PostgreSQL expects few rows per
workspace and picks plans that repeat a workspace-sized read. Five places did:

- the totals aggregated all sub-chats once per root (600 times in the fixture),
- the child check read every sub-chat to test a page of roots,
- the ancestry reads read every chat to match a page of ids,
- the caller's own state (pins, last read) was joined by workspace, so every
  chat reread all the caller's rows once their number passed the average,
- the archived roots were an anti join that reread every archived chat.

Each now takes its rows once, or by key. A row of personal state is a lateral
read on the full key of `session_pins`: a plain join lets PostgreSQL put part of
the key in a filter, and a plan kept for a connection's life then keeps that.
`session-list-totals-plan.test.ts` bounds the rows every plan step may touch in
such a database, counting those a filter removes, for the first page, long
pages, folded pages and Archived. In its fixture the small workspaces belong to
different people. One person owning all of them hides the problem, because the
average number of rows per person is then large.

## Measuring

```sh
OPENGENI_REQUIRE_REAL_DB=1 bun scripts/bench-session-list.ts [out.json]
```

The fixture is one workspace of about 1,900 chats and 14,000 sub-chats beside
2,000 small ones. To compare two versions, serve both from one database and
alternate requests between them: ids and times differ between fixtures, and a
shared machine's speed drifts more than the difference between the versions.
