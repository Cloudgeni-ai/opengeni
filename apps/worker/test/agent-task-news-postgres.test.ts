// The cadence that tells chats of their tasks (docs/design/agent-tasks.md), on
// real PostgreSQL and with every client away.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createDb, type DbClient, requireSession, withWorkspaceRls } from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createAgentTasks } from "../../../packages/db/src/agent-tasks/write";
import { decisionCardFixture } from "../../../packages/db/test/fixtures/decision-cards";
import { handBackTasksWithoutTools } from "../src/activities/agent-turn/tool-environment/agent-tasks";
import { internalMaintenanceCadences } from "../src/internal-maintenance";

setDefaultTimeout(60_000);

let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("worker-agent-task-news");
  if (!shared) throw new Error("Real PostgreSQL is required");
  client = createDb(shared.appUrl, { max: 4 });
}, 600_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

/** A workspace with a chat that has a task it hasn't heard of. */
async function withTask(on: boolean) {
  const { scope, chat } = await decisionCardFixture(client.db, shared!.admin);
  await shared!.admin`update workspaces
    set settings = settings || ${shared!.admin.json({ agentTasksEnabled: on })}
    where id = ${scope.workspaceId}`;
  const [asker, owner] = [(await chat()).id, (await chat()).id];
  const by = { sessionId: asker, turnId: null, subjectId: null, authority: null };
  await withWorkspaceRls(client.db, scope.workspaceId, (tx) =>
    tx.transaction((inner) =>
      createAgentTasks(inner, scope, by, null, [{ title: "Fix it", body: "", owner }]),
    ),
  );
  return { ...scope, owner };
}

test("chats hear of their tasks once the list is granted, and one bad workspace holds back none", async () => {
  const { admin } = shared!;
  const warnings: Record<string, unknown>[] = [];
  const [cadence] = await internalMaintenanceCadences({
    settings: testSettings(),
    observability: {
      warn: (_message: string, fields: Record<string, unknown>) => void warnings.push(fields),
    } as never,
    db: client.db,
    workflow: {} as never,
    jobs: ["agent-task-news"],
  });
  const [broken, fine, off] = [await withTask(true), await withTask(true), await withTask(false)];
  const told = async () => {
    const rows = await admin<{ session_id: string }[]>`
      select session_id from session_system_updates where payload ? 'taskNews'`;
    return rows.map((row) => row.session_id).sort();
  };
  const tick = async () => {
    // As if every search had rested.
    await admin`update agent_task_searches set rest_until = '-infinity'`;
    const work = await cadence!.hasWork();
    if (work) await cadence!.start();
    return work;
  };

  expect(await tick()).toBe(false);
  await admin.unsafe(
    "grant execute on function opengeni_private.list_agent_task_searches_v1(integer) to opengeni_app",
  );
  await admin.unsafe(`
    create function refuse_news() returns trigger language plpgsql as $$
    begin raise exception 'refused'; end $$;
    create trigger refuse_news before insert on session_system_updates for each row
      when (new.session_id = '${broken.owner}') execute function refuse_news()`);
  expect(await tick()).toBe(true);
  expect(await told()).toEqual([fine.owner]);
  expect(warnings).toContainEqual(
    expect.objectContaining({ workspaceId: broken.workspaceId, sessionId: broken.owner }),
  );

  await admin.unsafe("drop trigger refuse_news on session_system_updates");
  await tick();
  await tick();
  expect(await told()).toEqual([broken.owner, fine.owner].sort());
  expect(await told()).not.toContain(off.owner);
  // The chat's workflow is woken from the outbox, whichever worker found the news.
  const wakes = await admin`select 1 from session_workflow_wake_outbox
    where session_id = ${fine.owner}`;
  expect(wakes).toHaveLength(1);
});

test("a chat that may not have the tools any more hands its tasks back, and no other does", async () => {
  const { admin } = shared!;
  const { workspaceId, owner } = await withTask(true);
  const ownerAfter = async (settings: Record<string, unknown>) => {
    const session = await requireSession(client.db, workspaceId, owner);
    await handBackTasksWithoutTools(client.db, testSettings(), session, settings, owner);
    const [task] = await admin<{ owner: string | null }[]>`
      select owner_session_id as owner from agent_tasks where workspace_id = ${workspaceId}`;
    return task!.owner;
  };
  const on = { agentTasksEnabled: true };
  expect(await ownerAfter(on)).toBe(owner);
  expect(await ownerAfter({ ...on, agentTasksChats: [owner] })).toBe(owner);
  // A newer release may write what this one can't read.
  for (const newer of [{ voiceInput: "newer" }, { agentTasksChats: "newer" }]) {
    expect(await ownerAfter({ ...on, ...newer })).toBe(owner);
  }
  // Turning tasks off leaves the records as they are.
  expect(await ownerAfter({ agentTasksEnabled: false, agentTasksChats: [] })).toBe(owner);
  expect(await ownerAfter({ ...on, agentTasksChats: [crypto.randomUUID()] })).toBeNull();
});
