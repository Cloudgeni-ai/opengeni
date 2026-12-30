import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { bootstrapWorkspace, createDb, createSession, withWorkspaceSubjectRls } from "../src";
import {
  childLifecycleEvidenceCandidatesSql,
  reportedChildIdleEpisodeSql,
} from "../src/session-meaningful-events";
import { meaningfulSessionSequenceSql } from "./helpers/meaningful-session-sequence";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("child-meaningful-plan");
  if (!acquired) throw new Error("PostgreSQL application-role plan fixture unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 2 });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

test("generic and custom application-RLS plans bound cleanup tails and oversized meaningful history", async () => {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "Attention plans",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "Attention plans",
    subjectId: `attention-plan-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const defaults = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none" as const,
  };
  const target = await createSession(client.db, defaults);
  // Synthetic fixture writes use only the disposable harness administrator.
  // A long oversized meaningful run followed by cleanup must not be scanned
  // looking for 32 *eligible* payloads, nor for the raw event tip.
  await shared.admin`insert into session_events(account_id,workspace_id,session_id,sequence,type,payload)
    select ${grant.accountId},${grant.workspaceId},${target.id},n,
      case when n <= 2000 then 'turn.completed' else 'sandbox.box.terminated' end,
      case when n <= 2000 then jsonb_build_object('output',repeat('oversized answer ',1024)) else '{}'::jsonb end
    from generate_series(1,12000) n`;
  // A long live turn narrates progress. Commentary never creates attention, so
  // the probe must not have to filter its way past these rows either.
  await shared.admin`insert into session_events(account_id,workspace_id,session_id,sequence,type,payload)
    select ${grant.accountId},${grant.workspaceId},${target.id},n,'agent.message.completed',
      jsonb_build_object('text','Still checking the next file.','messageId','msg_' || n,'phase','commentary')
    from generate_series(12001,12600) n`;
  for (let i = 0; i < 8; i++) {
    const sibling = await createSession(client.db, defaults);
    await shared.admin`insert into session_events(account_id,workspace_id,session_id,sequence,type,payload)
      select ${grant.accountId},${grant.workspaceId},${sibling.id},n,'agent.message.delta',
        jsonb_build_object('text','unrelated raw history') from generate_series(1,2000) n`;
  }
  await shared.admin`analyze session_events`;
  const dialect = new PgDialect();
  const queries = [
    {
      name: "attention_frontier",
      maximumRows: 1,
      query: dialect.sqlToQuery(
        sql`select ${meaningfulSessionSequenceSql(sql`${grant.workspaceId}::uuid`, sql`${target.id}::uuid`)}`,
      ),
    },
    {
      name: "attention_lifecycle",
      maximumRows: 32,
      query: dialect.sqlToQuery(
        childLifecycleEvidenceCandidatesSql(
          sql`${grant.workspaceId}::uuid`,
          sql`${target.id}::uuid`,
        ),
      ),
    },
  ];
  for (const mode of ["force_generic_plan", "force_custom_plan"] as const) {
    for (const { name, query, maximumRows } of queries) {
      await withWorkspaceSubjectRls(client.db, grant.workspaceId, grant.subjectId, async (tx) => {
        const posture = await tx.execute(
          sql`select pg_backend_pid() as backend_pid, rolsuper, rolbypassrls,
            relowner = pg_roles.oid as owns_events, relrowsecurity, relforcerowsecurity
            from pg_roles cross join pg_class
            where rolname = current_user and pg_class.oid = 'session_events'::regclass`,
        );
        expect(posture[0]).toMatchObject({
          rolsuper: false,
          rolbypassrls: false,
          owns_events: false,
          relrowsecurity: true,
          relforcerowsecurity: true,
        });
        await tx.execute(sql.raw(`set local plan_cache_mode = ${mode}`));
        // PREPARE really exercises the generic/custom cache decision. An
        // unprepared EXPLAIN plus enable_seqscan=off would not prove this path.
        await tx.execute(sql.raw(`prepare ${name}(uuid,uuid) as ${query.sql}`));
        let initializationPlan: unknown;
        let plan: unknown;
        try {
          // The bound below guards event-index work, not backend-local RLS
          // initialization. Measure that first-use work separately on this same
          // transaction/backend, without touching the event index or disabling
          // RLS. Keep it visible: this is not an end-to-end cold-start budget.
          const initialization = await tx.execute(
            sql`explain (analyze,buffers,format json)
              select session_reference_visible(${grant.accountId}::uuid,
                ${grant.workspaceId}::uuid, ${target.id}::uuid)`,
          );
          initializationPlan = initialization[0]?.["QUERY PLAN"];
          console.info(
            "attention plan RLS initialization",
            JSON.stringify({ mode, name, backend: posture[0], initializationPlan }),
          );
          const rows = await tx.execute(
            sql.raw(
              `explain (analyze,buffers,format json) execute ${name}('${grant.workspaceId}'::uuid,'${target.id}'::uuid)`,
            ),
          );
          plan = rows[0]?.["QUERY PLAN"];
          const eventNodes: Record<string, unknown>[] = [];
          const walk = (value: unknown): void => {
            if (Array.isArray(value)) {
              value.forEach(walk);
              return;
            }
            if (!value || typeof value !== "object") return;
            const node = value as Record<string, unknown>;
            if (node["Relation Name"] === "session_events") eventNodes.push(node);
            Object.values(node).forEach(walk);
          };
          walk(plan);
          expect(eventNodes).toHaveLength(1);
          const node = eventNodes[0]!;
          expect(node["Index Name"]).toBe("session_events_meaningful_attention_v3_idx");
          expect(node["Actual Rows"]).toBe(maximumRows);
          expect(Number(node["Rows Removed by Filter"] ?? 0)).toBe(0);
          expect(
            Number(node["Shared Hit Blocks"] ?? 0) + Number(node["Shared Read Blocks"] ?? 0),
          ).toBeLessThan(512);
        } catch (error) {
          console.error(
            "attention plan failure",
            JSON.stringify({ mode, name, backend: posture[0], initializationPlan, plan }),
          );
          throw error;
        } finally {
          await tx.execute(sql.raw(`deallocate ${name}`));
        }
      });
    }
  }
}, 180_000);

test("idle recovery skips both old completions and long output tails under RLS", async () => {
  const suffix = crypto.randomUUID();
  const {
    workspaceGrants: [grant],
  } = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "Idle recovery",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "Idle recovery",
    subjectId: suffix,
  });
  if (!grant) throw new Error("missing test grant");
  const { accountId, workspaceId, subjectId } = grant;
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`insert into session_events(account_id,workspace_id,session_id,sequence,type)
      select ${accountId},${workspaceId},${session.id},n,case when n = 24001 then 'workspace.revision.captured' when n > 12000 then 'sandbox.command.output.delta' else 'turn.completed' end from generate_series(1,24001) n`;
    await tx`insert into session_system_update_outbox(account_id,workspace_id,source_session_id,target_session_id,dedupe_key,kind,classification,source_id,summary,payload,lineage,created_at)
      select ${accountId},${workspaceId},${session.id},${session.id},${`child-completion:${session.id}:`} || n,'child_terminal_result','success',${session.id},'test','{"type":"child_terminal_result"}'::jsonb, case when n = 12000 then '{"duplicateOfIdleEpisode":"11999"}'::jsonb when n = 11999 then jsonb_build_object('deliveredAsDedupeKey', ${`child-completion:${session.id}:11998`}::text) else '{}'::jsonb end, now()-n*interval '1 second' from generate_series(1,12000) n`;
    await tx`insert into session_system_updates(account_id,workspace_id,session_id,dedupe_key,kind,classification,source_id,summary,payload,lineage,state)
      select account_id,workspace_id,target_session_id,dedupe_key,kind,classification,source_id,summary,payload,lineage,'superseded'
      from session_system_update_outbox where source_session_id = ${session.id}`;
  });
  await shared.admin`analyze session_system_update_outbox`;
  await shared.admin`analyze session_system_updates`;
  await shared.admin`analyze session_events`;
  const query = new PgDialect().sqlToQuery(
    reportedChildIdleEpisodeSql(sql.raw("$1"), sql.raw("$2"), sql.raw("$2")),
  );
  for (const mode of ["force_generic_plan", "force_custom_plan"]) {
    await withWorkspaceSubjectRls(client.db, workspaceId, subjectId, async (tx) => {
      await tx.execute(sql.raw(`set local plan_cache_mode = ${mode}`));
      await tx.execute(sql.raw(`prepare recover_idle(uuid,uuid) as ${query.sql}`));
      try {
        const rows = await tx.execute(
          sql.raw(
            `explain (analyze, buffers, format json) execute recover_idle('${workspaceId}', '${session.id}')`,
          ),
        );
        const seen: Record<string, unknown>[] = [];
        function visit(node: Record<string, unknown>) {
          if (
            ["session_system_update_outbox", "session_system_updates"].includes(
              String(node["Relation Name"]),
            )
          )
            seen.push(node);
          if (node["Relation Name"] === "session_events") {
            expect(Number(node["Rows Removed by Filter"] ?? 0), JSON.stringify(node)).toBeLessThan(
              3,
            );
            expect(Number(node["Actual Rows"]), JSON.stringify(node)).toBeLessThan(3);
          }
          for (const sub of (node.Plans ?? []) as Record<string, unknown>[]) visit(sub);
        }
        visit((rows[0]!["QUERY PLAN"] as { Plan: Record<string, unknown> }[])[0]!.Plan);
        expect(new Set(seen.map((node) => node["Relation Name"])).size).toBe(2);
        for (const node of seen) {
          expect(Number(node["Actual Loops"]), JSON.stringify(node)).toBeLessThan(4);
          expect(Number(node["Actual Rows"]), JSON.stringify(node)).toBeLessThan(3);
          expect(Number(node["Rows Removed by Filter"] ?? 0), JSON.stringify(node)).toBeLessThan(3);
        }
        const result = await tx.execute(
          sql.raw(`execute recover_idle('${workspaceId}', '${session.id}')`),
        );
        expect(result[0]).toMatchObject({
          sequence: 12000,
          original: "11999",
          latest: 24001,
          first: 12000,
        });
      } finally {
        await tx.execute(sql.raw("deallocate recover_idle"));
      }
    });
  }
}, 120_000);

test("migration 1862 leaves no index that writes maintain but no query reads", async () => {
  const rows = await shared.admin<{ name: string | null }[]>`
    select to_regclass('sessions_workspace_activity_revision_idx')::text as name
    union all
    select to_regclass('session_events_meaningful_attention_idx')::text`;
  expect(rows.map((row) => row.name)).toEqual([null, null]);
  // The attention probes above still have their current index.
  const [current] = await shared.admin<{ name: string | null }[]>`
    select to_regclass('session_events_meaningful_attention_v3_idx')::text as name`;
  expect(current?.name).toBe("session_events_meaningful_attention_v3_idx");
}, 60_000);
