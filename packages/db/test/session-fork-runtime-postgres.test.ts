import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  appendSessionEvents,
  createDb,
  createRig,
  createSession,
  ensureManagedAccessForUser,
  forkSessionContent,
  type DbClient,
} from "../src/index";

// A fork can start with another runtime setup than its source. That setup is
// recorded as an event of the new chat, numbered from the chat's own event
// cursor like every other event.
let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("session-fork-runtime");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 2, searchPath: shared.schema });
}, 900_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

test("a fork with a new runtime numbers its events without a gap; a replay writes nothing", async () => {
  const userId = `fork-runtime-${crypto.randomUUID()}`;
  const owner = `user:${userId}`;
  const email = `${userId}@example.test`;
  await shared.admin`insert into auth_users(id, name, email) values (${userId}, 'Alex', ${email})`;
  const access = await ensureManagedAccessForUser(client.db, { userId, email, name: "Alex" });
  const { accountId, workspaceId } = access.workspaceGrants.find(
    (grant) => grant.workspaceId === access.defaultWorkspaceId,
  )!;
  await shared.admin`insert into session_tenancy_activations(account_id, activation_version, inventory_digest, parity_digest, activated_by)
    values (${accountId}, 1, ${"7".repeat(64)}, ${"8".repeat(64)}, 'fork-runtime-test')`;
  const rig = await createRig(client.db, {
    accountId,
    workspaceId,
    name: "Fork runtime",
    createdBy: owner,
    initialVersion: { changelog: "v1" },
  });
  const [version] = await shared.admin<{ id: string }[]>`
    select id from rig_versions where rig_id = ${rig.id} order by version desc limit 1`;
  const source = await createSession(client.db, {
    accountId,
    workspaceId,
    visibility: "workspace_shared",
    initialMessage: "",
    resources: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: owner },
    subjectId: owner,
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  // The source's own numbers must not leak into the fork's.
  await appendSessionEvents(
    client.db,
    workspaceId,
    source.id,
    ["one", "two", "three"].map((text) => ({ type: "agent.message.completed", payload: { text } })),
  );
  for (const [position, note] of ["older", null].entries())
    await shared.admin`insert into session_history_items
      (account_id, workspace_id, session_id, position, item_ordered, image_note)
      values (${accountId}, ${workspaceId}, ${source.id}, ${position + 1},
        ${shared.admin.json({ type: "message", role: "user", content: "Look" })}, ${note})`;
  const fork = () =>
    forkSessionContent(client.db, {
      sourceWorkspaceId: workspaceId,
      sourceSessionId: source.id,
      actorSubjectId: owner,
      destinationWorkspaceId: workspaceId,
      destinationVisibility: "workspace_shared",
      workspaceSharedAcknowledged: true,
      operationKey: `fork-runtime:${source.id}`,
      runtimeRequest: { rigId: rig.id },
      runtimeConfiguration: { rigId: rig.id, rigVersionId: version!.id },
    });
  const written = async (sessionId: string) => ({
    events: await shared.admin`
      select id, sequence::int, type from session_events
      where session_id = ${sessionId} order by sequence`,
    cursor: await shared.admin`
      select last_sequence::int from session_event_cursors where session_id = ${sessionId}`,
    history: await shared.admin`select position::int, image_note from session_history_items
      where session_id = ${sessionId} order by position`,
    rig: await shared.admin`select rig_id, rig_version_id from sessions where id = ${sessionId}`,
  });

  const first = await fork();
  expect(first).toMatchObject({ replay: false, eventSequence: 1, runtimeEventSequence: 2 });
  const after = await written(first.sessionId);
  expect(after.events.map((event) => [event.id, event.sequence])).toEqual([
    [first.eventId, 1],
    [first.runtimeEventId, 2],
  ]);
  expect([...after.cursor]).toEqual([{ last_sequence: 2 }]);
  expect([...after.history]).toEqual([
    { position: 1, image_note: "older" },
    { position: 2, image_note: null },
  ]);
  expect([...after.rig]).toEqual([{ rig_id: rig.id, rig_version_id: version!.id }]);

  // The source makes room again after the fork; the fork keeps what it has sent.
  await shared.admin`update session_history_items set image_note = 'older'
    where session_id = ${source.id}`;
  expect(await fork()).toEqual({ ...first, replay: true });
  expect(await written(first.sessionId)).toEqual(after);
});
