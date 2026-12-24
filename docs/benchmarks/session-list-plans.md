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

### Reads of one chat

A running agent repeats a few small reads many times a second: who may open a
chat, the chat, the pauses above it, its active machine, a waiting Steer. Each
finds its rows by id, and planning one costs several times its execution. They
form the family `session-read`; the list of installed integrations, a join of a
dozen tables, is `integration-list`.

The walk up a chat's parents also runs inside writes, where no family applies.
PostgreSQL never kept its plan there. It expects ten rows from `unnest($1)` but
one from `unnest` of an array it knows, so the plan for the values always looked
cheaper. `targetRows` in `packages/db/src/session-control/ancestry.ts` reads the
array in a subquery, which gets the same estimate both ways.

Inside `withSharedReads` a family is ignored: one transaction serves many reads.

Four alternating pairs, each on a restarted server: 40 connections, a workspace
of 8,000 chats beside eight of 300, 175 operations a second in bursts, 30 s.
Median, with lowest and highest:

| | Before | After |
| --- | ---: | ---: |
| PostgreSQL CPU, cores | 0.51 (0.40 to 0.68) | 0.31 (0.28 to 0.38) |
| Planning, ms per second | 260 (157 to 551) | 26 (9 to 114) |
| Installed integrations, median ms | 89 (75 to 118) | 30 (29 to 36) |
| One chat, median ms | 55 (42 to 66) | 36 (33 to 43) |

What is left is the one plan each new connection makes.
`packages/db/test/session-read-plans-postgres.test.ts` fails when one of these
reads is planned again.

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
A lookup per row has a price of its own: PostgreSQL charges it for every row a
plan might read, and then avoids the plans that read the right rows. Two lookups
were left out for that reason. A chat without a parent is its own root, so its
own row says whether it is archived, and only sub-chats look their root up. A
folded page reads the caller's few pinned chats once and compares ids. With the
lookups, a project page by creation read 6,100 rows instead of 150, and a
project's runs were found by reading every run in the workspace.
`session-list-project-fold-plan.test.ts` bounds both.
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

Repeat one read more than ten times on the same connection. PostgreSQL may
switch to a kept plan after the fifth, and a pool that keeps connections open
makes that the normal case. Before this change a page of 50 chats went from 0.3
to 30.7 seconds on its seventh read.
