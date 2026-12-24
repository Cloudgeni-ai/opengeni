import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Session } from "@opengeni/contracts";
import { startPgWireProxy, type PgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { and, eq } from "drizzle-orm";
import type postgres from "postgres";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  getSession,
  getSessionEventSequence,
  getSessionModelGate,
  type DbClient,
} from "../src/index";
import {
  withSessionReadRls,
  withSessionRlsActorContext,
  withSharedReads,
  withWorkspaceRls,
} from "../src/database";
import * as schema from "../src/schema";
import { HIDDEN_ANCESTOR_DISPLAY_NAME } from "../src/session-control/ancestry";
import { evaluateSessionControl } from "../src/session-control/effective-control";
import { lockWorkspaceInferenceControl } from "../src/session-control/workspace-lock";
import { sessionMcpServerMetadataForSessions } from "../src/sessions/mcp-servers";
import {
  canonicalSessionRowsFromEventCursors,
  mapSessionWithControl,
  sessionRowWithSkillsColumns,
} from "../src/sessions/session-rows";

let shared: SharedTestDatabase;
let proxy: PgWireProxy;
let client: DbClient;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-read-together");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  proxy = await startPgWireProxy(shared.appUrl, { trace: true });
  client = createDb(proxy.url, { max: 1 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await proxy?.close();
  await shared?.release();
}, 180_000);

type Tx = postgres.TransactionSql;

/** A state as the product leaves it, without the guards around how it got there. */
async function directly(write: (tx: Tx) => Promise<unknown>) {
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await write(tx);
  });
}

type Chat = { accountId: string; workspaceId: string; id: string; parent: string | null };

async function newChat(parent?: Chat, sibling = false): Promise<Chat> {
  const name = `read-together-${crypto.randomUUID()}`;
  const grant = parent
    ? undefined
    : (
        await bootstrapWorkspace(client.db, {
          accountExternalSource: "test",
          accountExternalId: `account-${name}`,
          accountName: name,
          workspaceExternalSource: "test",
          workspaceExternalId: `workspace-${name}`,
          workspaceName: name,
          subjectId: "user:one",
        })
      ).workspaceGrants[0]!;
  const accountId = parent?.accountId ?? grant!.accountId;
  const workspaceId = parent?.workspaceId ?? grant!.workspaceId!;
  const { id } = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "Look at the build",
    resources: [],
    metadata: { kept: true },
    createdBy: { kind: "subject", subjectId: "user:one" },
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    ...(parent && !sibling ? { parentSessionId: parent.id } : {}),
  });
  return { accountId, workspaceId, id, parent: sibling ? null : (parent?.id ?? null) };
}

/** The same chat read one step after the other, as writers still do. */
async function stepByStep(chat: Chat): Promise<Session | null> {
  const { workspaceId, id } = chat;
  return await withSessionReadRls(client.db, { workspaceId }, async (tx) => {
    const [row] = await tx
      .select(sessionRowWithSkillsColumns)
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, id)));
    if (!row) return null;
    const [session] = await canonicalSessionRowsFromEventCursors(tx, workspaceId, [row], false);
    const servers = await sessionMcpServerMetadataForSessions(tx, workspaceId, [id]);
    return await mapSessionWithControl(tx, session!, servers.get(id) ?? []);
  });
}

async function setStatus(tx: Tx, chat: Chat, status: string, activeTurnId: string | null = null) {
  await tx`update sessions set status = ${status}, active_turn_id = ${activeTurnId}
    where id = ${chat.id}`;
}

async function insertTurn(
  tx: Tx,
  chat: Chat,
  status: string,
  options: { model?: string; finished?: boolean } = {},
): Promise<string> {
  const id = crypto.randomUUID();
  const { model = "turn-model", finished = false } = options;
  await tx`
    insert into session_turns (id, account_id, workspace_id, session_id, trigger_event_id,
      temporal_workflow_id, status, position, prompt, model, reasoning_effort, latency_mode,
      sandbox_backend, source, initiator_kind, initiator_subject_id, initiating_human_subject_id,
      subscription_authority, finished_at)
    values (${id}, ${chat.accountId}, ${chat.workspaceId}, ${chat.id}, ${crypto.randomUUID()},
      'workflow', ${status}, (select coalesce(max(position), 0) + 1 from session_turns
        where session_id = ${chat.id}), 'prompt', ${model}, 'high', 'fast', 'none',
      'user', 'subject', 'user:one', 'user:one', '{"version": 2, "personal": []}'::jsonb,
      ${finished ? tx`clock_timestamp()` : null})`;
  return id;
}

async function startedTurn(tx: Tx, chat: Chat, model: string) {
  const id = await insertTurn(tx, chat, "running", { model });
  await tx`
    with cursor as (
      update session_event_cursors set last_sequence = last_sequence + 1
      where session_id = ${chat.id} returning last_sequence
    )
    insert into session_events (id, account_id, workspace_id, session_id, sequence, type,
      turn_id, payload)
    select gen_random_uuid(), ${chat.accountId}, ${chat.workspaceId}, ${chat.id},
      last_sequence, 'turn.started', ${id}, '{}'::jsonb from cursor`;
  return id;
}

async function pauseWorkspace(tx: Tx, chat: Chat) {
  await tx`update workspace_inference_controls set revision = revision + 1,
      workspace_state = 'paused', workspace_pause_revision = revision + 1
    where workspace_id = ${chat.workspaceId}`;
}

async function wake(tx: Tx, chat: Chat, delivered: boolean) {
  await tx`delete from session_workflow_wake_outbox where session_id = ${chat.id}`;
  await tx`insert into session_workflow_wake_outbox (session_id, account_id, workspace_id,
      temporal_workflow_id, reason, wake_revision, delivered_revision, attempts, last_error)
    values (${chat.id}, ${chat.accountId}, ${chat.workspaceId}, 'workflow', 'test', 3,
      ${delivered ? 3 : 2}, 4, 'no worker')`;
}

async function subscription(tx: Tx, chat: Chat, turnId: string, connectionId: string) {
  const { accountId, workspaceId, id } = chat;
  await tx`insert into subscription_leases (account_id, workspace_id, session_id, turn_id,
      connection_id, provider, holder_id, generation, leased_until)
    values (${accountId}, ${workspaceId}, ${id}, ${turnId}, ${connectionId}, 'codex', 'holder',
      1, clock_timestamp() + interval '1 hour')`;
  await tx`insert into subscription_session_bindings (account_id, workspace_id, session_id,
      provider, model_id, connection_id, choice)
    values (${accountId}, ${workspaceId}, ${id}, 'codex', 'codex/test', ${connectionId},
      'explicit')`;
}

async function notice(tx: Tx, chat: Chat, key: string, kind: string, delivered: boolean) {
  const { accountId, workspaceId, id, parent } = chat;
  await tx`insert into session_system_update_outbox (account_id, workspace_id, source_session_id,
      target_session_id, dedupe_key, kind, classification, source_id, summary, payload)
    values (${accountId}, ${workspaceId}, ${id}, ${parent}, ${key}, ${kind},
      ${kind === "child_terminal_result" ? "failure" : "action_required"}, ${id}, 'notice',
      '{}'::jsonb)`;
  if (delivered)
    await tx`insert into session_system_updates (account_id, workspace_id, session_id,
        dedupe_key, kind, classification, source_id, summary, payload, state,
        delivered_history_item_id)
      values (${accountId}, ${workspaceId}, ${parent}, ${key}, ${kind}, 'failure', ${id},
        'notice', '{}'::jsonb, 'delivered', ${crypto.randomUUID()})`;
}

async function organizationAgent(tx: Tx, chat: Chat) {
  const agentId = crypto.randomUUID();
  await tx`insert into agents (id, account_id, scope, visibility, name, name_key, origin,
      agent_key)
    values (${agentId}, ${chat.accountId}, 'organization', 'workspace', 'Reviewer', 'reviewer',
      'app', 'reviewer')`;
  await tx`update sessions set agent_id = ${agentId}, agent_version = 2,
    agent_overrides = '{"model": "x"}'::jsonb where id = ${chat.id}`;
}

const connection = "00000000-0000-4000-8000-0000000000c1";
const until = "2099-01-01T00:00:00.000Z";

type State = {
  child?: true;
  prepare?: (tx: Tx, chat: Chat) => Promise<unknown>;
  shows: Partial<Session>;
};

/** One chat of each kind, and what must be in its answer. */
const STATES: Record<string, State> = {
  "a new chat": { shows: { dispatchWait: null, inputWait: null, codexCurrentSelection: null } },
  "a sub-chat": { child: true, shows: { status: "idle" } },
  "a queued chat whose worker is being called": {
    prepare: async (tx, chat) => {
      await setStatus(tx, chat, "queued");
      await wake(tx, chat, false);
    },
    shows: {
      dispatchWait: expect.objectContaining({
        state: "pending",
        attempts: 4,
        lastError: "no worker",
      }),
    },
  },
  "a queued chat whose worker was called": {
    prepare: async (tx, chat) => {
      await setStatus(tx, chat, "queued");
      await wake(tx, chat, true);
    },
    shows: {
      dispatchWait: { state: "acknowledged", attempts: 0, nextAttemptAt: null, lastError: null },
    },
  },
  "a queued chat that has a turn already": {
    prepare: async (tx, chat) => {
      await setStatus(tx, chat, "queued", await insertTurn(tx, chat, "queued"));
      await wake(tx, chat, false);
    },
    shows: { dispatchWait: null },
  },
  "a queued chat in a paused workspace": {
    prepare: async (tx, chat) => {
      await setStatus(tx, chat, "queued");
      await wake(tx, chat, false);
      await pauseWorkspace(tx, chat);
    },
    shows: {
      dispatchWait: null,
      effectiveControl: expect.objectContaining({ state: "paused" }),
    },
  },
  "a chat whose newest activity only its cursor has": {
    prepare: (tx, chat) =>
      tx`update session_event_cursors set activity_at = ${until},
        activity_xid = coalesce(activity_xid, '1'::xid8) where session_id = ${chat.id}`,
    shows: { updatedAt: until },
  },
  "a running chat, on another model than its next turn": {
    prepare: async (tx, chat) =>
      setStatus(tx, chat, "running", await startedTurn(tx, chat, "turn-model")),
    shows: { model: "turn-model", reasoningEffort: "high", latencyMode: "fast" },
  },
  "a running chat on a subscription": {
    prepare: async (tx, chat) => {
      const turn = await startedTurn(tx, chat, "codex/test");
      await setStatus(tx, chat, "running", turn);
      await subscription(tx, chat, turn, connection);
    },
    shows: { codexCurrentSelection: { credentialId: connection, waiting: false } },
  },
  "a chat waiting for its subscription": {
    prepare: async (tx, chat) => {
      const turn = await insertTurn(tx, chat, "waiting_capacity", { model: "codex/test" });
      await setStatus(tx, chat, "waiting_capacity", turn);
      await subscription(tx, chat, turn, connection);
    },
    shows: { codexCurrentSelection: { credentialId: connection, waiting: true } },
  },
  "an idle chat whose agent waits": {
    prepare: async (tx, chat) => {
      const turn = await insertTurn(tx, chat, "completed", { finished: true });
      await setStatus(tx, chat, "idle");
      await tx`update sessions set input_wait_turn_id = ${turn}, input_wait_until = ${until},
        input_wait_reason = 'the build', input_wait_set_at = now() where id = ${chat.id}`;
    },
    shows: { inputWait: { deadlineAt: until, reason: "the build" } },
  },
  "the same in a paused workspace": {
    prepare: async (tx, chat) => {
      const turn = await insertTurn(tx, chat, "completed", { finished: true });
      await setStatus(tx, chat, "idle");
      await tx`update sessions set input_wait_turn_id = ${turn}, input_wait_until = ${until},
        input_wait_reason = 'the build', input_wait_set_at = now() where id = ${chat.id}`;
      await pauseWorkspace(tx, chat);
    },
    shows: { inputWait: null },
  },
  "a chat that waits for an answer": {
    prepare: async (tx, chat) =>
      setStatus(tx, chat, "requires_action", await insertTurn(tx, chat, "requires_action")),
    shows: { waitingOn: expect.objectContaining({ source: "input", subjectId: "user:one" }) },
  },
  "a sub-chat whose question its agent has": {
    child: true,
    prepare: async (tx, chat) => {
      const turn = await insertTurn(tx, chat, "requires_action");
      await setStatus(tx, chat, "requires_action", turn);
      await tx`insert into session_human_input_requests (account_id, workspace_id, session_id,
          turn_id, turn_generation, creation_attempt_id, tool_call_id, questions, held_for_agent)
        values (${chat.accountId}, ${chat.workspaceId}, ${chat.id}, ${turn}, 1,
          ${crypto.randomUUID()}, 'call', '[]'::jsonb, true)`;
      await notice(
        tx,
        chat,
        `child-requires-action:${chat.id}:${turn}:1`,
        "child_requires_action",
        false,
      );
    },
    shows: { questionWithAgent: true },
  },
  "a failed sub-chat its agent took on": {
    child: true,
    prepare: async (tx, chat) => {
      const turn = await insertTurn(tx, chat, "failed", { finished: true });
      await setStatus(tx, chat, "failed");
      await notice(
        tx,
        chat,
        `child-completion:${chat.id}:turn:${turn}`,
        "child_terminal_result",
        true,
      );
    },
    shows: { status: "failed", failureHandled: true },
  },
  "a chat with its own MCP servers": {
    prepare: async (tx, chat) =>
      tx`insert into session_mcp_servers (account_id, workspace_id, session_id, server_id, url)
        values (${chat.accountId}, ${chat.workspaceId}, ${chat.id}, 'one', 'https://one.example.test')`,
    shows: { mcpServers: [expect.objectContaining({ id: "one" })] as Session["mcpServers"] },
  },
  "a chat of an organization agent": {
    prepare: organizationAgent,
    shows: {
      agentId: null,
      orgAgent: expect.objectContaining({ key: "reviewer", name: "Reviewer", version: 2 }),
    },
  },
};

async function chatIn(name: string): Promise<Chat> {
  const { child, prepare } = STATES[name]!;
  const chat = await newChat(child ? await newChat() : undefined);
  if (prepare) await directly((tx) => prepare(tx, chat));
  return chat;
}

describe("one chat, read in few waits", () => {
  for (const [name, state] of Object.entries(STATES)) {
    test(`${name} reads the same as step by step`, async () => {
      const chat = await chatIn(name);
      const session = await getSession(client.db, chat.workspaceId, chat.id);
      expect(session).toMatchObject(state.shows);
      const expected = await stepByStep(chat);
      // Bytes, not only values: the order of the keys is part of the answer.
      const keys = Object.keys(session!);
      expect(keys.slice(keys.indexOf("updatedAt") + 1)).toEqual([
        "codexCurrentSelection",
        "dispatchWait",
        ...(session!.orgAgent ? ["orgAgent"] : []),
      ]);
      expect(JSON.stringify(session)).toBe(JSON.stringify(expected));
      expect(await getSessionModelGate(client.db, chat.workspaceId, chat.id)).toEqual({
        model: expected!.model,
        codexCompactionMode: expected!.codexCompactionMode,
      });
    });
  }

  test("it waits twice, and once for COMMIT after it answered", async () => {
    const waits = async (read: () => Promise<unknown>) => {
      for (let round = 0; round < 3; round += 1) await read();
      // Well above the client's own work between two statements.
      proxy.setDelayMs(25);
      try {
        // The answer doesn't wait for COMMIT, which may still be on its way.
        await Bun.sleep(100);
        proxy.reset();
        await read();
        await Bun.sleep(100);
        return proxy.serialWaits();
      } finally {
        proxy.setDelayMs(0);
      }
    };
    const together: Record<string, number> = {};
    for (const name of ["a new chat", "a running chat on a subscription", "a sub-chat"]) {
      const chat = await chatIn(name);
      together[name] = await waits(() => getSession(client.db, chat.workspaceId, chat.id));
      if (chat.parent) {
        const { workspaceId, parent } = chat;
        together["its parent"] = await waits(() => getSession(client.db, workspaceId, parent));
      }
    }
    const chat = await chatIn("a running chat on a subscription");
    expect({ together, stepByStep: await waits(() => stepByStep(chat)) }).toEqual({
      together: {
        "a new chat": 3,
        "a running chat on a subscription": 3,
        "a sub-chat": 3,
        "its parent": 3,
      },
      stepByStep: 10,
    });
  });

  describe("a sub-chat everybody sees, under someone's Only me chat that is paused", () => {
    let chat: Chat;
    let hidden: string;
    const asMember = <T>(read: () => Promise<T>) =>
      withSessionRlsActorContext({ subjectId: "user:two" }, read);

    beforeAll(async () => {
      const root = await newChat();
      chat = await newChat(root);
      hidden = root.id;
      await directly(
        (tx) => tx`update sessions set visibility = 'user_private', title = 'My secret plan',
          owner_subject_id = 'user:one',
          owner_organization_membership_id = ${crypto.randomUUID()},
          direct_control_state = 'paused', direct_pause_revision = 1, control_version = 1,
          direct_control_reason = 'my secret reason', direct_control_changed_by = 'user:one',
          direct_control_changed_at = now()
        where id = ${hidden}`,
      );
      expect(await asMember(() => getSession(client.db, root.workspaceId, root.id))).toBeNull();
    }, 60_000);

    test("getSession shows it paused, and nothing of the hidden chat", async () => {
      const read = () => asMember(() => getSession(client.db, chat.workspaceId, chat.id));
      // The first reads of a connection describe their statements before they run.
      for (let round = 0; round < 3; round += 1) {
        const session = await read();
        expect(session).toMatchObject({
          id: chat.id,
          effectiveControl: {
            state: "paused",
            blockers: [expect.objectContaining({ displayName: HIDDEN_ANCESTOR_DISPLAY_NAME })],
          },
        });
        expect(JSON.stringify(session)).not.toMatch(/My secret plan|my secret reason/);
        expect(JSON.stringify(session)).toBe(
          JSON.stringify(await asMember(() => stepByStep(chat))),
        );
      }
    });

    test("getSessionModelGate reads it too", async () => {
      expect(
        await asMember(() => getSessionModelGate(client.db, chat.workspaceId, chat.id)),
      ).toMatchObject({ model: "test-model" });
    });

    test("in a shared transaction no read beside it sees the hidden chat", async () => {
      const reads = await asMember(() =>
        withSharedReads(() =>
          Promise.all(
            [hidden, chat.id, hidden, chat.id, hidden].map((id) =>
              getSession(client.db, chat.workspaceId, id),
            ),
          ),
        ),
      );
      expect(reads.map((session) => session?.id ?? null)).toEqual([
        null,
        chat.id,
        null,
        chat.id,
        null,
      ]);
    });
  });

  test("an organization agent's name is read alone, and in a shared transaction not at all", async () => {
    const chat = await chatIn("a chat of an organization agent");
    const other = await newChat(chat, true);
    const [first, second] = await withSharedReads(() =>
      Promise.all([
        getSession(client.db, chat.workspaceId, chat.id),
        getSession(client.db, chat.workspaceId, other.id),
      ]),
    );
    expect(first!.orgAgent).toMatchObject({ key: "reviewer" });
    expect(second!.orgAgent).toBeUndefined();
  });

  test("a chat that isn't in the workspace is null, and one without a cursor an error", async () => {
    const chat = await newChat();
    const elsewhere = await newChat();
    expect(await getSession(client.db, elsewhere.workspaceId, chat.id)).toBeNull();
    expect(await getSession(client.db, chat.workspaceId, crypto.randomUUID())).toBeNull();
    expect(await getSessionModelGate(client.db, chat.workspaceId, crypto.randomUUID())).toBeNull();
    await directly(
      (tx) => tx`delete from session_event_cursors where session_id = ${elsewhere.id}`,
    );
    await expect(getSession(client.db, elsewhere.workspaceId, elsewhere.id)).rejects.toThrow(
      "Session event cursor invariant failed",
    );
  });

  test("a control read by a writer locks the workspace's row, or uses the one it holds", async () => {
    const chat = await newChat();
    const taken = () =>
      shared.admin`select 1 from workspace_inference_controls
        where workspace_id = ${chat.workspaceId} for update nowait`.then(
        () => false,
        (error: { code?: string }) => error.code === "55P03",
      );
    const { workspaceId, id } = chat;
    await withWorkspaceRls(client.db, workspaceId, async (tx) => {
      const free = await evaluateSessionControl(tx, workspaceId, id, { lock: "none" });
      expect({ state: free.state, taken: await taken() }).toEqual({
        state: "active",
        taken: false,
      });
      const locked = await evaluateSessionControl(tx, workspaceId, id, { lock: "share" });
      expect({ state: locked.state, taken: await taken() }).toEqual({
        state: "active",
        taken: true,
      });
      const held = await lockWorkspaceInferenceControl(tx, workspaceId, "share");
      const pause = { workspaceState: "paused" as const, workspacePauseRevision: held.revision };
      const workspaceControl = { ...held, ...pause };
      const paused = await evaluateSessionControl(tx, workspaceId, id, { workspaceControl });
      expect(paused.state).not.toBe("active");
    });
  });

  test("a pause is never older than the event number the chat is followed from", async () => {
    for (const name of ["a new chat", "a sub-chat"]) {
      const chat = await chatIn(name);
      proxy.reset();
      await getSession(client.db, chat.workspaceId, chat.id);
      const sent = proxy.statements();
      const cursor = sent.findIndex((text) => text.includes("session_event_cursors"));
      const control = sent.findIndex((text) => text.includes("workspace_inference_controls"));
      expect(cursor).toBeGreaterThan(-1);
      expect(control).toBeGreaterThan(cursor);
    }
  });

  test("a refused statement repeats the read, whichever it is", async () => {
    const chat = await chatIn("a running chat on a subscription");
    const expected = JSON.stringify(await stepByStep(chat));
    const read = async (refused?: number) => {
      proxy.reset();
      if (refused !== undefined) proxy.refuseStatement(refused);
      const session = await getSession(client.db, chat.workspaceId, chat.id);
      expect(JSON.stringify(session)).toBe(expected);
      // Until COMMIT is answered, the only connection is still in use.
      await getSessionEventSequence(client.db, chat.workspaceId, chat.id);
      return proxy.statements().map((text) => text.trim().split(/\s/)[0]!.toLowerCase());
    };
    const statements = await read();
    const commit = statements.indexOf("commit");
    expect(commit).toBeGreaterThan(7);
    for (let position = 0; position < commit; position += 1)
      expect((await read(position)).length).toBeGreaterThan(statements.length);
  });
});
