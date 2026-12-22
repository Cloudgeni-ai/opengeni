// An internal operation the platform runs for itself on a Connected Machine
// or compute home (a workspace file transfer job) is recorded in
// session_background_commands with a `purpose`, so the reconciler can settle
// it. It must never surface anywhere a model or person reads background
// commands, and its settlement must append no event and wake nobody. This
// test enumerates those read paths against one internal row (running, and
// abandoned) beside one ordinary command that every path does return.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  listWorkspaceBackgroundCommandsForSubject,
  recordInternalConnectedMachineOperation,
  settleConnectedMachineSessionBackgroundCommand,
  withWorkspaceRls,
  withWorkspaceSessionActivityRls,
} from "../src/index";
import {
  backgroundCommandActivityForSessions,
  getSessionBackgroundCommand,
  listSessionBackgroundCommands,
  observeSessionBackgroundCommandCompletion,
} from "../src/session-background-commands/commands";
import { claimPendingBackgroundCommandResults } from "../src/session-background-commands/results";
import { insertConnectedMachineSessionBackgroundCommandInTransaction } from "../src/session-background-commands/admission";
import {
  readSessionBackgroundCommandOutput,
  readWorkspaceTransferCommandOutput,
} from "../src/session-background-commands/output-pages";
import {
  requestSessionBackgroundCommandCancellation,
  requestSessionBackgroundCommandCancellationsInTransaction,
} from "../src/session-background-commands/cancellation";
import { runningConnectedCommandLocator } from "../src/session-background-commands/connected-reconciliation";
import { createConnectedCommandOutputCapture } from "../src/session-command-output";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("internal-transfer-job-invisibility");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function fixture() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "Internal transfer jobs",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "Internal transfer jobs",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  const session = await createSession(client.db, {
    ...scope,
    initialMessage: "initial",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const machine = {
    controlWorkspaceId: scope.workspaceId,
    enrollmentId: crypto.randomUUID(),
    connectionInstanceId: crypto.randomUUID(),
  };
  // One ordinary command, which every read path returns.
  const visible = { ...scope, sessionId: session.id, commandId: crypto.randomUUID() };
  await withWorkspaceSessionActivityRls(client.db, scope.workspaceId, (db) =>
    insertConnectedMachineSessionBackgroundCommandInTransaction(db, {
      ...visible,
      ...machine,
      opId: crypto.randomUUID(),
      command: "bun run watch",
    }),
  );
  return { scope, session, grant, machine, visible };
}

async function eventCount(sessionId: string): Promise<number> {
  const [row] = await shared.admin<
    { count: string }[]
  >`select count(*)::text as count from session_events where session_id=${sessionId}`;
  return Number(row!.count);
}

for (const abandoned of [false, true]) {
  test(`an internal transfer job${abandoned ? " whose machine stopped answering" : ""} is invisible to every read and settles silently`, async () => {
    const { scope, session, grant, machine, visible } = await fixture();
    const opId = crypto.randomUUID();
    const recorded = await recordInternalConnectedMachineOperation(client.db, {
      ...scope,
      sessionId: session.id,
      commandId: crypto.randomUUID(),
      ...machine,
      opId,
      command: "exec bash /tmp/opengeni-private/workspace-transfers/export-x/run.sh",
      purpose: "workspace_transfer",
      ...(abandoned ? { abandoned: true } : {}),
    });
    const internal = { ...scope, sessionId: session.id, commandId: recorded.id };
    const [row] = await shared.admin<
      { purpose: string; state: string }[]
    >`select purpose, state from session_background_commands where id=${recorded.id}`;
    expect(row).toEqual({
      purpose: "workspace_transfer",
      state: abandoned ? "stopping" : "running",
    });
    const eventsBefore = await eventCount(session.id);

    // Lists: the session's, its active-only view, and the workspace's.
    const listed = await listSessionBackgroundCommands(client.db, internal);
    expect(listed.map((command) => command.id)).toEqual([visible.commandId]);
    const active = await listSessionBackgroundCommands(client.db, {
      ...internal,
      activeOnly: true,
    });
    expect(active.map((command) => command.id)).toEqual([visible.commandId]);
    const workspace = await listWorkspaceBackgroundCommandsForSubject(
      client.db,
      scope.workspaceId,
      { subjectId: grant.subjectId },
    );
    expect(workspace.commands.map((command) => command.id)).toEqual([visible.commandId]);

    // Exact reads by id: get, output, completion wait, provider locator.
    expect(await getSessionBackgroundCommand(client.db, internal)).toBeNull();
    expect(await getSessionBackgroundCommand(client.db, visible)).not.toBeNull();
    await expect(readSessionBackgroundCommandOutput(client.db, internal)).rejects.toThrow(
      "Background command not found",
    );
    expect(await observeSessionBackgroundCommandCompletion(client.db, internal)).toBeNull();
    expect(await runningConnectedCommandLocator(client.db, internal)).toBeNull();

    // Activity the session list and stop controls count.
    const activity = await backgroundCommandActivityForSessions(client.db, {
      ...scope,
      sessionIds: [session.id],
    });
    // Only the ordinary command counts.
    expect(activity.get(session.id)).toMatchObject({ count: 1, state: "running" });

    // Nobody can stop it as a command: one by id, or all of a session's.
    expect(
      await requestSessionBackgroundCommandCancellation(client.db, {
        ...internal,
        subjectId: grant.subjectId,
      }),
    ).toEqual({ command: null, accepted: false });
    const rowState = async () =>
      (
        await shared.admin<
          { value: unknown }[]
        >`select jsonb_build_object('state', state, 'by', cancel_requested_by, 'at', cancel_requested_at) as value from session_background_commands where id=${recorded.id}`
      )[0]!.value;
    const before = await rowState();
    const cancelled = await withWorkspaceRls(client.db, scope.workspaceId, (db) =>
      requestSessionBackgroundCommandCancellationsInTransaction(db, {
        workspaceId: scope.workspaceId,
        rootSessionIds: [session.id],
        subjectId: grant.subjectId,
      }),
    );
    // Only the ordinary command was asked to stop; the internal row is as it was.
    expect(cancelled).toBe(1);
    expect(await rowState()).toEqual(before);

    // Its output (the job's receipt) is no session event; only the end of it
    // is kept on its own row, for the reconciler, once it is settled.
    const published: unknown[] = [];
    const capture = createConnectedCommandOutputCapture(
      client.db,
      { ...scope, sessionId: session.id },
      async (events) => {
        published.push(...events);
      },
    );
    const receipt = `__RECEIPT__\timport\t${opId}\tcreated\t3\t${"f".repeat(64)}\tdownloads/a.bin\n`;
    await capture(recorded.id, [
      { sequence: "1", stream: "stdout", chunk: "x".repeat(5_000) },
      { sequence: "2", stream: "stdout", chunk: receipt },
    ]);
    expect(published).toEqual([]);
    expect(await eventCount(session.id)).toBe(eventsBefore);
    expect(await readWorkspaceTransferCommandOutput(client.db, internal)).toBeNull();
    expect(await readWorkspaceTransferCommandOutput(client.db, visible)).toBeNull();

    // Its settlement appends no event and wakes nobody, and leaves no result
    // for the next turn to claim.
    const settled = await settleConnectedMachineSessionBackgroundCommand(client.db, {
      ...internal,
      ...machine,
      opId,
      outcome: "exited",
      exitCode: 0,
      reason: "op_exit",
    });
    expect(settled?.events ?? []).toEqual([]);
    expect(settled?.wakes ?? []).toEqual([]);
    expect(await eventCount(session.id)).toBe(eventsBefore);
    const claimed = await claimPendingBackgroundCommandResults(client.db, {
      ...scope,
      sessionId: session.id,
      maxBytes: 64 * 1024,
    });
    expect(claimed.map((result) => result.commandId)).not.toContain(recorded.id);
    const [final] = await shared.admin<
      { state: string }[]
    >`select state from session_background_commands where id=${recorded.id}`;
    expect(final!.state).toBe("exited");
    const tail = await readWorkspaceTransferCommandOutput(client.db, internal);
    expect(tail).toHaveLength(4_096);
    expect(tail!.endsWith(receipt)).toBeTrue();
    expect(await readWorkspaceTransferCommandOutput(client.db, visible)).toBeNull();
  });
}
