import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { bootstrapWorkspace, createDb, createSession, type Database, withRlsContext } from "../src";
import {
  commandOutputPageQuery,
  commandOutputTailQuery,
  readSessionBackgroundCommandOutput,
} from "../src/session-background-commands/output-pages";
import {
  commandOutputClientEventIdPrefix,
  commandPrintedWithinSql,
} from "../src/session-command-output";
import { sqlParameterLiteral } from "./helpers/sql-literal";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("command-output-page-plan");
  if (!acquired) throw new Error("PostgreSQL application-role plan fixture unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 2 });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const OTHER_CHUNKS = 3000;
const TARGET_CHUNKS = 5;

/** A session whose other commands printed a lot, and one command's few chunks. */
async function sessionWithOutput() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "Command output plans",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "Command output plans",
    subjectId: `command-output-plan-${suffix}`,
  });
  const { accountId, workspaceId } = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none" as const,
  });
  const commandId = crypto.randomUUID();
  const identity = { accountId, workspaceId, sessionId: session.id, commandId };
  await shared.admin`insert into session_background_commands ${shared.admin({
    id: commandId,
    account_id: accountId,
    workspace_id: workspaceId,
    session_id: session.id,
    provider: "connected_machine",
    state: "running",
    control_workspace_id: workspaceId,
    enrollment_id: crypto.randomUUID(),
    connection_instance_id: "launch",
    op_id: commandId,
  })}`;
  // Synthetic history written by the disposable harness administrator with
  // writer triggers off: a long session whose other commands produced a lot of
  // output, then the target command's few chunks at the end, in the exact
  // client event id shape the output writer uses.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    const [base] = await tx<{ last: number }[]>`
      select coalesce(max(sequence), 0)::int as last from session_events
      where workspace_id = ${workspaceId}::uuid and session_id = ${session.id}::uuid`;
    const start = Number(base!.last);
    await tx`
      insert into session_events (
        account_id, workspace_id, session_id, sequence, type, payload, client_event_id, created_at
      ) select ${accountId}::uuid, ${workspaceId}::uuid, ${session.id}::uuid, ${start} + other.n,
        'sandbox.command.output.delta',
        jsonb_build_object('commandId', other.id::text, 'stream', 'stdout',
          'streamFidelity', 'separate', 'chunk', 'other output ' || other.n),
        'command-output:' || other.id::text || ':' || gen_random_uuid()::text || ':stdout:0',
        now() - interval '20 minutes'
      from (select n, gen_random_uuid() as id from generate_series(1, ${OTHER_CHUNKS}) n) other`;
    await tx`
      insert into session_events (
        account_id, workspace_id, session_id, sequence, type, payload, client_event_id, created_at
      ) select ${accountId}::uuid, ${workspaceId}::uuid, ${session.id}::uuid,
        ${start + OTHER_CHUNKS} + n, 'sandbox.command.output.delta',
        jsonb_build_object('commandId', ${commandId}::text, 'stream', 'stdout',
          'streamFidelity', 'separate', 'chunk', 'target ' || n || E'\n'),
        ${commandOutputClientEventIdPrefix(commandId)} || gen_random_uuid()::text || ':stdout:0',
        now() - interval '1 hour'
      from generate_series(1, ${TARGET_CHUNKS}) n`;
  });
  await shared.admin`analyze session_events`;

  return { identity };
}

type Plan = { scans: Record<string, unknown>[]; blocks: number };

/** Run a statement with the cached plan and with one for the actual values. */
async function eachPlan(
  identity: { accountId: string; workspaceId: string },
  name: string,
  query: { sql: string; params: unknown[] },
  roles: readonly ("application" | "administrator")[],
  check: (plan: Plan) => void,
) {
  const admin = createDb(shared.adminUrl, { max: 1 });
  try {
    for (const role of roles) {
      for (const mode of ["force_generic_plan", "force_custom_plan"] as const) {
        const explain = async (tx: Database) => {
          await tx.execute(sql.raw(`set local plan_cache_mode = ${mode}`));
          // PREPARE exercises the real generic/custom plan-cache decision.
          await tx.execute(sql.raw(`prepare command_output_plan as ${query.sql}`));
          try {
            const explained = await tx.execute(
              sql.raw(
                `explain (analyze, buffers, format json) execute command_output_plan(${query.params
                  .map(sqlParameterLiteral)
                  .join(", ")})`,
              ),
            );
            return explained[0]?.["QUERY PLAN"] as { Plan: Record<string, unknown> }[];
          } finally {
            await tx.execute(sql.raw("deallocate command_output_plan"));
          }
        };
        const plan =
          role === "application"
            ? await withRlsContext(client.db, identity, explain)
            : await admin.db.transaction(async (tx) => await explain(tx as unknown as Database));
        const root = plan[0]!.Plan;
        const scans: Record<string, unknown>[] = [];
        const walk = (value: unknown): void => {
          if (Array.isArray(value)) return value.forEach(walk);
          if (!value || typeof value !== "object") return;
          const node = value as Record<string, unknown>;
          if (node["Relation Name"] === "session_events") scans.push(node);
          Object.values(node).forEach(walk);
        };
        walk(root);
        try {
          check({
            scans,
            blocks:
              Number(root["Shared Hit Blocks"] ?? 0) + Number(root["Shared Read Blocks"] ?? 0),
          });
        } catch (error) {
          console.error("command output plan failure", JSON.stringify({ name, role, mode, plan }));
          throw error;
        }
      }
    }
  } finally {
    await admin.close();
  }
}

test("reading one command's output does not walk the session's other command output", async () => {
  const { identity } = await sessionWithOutput();
  const output = await readSessionBackgroundCommandOutput(client.db, identity);
  expect(output.chunks.map((chunk) => chunk.chunk).join("")).toBe(
    Array.from({ length: TARGET_CHUNKS }, (_, index) => `target ${index + 1}\n`).join(""),
  );
  expect(output.hasMore).toBe(false);

  for (const [name, built] of [
    ["page", commandOutputPageQuery(client.db, identity, 0)],
    ["tail", commandOutputTailQuery(client.db, identity, 0)],
  ] as const) {
    const query = built.toSQL();
    await eachPlan(identity, name, query, ["application"], ({ scans, blocks }) => {
      expect(scans).toHaveLength(1);
      expect(scans[0]!["Index Name"]).toBe("session_events_command_output_client_idx");
      // Only the target command's chunks are visited; the session's other
      // command output is never read or filtered row by row.
      expect(scans[0]!["Actual Rows"]).toBe(TARGET_CHUNKS);
      expect(Number(scans[0]!["Rows Removed by Filter"] ?? 0)).toBe(0);
      expect(blocks).toBeLessThan(100);
    });
  }
}, 180_000);

test("whether a command printed lately is answered from its own output", async () => {
  const { identity } = await sessionWithOutput();
  const minutes = (count: number) => count * 60_000;
  const printed = (windowMs: number) => sql`
    select ${commandPrintedWithinSql(
      {
        workspaceId: sql`busy.workspace_id`,
        sessionId: sql`busy.session_id`,
        commandId: sql`busy.id`,
      },
      windowMs,
    )} as printed
    from session_background_commands busy where busy.id = ${identity.commandId}::uuid`;
  // The command printed an hour ago, and the session's other commands since.
  for (const [windowMs, expected] of [
    [minutes(5), false],
    [minutes(90), true],
  ] as const) {
    const rows = await withRlsContext(
      client.db,
      identity,
      async (tx) => await tx.execute(printed(windowMs)),
    );
    expect(rows[0]).toEqual({ printed: expected });
  }
  const query = new PgDialect().sqlToQuery(printed(minutes(5)));
  // Also as a role row security does not apply to.
  const roles = ["application", "administrator"] as const;
  await eachPlan(identity, "printed", query, roles, ({ scans }) => {
    expect(scans).toHaveLength(1);
    const read =
      Number(scans[0]!["Actual Rows"]) + Number(scans[0]!["Rows Removed by Filter"] ?? 0);
    expect(read).toBeLessThanOrEqual(TARGET_CHUNKS);
  });
}, 180_000);
