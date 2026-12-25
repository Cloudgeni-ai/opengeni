import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  controlHumanWorkspace,
  type ApiRouteDeps,
  type SessionWorkflowClient,
} from "@opengeni/core";
import {
  allAgentCapabilities,
  noneAgentCapabilities,
  SessionRealtimeInboundEntry,
  signDelegatedAccessToken,
} from "@opengeni/contracts";
import { CAPACITY_WAIT_REASONS } from "@opengeni/contracts/subscription-capacity-wait";
import {
  activateSessionRealtimeConnectionInTransaction,
  applyCreditLedgerEntry,
  bootstrapWorkspace,
  claimSessionRealtimeConnectionInTransaction,
  claimSessionWorkForAttempt,
  completeSessionRealtimeConnectionInTransaction,
  connectSubscriptionCoreAntigravityConnection,
  createConnection,
  createDb,
  createOrganizationModelProviderCustomModel,
  createSession,
  createWorkspaceProviderCustomModel,
  endSessionRealtimeForPrivateTransitionInTransaction,
  projectSessionRealtimeDelegationTerminalInTransaction,
  resolveSessionAppActionAuthority,
  upsertOrganizationModelProviderConnection,
  upsertWorkspaceModelPolicy,
  withBillingOriginOverride,
  withSessionRlsActorContext,
  withWorkspaceSessionActivityRls,
  workspaceProviderApiKeyConnectionSpec,
  type DbClient,
  type SessionActivityDatabase,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { Hono } from "hono";

import { lockSessionForVisibilityWork } from "../../../packages/db/src/session-visibility-work";
import { registerSessionRoutes } from "../src/routes/sessions";

const DELEGATION_SECRET = "session-realtime-work-secret-with-32-bytes";
const settings = testSettings({
  productAccessMode: "managed",
  delegationSecret: DELEGATION_SECRET,
});

let shared: SharedTestDatabase;
let client: DbClient;
let workflowClient: SessionWorkflowClient;
let app: Hono;
/** The same routes on a deployment that sells credits and offers every subscription. */
let paidApp: Hono;
/** Both deployments again, with a monthly limit of two agent runs per workspace. */
let cappedApp: Hono;
let cappedPaidApp: Hono;

setDefaultTimeout(60_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("api-session-realtime-work");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
  const noop = async () => undefined;
  workflowClient = new Proxy({} as SessionWorkflowClient, { get: () => noop });
  const routes = (appSettings: typeof settings) => {
    const hono = new Hono();
    hono.use("*", async (_c, next) => withBillingOriginOverride("app", next));
    registerSessionRoutes(hono, {
      settings: appSettings,
      db: client.db,
      bus: new MemoryEventBus(),
      workflowClient,
      githubStateSecret: "test",
      objectStorage: null,
      documentIndexer: { indexDocument: noop },
      getDocumentServices: () => ({}) as never,
    } as unknown as ApiRouteDeps);
    return hono;
  };
  app = routes(settings);
  const paidSettings: typeof settings = {
    ...settings,
    billingMode: "stripe",
    usageLimitsMode: "managed",
    codexSubscriptionEnabled: true,
    claudeSubscriptionEnabled: true,
    antigravitySubscriptionEnabled: true,
    antigravitySubscriptionModels: ["gemini-3-flash"],
    antigravityClientVersion: "1.2.3",
    antigravityClientBuild: "1000000001",
  };
  paidApp = routes(paidSettings);
  const runCap = { staticUsageLimitsJson: JSON.stringify({ maxMonthlyAgentRunsPerWorkspace: 2 }) };
  cappedApp = routes({ ...settings, usageLimitsMode: "static", ...runCap });
  cappedPaidApp = routes({ ...paidSettings, ...runCap });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type Outbound = {
  sequence: number;
  kind: string;
  text: string;
  delegationItemId: string | null;
  payload: { channel?: string | null; code?: string; source?: string };
};

/** One chat, its composer and one live call, driven through the HTTP routes. */
class Call {
  connection = { id: "", epoch: 1 };
  version = 1;
  realtimeId = "";
  draftRevision = 0;
  /** The deployment this person's requests go to. */
  server = app;
  private readonly proof = {
    browserInstanceId: `browser-${crypto.randomUUID()}`,
    ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
  };

  private constructor(
    readonly accountId: string,
    readonly workspaceId: string,
    readonly sessionId: string,
    readonly subjectId: string,
    private headers: Record<string, string>,
  ) {}

  static async chat(): Promise<Call> {
    const suffix = crypto.randomUUID();
    const subjectId = `user:${suffix}`;
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `realtime-work-account-${suffix}`,
      accountName: "Realtime work",
      workspaceExternalSource: "test",
      workspaceExternalId: `realtime-work-workspace-${suffix}`,
      workspaceName: "Realtime work",
      subjectId,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await withSessionRlsActorContext({ subjectId }, () =>
      createSession(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        subjectId,
        createdBy: { kind: "subject", subjectId },
        createdByContext: {},
        visibility: "workspace_shared",
        initialMessage: "initial",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      }),
    );
    return new Call(
      grant.accountId,
      grant.workspaceId!,
      session.id,
      subjectId,
      await Call.headersFor(grant.accountId, grant.workspaceId!, subjectId),
    );
  }

  private static async headersFor(
    accountId: string,
    workspaceId: string,
    subjectId: string,
    signedIn = true,
  ) {
    const token = await signDelegatedAccessToken(DELEGATION_SECRET, {
      accountId,
      workspaceId,
      subjectId,
      principalKind: signedIn ? "human_session" : "service",
      permissions: ["sessions:read", "sessions:control", "workspace:read"],
      exp: Math.floor(Date.now() / 1_000) + 3_600,
    });
    return { authorization: `Bearer ${token}`, "content-type": "application/json" };
  }

  /** The same caller's requests from here on, signed in as the person or not. */
  async signIn(signedIn: boolean): Promise<void> {
    const { accountId, workspaceId, subjectId } = this;
    this.headers = await Call.headersFor(accountId, workspaceId, subjectId, signedIn);
  }

  /** Another person in the same shared chat. */
  async colleague(): Promise<Call> {
    const { accountId, workspaceId, sessionId } = this;
    const subjectId = `user:${crypto.randomUUID()}`;
    const headers = await Call.headersFor(accountId, workspaceId, subjectId);
    return new Call(accountId, workspaceId, sessionId, subjectId, headers);
  }

  /** The chat's agent configuration; an app that embeds the chat starts from "none". */
  async configure(from: "all" | "none"): Promise<void> {
    await shared.admin`update sessions set agent_config = ${{
      version: 1,
      from,
      capabilities: from === "all" ? allAgentCapabilities() : noneAgentCapabilities(),
      unavailable: [],
      identity: null,
      renderer: "opengeni",
      source: "request",
    }} where id = ${this.sessionId}`;
  }

  /** The state a refused access check leaves. */
  async block(reason: string): Promise<void> {
    await shared.admin`update sessions set status = 'requires_action', admission_block = ${{
      reason,
      sqlState: null,
      retryPolicy: "explicit_recheck",
      blockedAt: new Date().toISOString(),
      attemptId: crypto.randomUUID(),
      fence: { lastSequence: 1, controlVersion: 1 },
      previousStatus: "queued",
    }} where id = ${this.sessionId}`;
  }

  async request<T>(method: string, path: string, body: unknown): Promise<T> {
    const response = await this.server.request(
      `http://x/v1/workspaces/${this.workspaceId}/sessions/${this.sessionId}${path}`,
      { method, headers: this.headers, body: JSON.stringify(body) },
    );
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
    return JSON.parse(text) as T;
  }

  private transaction<T>(fn: (tx: SessionActivityDatabase) => Promise<T>): Promise<T> {
    return withWorkspaceSessionActivityRls(client.db, this.workspaceId, fn);
  }

  async start(): Promise<this> {
    const started = await this.request<{ mode: { id: string; version: number } }>(
      "POST",
      "/realtime",
      {
        ...this.proof,
        operationId: crypto.randomUUID(),
        model: "gpt-live-1-boulder-alpha",
      },
    );
    this.realtimeId = started.mode.id;
    this.version = started.mode.version;
    await this.connect(false);
    return this;
  }

  /** What the WebRTC route does around the provider's answer, without a provider. */
  async connect(rotate: boolean): Promise<void> {
    const owner = {
      workspaceId: this.workspaceId,
      sessionId: this.sessionId,
      realtimeId: this.realtimeId,
      ownerSubjectId: this.subjectId,
      ...this.proof,
      expectedVersion: this.version,
      expectedConnectionEpoch: this.connection.epoch,
      operationId: crypto.randomUUID(),
    };
    const { connection } = await this.transaction((tx) =>
      claimSessionRealtimeConnectionInTransaction(tx, { ...owner, rotate }),
    );
    await this.transaction((tx) =>
      completeSessionRealtimeConnectionInTransaction(tx, {
        ...owner,
        connectionId: connection.id,
        connectionEpoch: connection.connectionEpoch,
        sdpAnswer: "v=0\r\na=answer:test\r\n",
      }),
    );
    const active = await this.transaction((tx) =>
      activateSessionRealtimeConnectionInTransaction(tx, {
        ...owner,
        connectionId: connection.id,
        connectionEpoch: connection.connectionEpoch,
      }),
    );
    this.connection = { id: connection.id, epoch: connection.connectionEpoch };
    this.version = active.mode.version;
  }

  /** One client poll. `deliver` then acknowledges what it returned, as the client does. */
  async sync(input: { entries?: unknown[]; started?: boolean; deliver?: boolean } = {}): Promise<{
    accepted: Array<{ replay: boolean; entry: { turnId: string | null } }>;
    outbound: Outbound[];
  }> {
    const send = (body: Record<string, unknown>) =>
      this.request<{
        accepted: Array<{ replay: boolean; entry: { turnId: string | null } }>;
        outbound: Outbound[];
      }>("POST", `/realtime/${this.realtimeId}/sync`, {
        ...this.proof,
        expectedVersion: this.version,
        connectionId: this.connection.id,
        connectionEpoch: this.connection.epoch,
        ...body,
      });
    const result = await send({
      ...(input.entries ? { entries: input.entries } : {}),
      ...(input.started
        ? { providerStarted: { providerSessionId: `provider-${this.connection.epoch}` } }
        : {}),
    });
    if (input.deliver !== false && result.outbound.length > 0) {
      const sequences = result.outbound.map((entry) => entry.sequence);
      const settled = await send({
        clientAckThroughSequence: Math.max(...sequences),
        providerAckSequences: sequences,
      });
      expect(settled.outbound).toEqual([]);
    }
    return result;
  }

  delegation(words: string) {
    const id = crypto.randomUUID();
    return {
      operationId: id,
      kind: "delegation_call",
      providerEventId: `event-${id}`,
      delegationItemId: `item-${id}`,
      text: `<realtime_delegation>\n  <input>${words}</input>\n</realtime_delegation>`,
      payload: { inputTranscript: words, transcriptFenceTurnIds: [] },
    };
  }

  transcript(role: "user" | "assistant", text: string) {
    return {
      operationId: crypto.randomUUID(),
      kind: `${role}_transcript`,
      role,
      text,
      payload: { turnId: crypto.randomUUID() },
    };
  }

  /** The person hangs up. */
  async hangUp(): Promise<void> {
    await this.request("DELETE", `/realtime/${this.realtimeId}`, {
      ...this.proof,
      expectedVersion: this.version,
      reason: "user_stop",
    });
  }

  /** The call's lease is over before its client renews it, and nothing has noticed yet. */
  async lapse(): Promise<void> {
    await shared.admin`update session_realtime_modes
      set last_heartbeat_at = now() - interval '1 minute',
          lease_expires_at = now() - interval '1 second'
      where id = ${this.realtimeId}`;
  }

  async runOut(): Promise<void> {
    await this.lapse();
    await this.request("PATCH", `/realtime/${this.realtimeId}/heartbeat`, {
      ...this.proof,
      expectedVersion: this.version,
    }).catch(() => undefined);
  }

  /** The chat's starter gave it their full access. */
  async giveFullAccess(): Promise<void> {
    await shared.admin`insert into organization_agent_admin_access
      (account_id, session_admin_access_allowed) values (${this.accountId}, true)`;
    await shared.admin`insert into session_admin_access
      (session_id, account_id, workspace_id, granted_by_subject_id)
      values (${this.sessionId}, ${this.accountId}, ${this.workspaceId}, ${this.subjectId})`;
  }

  async actsAs(turnId: string) {
    const { accountId, workspaceId, sessionId } = this;
    return await resolveSessionAppActionAuthority(client.db, {
      accountId,
      workspaceId,
      sessionId,
      turnId,
    });
  }

  /** A pick in the web or mobile composer: the draft save its client sends at once. */
  async pick(policy: { model: string; reasoningEffort: string; latencyMode: string } | null) {
    const saved = await this.request<{ revision: number }>("PUT", "/composer-draft", {
      expectedRevision: this.draftRevision,
      text: "",
      annotations: [],
      resources: [],
      ...policy,
    });
    this.draftRevision = saved.revision;
  }

  async turns() {
    return await shared.admin<
      { id: string; model: string; reasoning_effort: string; latency_mode: string }[]
    >`select id, model, reasoning_effort, latency_mode from session_turns
      where session_id = ${this.sessionId} order by created_at, id`;
  }

  /** The durable state a worker leaves when no account can take the turn. */
  async park(turnId: string, reason: string, resetAt: Date | null = null) {
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update session_turns set status = 'waiting_capacity', active_attempt_id = null
        where id = ${turnId}`;
      await tx`update sessions set status = 'waiting_capacity', active_turn_id = ${turnId}
        where id = ${this.sessionId}`;
      await tx`delete from subscription_capacity_waiters where session_id = ${this.sessionId}`;
      await tx`insert into subscription_capacity_waiters (
          account_id, workspace_id, session_id, turn_id, provider, wait_reason,
          blocked_turn_generation, earliest_reset_at, updated_at)
        select account_id, workspace_id, session_id, id, 'codex', ${reason},
          execution_generation, ${resetAt}, now() from session_turns where id = ${turnId}`;
    });
  }

  /** The person's answer or approval is what the turn waits for now. */
  async ask(turnId: string) {
    await this.run(turnId, 1);
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update session_turns set status = 'requires_action' where id = ${turnId}`;
      await tx`update sessions set status = 'requires_action' where id = ${this.sessionId}`;
    });
  }

  async control(action: "pause" | "resume") {
    await this.request("POST", "/control", { action, clientEventId: crypto.randomUUID() });
  }

  /** A release: the waiter goes and the turn runs under an attempt of that age. */
  async run(turnId: string, secondsAgo: number) {
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`delete from subscription_capacity_waiters where session_id = ${this.sessionId}`;
      await tx`update session_turns set status = 'running' where id = ${turnId}`;
      await tx`update sessions set status = 'running', active_turn_id = ${turnId}
        where id = ${this.sessionId}`;
      await tx`delete from session_turn_attempts where turn_id = ${turnId}`;
      await tx`insert into session_turn_attempts (
          id, account_id, workspace_id, session_id, turn_id, execution_generation,
          temporal_workflow_id, temporal_workflow_run_id, temporal_activity_id,
          verified_control_revision, mcp_approval_policies, authority_epoch,
          authority_visibility, state, outcome, closed_at, started_at)
        values (gen_random_uuid(), ${this.accountId}, ${this.workspaceId}, ${this.sessionId},
          ${turnId}, 1, 'workflow', gen_random_uuid()::text, 'activity', 1, '{}'::jsonb, 1,
          'workspace_shared', 'closed', 'completed', now(), now() - make_interval(secs => ${secondsAgo}))`;
    });
  }

  async end(turnId: string, status: "cancelled" | "superseded", nextTurnId: string | null = null) {
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`delete from subscription_capacity_waiters where session_id = ${this.sessionId}`;
      await tx`update session_turns set status = ${status} where id = ${turnId}`;
      await tx`update sessions set status = ${nextTurnId ? "running" : "idle"},
        active_turn_id = ${nextTurnId} where id = ${this.sessionId}`;
    });
  }
}

function notices(outbound: Outbound[]) {
  return outbound.filter((entry) => entry.payload.source === "work_wait");
}

async function delegatedAndParked(reason: string, resetAt: Date | null = null) {
  const call = await (await Call.chat()).start();
  await call.sync({ started: true });
  const { accepted } = await call.sync({ entries: [call.delegation("Check the report")] });
  const turnId = accepted[0]!.entry.turnId!;
  expect((await call.sync()).outbound).toEqual([]);
  await call.park(turnId, reason, resetAt);
  return { call, turnId };
}

describe("a live voice hears that its work waits (sync route, real PostgreSQL)", () => {
  test("told once with the reason, not again while nothing changes, and when it runs again", async () => {
    const { call, turnId } = await delegatedAndParked("model_not_allowed");
    const first = notices((await call.sync()).outbound);
    expect(first).toHaveLength(1);
    expect(first[0]!.payload.channel).toBe("speakable");
    expect(first[0]!.text).toBe(
      [
        "<session_work_waiting>",
        "  <status>waiting_not_running</status>",
        "  <model>scripted-model</model>",
        "  <reason>This model is not allowed for the Codex subscriptions available here. This turn continues if that changes.</reason>",
        "  <to_continue_sooner>The user can choose another model in the chat and then ask again.</to_continue_sooner>",
        "  <instruction>The session agent's work is waiting. Nothing is running for it now. Tell the user so now, briefly, with the reason and what they can do. Until a later update says it continued, never say or imply that it is under way, being checked or nearly done. Do not delegate the same request again unless the user asks you to.</instruction>",
        "</session_work_waiting>",
      ].join("\n"),
    );
    for (let poll = 0; poll < 3; poll += 1) expect((await call.sync()).outbound).toEqual([]);

    // A release that has not held yet may fall straight back to waiting.
    await call.run(turnId, 0);
    expect((await call.sync()).outbound).toEqual([]);
    await call.park(turnId, "model_not_allowed");
    expect((await call.sync()).outbound).toEqual([]);

    await call.run(turnId, 30);
    const resumed = (await call.sync()).outbound;
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.payload.channel).toBe("speakable");
    expect(resumed[0]!.text).toStartWith("<session_work_continued>");
    expect((await call.sync()).outbound).toEqual([]);
  });

  test("names a known reset, restates only a later one silently, and speaks a new reason", async () => {
    const reset = new Date(Date.now() + 2 * 3_600_000);
    const shown = (date: Date) => `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
    const { call, turnId } = await delegatedAndParked("no_eligible_capacity", reset);
    const [first] = notices((await call.sync()).outbound);
    expect(first!.text).toContain(
      `<expected_to_continue>around ${shown(reset)}</expected_to_continue>`,
    );
    const later = new Date(reset.getTime() + 3_600_000);
    await call.park(turnId, "no_eligible_capacity", later);
    const restated = notices((await call.sync()).outbound);
    expect(restated).toHaveLength(1);
    expect(restated[0]!.payload.channel).toBeNull();
    expect(restated[0]!.text).toContain(shown(later));
    expect(restated[0]!.text).toContain("do not announce it again");
    expect((await call.sync()).outbound).toEqual([]);
    await call.park(turnId, "model_not_allowed");
    const changed = notices((await call.sync()).outbound);
    expect(changed).toHaveLength(1);
    expect(changed[0]!.payload.channel).toBe("speakable");
    expect(changed[0]!.text).not.toContain("expected_to_continue");
  });

  test("a wait that began before the call is told on its first sync", async () => {
    const call = await (await Call.chat()).start();
    await call.sync({ started: true });
    const { accepted } = await call.sync({ entries: [call.delegation("Earlier work")] });
    await call.park(accepted[0]!.entry.turnId!, "no_eligible_capacity");
    // A second call on the same chat: its own ledger has told nothing yet.
    await shared.admin`update session_realtime_modes set state = 'ended', ended_at = now(),
      end_reason = 'user_stop' where id = ${call.realtimeId}`;
    call.connection = { id: "", epoch: 1 };
    await call.start();
    expect((await call.sync({ deliver: false })).outbound).toEqual([]);
    const first = notices((await call.sync({ started: true })).outbound);
    expect(first).toHaveLength(1);
    expect(first[0]!.payload.channel).toBe("speakable");
    expect(first[0]!.text).toStartWith("<session_work_waiting>");
    expect((await call.sync()).outbound).toEqual([]);
  });

  test("a reconnect redelivers an unheard notice once and restores a heard one silently", async () => {
    const { call } = await delegatedAndParked("model_not_allowed");
    const [unheard] = (await call.sync({ deliver: false })).outbound;
    await call.connect(true);
    const redelivered = (await call.sync({ started: true })).outbound;
    expect(redelivered.map((entry) => entry.sequence)).toEqual([unheard!.sequence]);
    expect((await call.sync()).outbound).toEqual([]);

    await call.connect(true);
    const restored = (await call.sync({ started: true })).outbound;
    expect(restored).toHaveLength(1);
    expect(restored[0]!.payload.channel).toBeNull();
    expect(restored[0]!.text).toContain("do not announce it again");
    expect((await call.sync()).outbound).toEqual([]);
  });

  test("the end of the wait is told when the work stops or a newer request replaces it", async () => {
    const stopped = await delegatedAndParked("model_not_allowed");
    await stopped.call.sync();
    await stopped.call.end(stopped.turnId, "cancelled");
    const [ended] = notices((await stopped.call.sync()).outbound);
    expect(ended!.payload.channel).toBeNull();
    expect(ended!.text).toContain("<status>ended</status>");
    expect((await stopped.call.sync()).outbound).toEqual([]);

    const replaced = await delegatedAndParked("model_not_allowed");
    await replaced.call.sync();
    const next = await replaced.call.sync({
      entries: [replaced.call.delegation("Do this other thing instead")],
    });
    const nextTurnId = next.accepted[0]!.entry.turnId!;
    await replaced.call.end(replaced.turnId, "superseded", nextTurnId);
    // Whether the newer request runs is not decided yet, so nothing is claimed.
    expect((await replaced.call.sync()).outbound).toEqual([]);
    await replaced.call.run(nextTurnId, 30);
    const [replacedNotice] = notices((await replaced.call.sync()).outbound);
    expect(replacedNotice!.text).toContain("<status>replaced_and_running</status>");
    expect((await replaced.call.sync()).outbound).toEqual([]);
  });

  test("a wait whose own result reached the voice is settled without another notice", async () => {
    const { call, turnId } = await delegatedAndParked("model_not_allowed");
    const [told] = notices((await call.sync()).outbound);
    await shared.admin`insert into session_realtime_entries (
        account_id, workspace_id, session_id, realtime_id, operation_id, connection_epoch,
        sequence, direction, kind, turn_id, text, payload, client_acked_at, provider_acked_at)
      select account_id, workspace_id, session_id, realtime_id, gen_random_uuid(),
        connection_epoch, sequence + 1, direction, 'error', ${turnId}, 'Stopped.', '{}', now(), now()
      from session_realtime_entries
      where realtime_id = ${call.realtimeId} and sequence = ${told!.sequence}`;
    await call.end(turnId, "cancelled");
    expect((await call.sync()).outbound).toEqual([]);
    const [row] = await shared.admin`select text, payload #>> '{workWait,state}' as state
      from session_realtime_entries
      where realtime_id = ${call.realtimeId} and sequence = ${told!.sequence}`;
    expect(row).toEqual({ text: told!.text, state: "settled" });
    expect((await call.sync()).outbound).toEqual([]);
  });

  test("a newer request that waits too is told as its own wait", async () => {
    const { call, turnId } = await delegatedAndParked("model_not_allowed");
    await call.sync();
    const next = await call.sync({ entries: [call.delegation("Try this instead")] });
    const nextTurnId = next.accepted[0]!.entry.turnId!;
    await call.end(turnId, "superseded", nextTurnId);
    await call.park(nextTurnId, "model_not_allowed");
    const told = notices((await call.sync()).outbound);
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toStartWith("<session_work_waiting>");
    expect((await call.sync()).outbound).toEqual([]);
  });

  test("a refused request is told as replaced once a newer one has read it", async () => {
    const call = await (await Call.chat()).start();
    await call.sync({ started: true });
    const { accepted } = await call.sync({ entries: [call.delegation("Check the report")] });
    const refusedTurnId = accepted[0]!.entry.turnId!;
    // What a refused claim leaves.
    await shared.admin`update session_turns
      set metadata = metadata || '{"claimRefusal":"refused"}'::jsonb where id = ${refusedTurnId}`;
    await call.block("personal_resource_grant_required");
    expect(notices((await call.sync()).outbound)[0]!.text).toContain("waiting_not_running");

    const next = await call.sync({ entries: [call.delegation("Do this instead")] });
    const nextTurnId = next.accepted[0]!.entry.turnId!;
    const claimed = await claimSessionWorkForAttempt(client.db, call.workspaceId, {
      sessionId: call.sessionId,
      workflowId: `session-${call.sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(claimed).toMatchObject({ action: "claimed", turn: { id: nextTurnId } });
    const [refused] = await shared.admin`select status from session_turns
      where id = ${refusedTurnId}`;
    expect(refused!.status).toBe("superseded");
    await call.run(nextTurnId, 30);
    const [replaced] = notices((await call.sync()).outbound);
    expect(replaced!.text).toContain("<status>replaced_and_running</status>");
    expect((await call.sync()).outbound).toEqual([]);
  });

  test("a request the chat's access check holds back is told with its reason", async () => {
    const call = await (await Call.chat()).start();
    await call.sync({ started: true });
    await call.sync({ entries: [call.delegation("Use my machine")] });
    await call.block("personal_resource_grant_required");
    const [told] = notices((await call.sync()).outbound);
    expect(told!.text).toContain("personal resource that is not allowed for this chat");
    expect(told!.text).not.toContain("choose another model");
    expect((await call.sync()).outbound).toEqual([]);
  });
});

/** What an app that hides its model must never have said to its users. */
const INTERNAL_NAMES =
  /model|provider|subscription|account|credit|codex|claude|anthropic|openai|chatgpt|gpt|grok|xai|antigravity|scripted|\bplan|\bpin/i;

describe("a chat whose agent may not talk about its model (sync route, real PostgreSQL)", () => {
  test("hears every wait and refusal without internal names", async () => {
    const reset = new Date(Date.now() + 2 * 3_600_000);
    for (const reason of [...CAPACITY_WAIT_REASONS, "a_later_reason"]) {
      const { call, turnId } = await delegatedAndParked("no_eligible_capacity");
      await call.configure("none");
      await call.park(turnId, reason, reset);
      const [told] = notices((await call.sync()).outbound);
      expect(told!.payload.channel).toBe("speakable");
      expect(told!.text).toContain("<status>waiting_not_running</status>");
      expect(told!.text).toMatch(/<reason>[^<]+<\/reason>/);
      // The routing details a client receives are internal too.
      expect(JSON.stringify(told!.payload) + told!.text).not.toMatch(INTERNAL_NAMES);
    }
    for (const reason of [
      "initiator_membership_required",
      "personal_resource_grant_required",
      "database_claim_rejected",
    ]) {
      const call = await (await Call.chat()).start();
      await call.configure("none");
      await call.sync({ started: true });
      await call.sync({ entries: [call.delegation("Do it")] });
      await call.block(reason);
      const [told] = notices((await call.sync()).outbound);
      expect(JSON.stringify(told!.payload) + told!.text).not.toMatch(INTERNAL_NAMES);
    }
    const call = await (await Call.chat()).start();
    await call.configure("none");
    await call.sync({ started: true });
    await upsertWorkspaceModelPolicy(client.db, {
      accountId: call.accountId,
      workspaceId: call.workspaceId,
      allowedProviders: null,
      allowedModels: ["gpt-5.6-luna"],
      updatedBySubjectId: call.subjectId,
    });
    const refused = await call.sync({ entries: [call.delegation("Do it")] });
    expect(refused.outbound).toHaveLength(1);
    expect(refused.outbound[0]!.text).toStartWith("This request was not started: ");
    expect(refused.outbound[0]!.text).not.toMatch(INTERNAL_NAMES);
    expect(await call.turns()).toHaveLength(0);
  });

  test("hears the reset, how the wait ends, and nothing when only the hidden cause changes", async () => {
    const reset = new Date(Date.now() + 2 * 3_600_000);
    const { call, turnId } = await delegatedAndParked("no_eligible_capacity", reset);
    await call.configure("none");
    const [first] = notices((await call.sync()).outbound);
    expect(first!.text).toContain("It continues by itself.");
    expect(first!.text).toContain("<expected_to_continue>around ");
    await call.park(turnId, "codex_rate_limited", reset);
    expect((await call.sync()).outbound).toEqual([]);
    await call.park(turnId, "model_not_allowed");
    const [changed] = notices((await call.sync()).outbound);
    expect(changed!.payload.channel).toBe("speakable");
    expect(changed!.text).toContain("someone who manages the app");
    expect(changed!.text).not.toContain("expected_to_continue");
  });

  test("an agent that may talk about its model keeps the full wording", async () => {
    const { call } = await delegatedAndParked("model_not_allowed");
    await call.configure("all");
    const [told] = notices((await call.sync()).outbound);
    expect(told!.text).toContain("<model>scripted-model</model>");
    expect(told!.text).toContain("not allowed for the Codex subscriptions");
    expect(told!.text).toContain("choose another model");
  });
});

describe("a voice delegation uses the composer's selection (sync route, real PostgreSQL)", () => {
  test("follows the chat without a pick, and each pick made during the call", async () => {
    const call = await (await Call.chat()).start();
    await call.sync({ started: true });
    await call.sync({ entries: [call.delegation("First")] });
    await call.pick({ model: "gpt-5.6-terra", reasoningEffort: "high", latencyMode: "fast" });
    await call.sync({ entries: [call.delegation("Second")] });
    await call.pick({ model: "gpt-5.6-luna", reasoningEffort: "low", latencyMode: "standard" });
    const third = call.delegation("Third");
    await call.sync({ entries: [third] });
    // An exact retry of an accepted request keeps its turn, whatever is picked now.
    await call.pick({ model: "gpt-5.6-sol", reasoningEffort: "high", latencyMode: "standard" });
    expect((await call.sync({ entries: [third] })).accepted[0]!.replay).toBe(true);
    // The same words again, with another model picked, are a new request.
    await call.sync({ entries: [call.delegation("Third")] });
    const turns = await call.turns();
    expect(turns.map((turn) => [turn.model, turn.reasoning_effort, turn.latency_mode])).toEqual([
      ["scripted-model", "medium", "standard"],
      ["gpt-5.6-terra", "high", "fast"],
      ["gpt-5.6-luna", "low", "standard"],
      ["gpt-5.6-sol", "high", "standard"],
    ]);
  });

  test("follows the caller's own pick in a shared chat, not another person's", async () => {
    const call = await (await Call.chat()).start();
    await call.sync({ started: true });
    const colleague = await call.colleague();
    await colleague.pick({
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      latencyMode: "standard",
    });
    await call.sync({ entries: [call.delegation("Before my own pick")] });
    await call.pick({ model: "gpt-5.6-luna", reasoningEffort: "low", latencyMode: "standard" });
    await colleague.pick({ model: "gpt-5.6-terra", reasoningEffort: "high", latencyMode: "fast" });
    await call.sync({ entries: [call.delegation("After it")] });
    expect((await call.turns()).map((turn) => turn.model)).toEqual([
      "scripted-model",
      "gpt-5.6-luna",
    ]);
    const drafts = await shared.admin`select model from composer_drafts
      where session_id = ${call.sessionId} order by model`;
    expect(drafts.map((draft) => draft.model)).toEqual(["gpt-5.6-luna", "gpt-5.6-terra"]);
  });

  test("a pick this workspace refuses starts nothing and the voice is told why", async () => {
    const call = await (await Call.chat()).start();
    await call.sync({ started: true });
    await call.pick({ model: "gpt-5.6-terra", reasoningEffort: "high", latencyMode: "standard" });
    await upsertWorkspaceModelPolicy(client.db, {
      accountId: call.accountId,
      workspaceId: call.workspaceId,
      allowedProviders: null,
      allowedModels: ["scripted-model", "gpt-5.6-luna"],
      updatedBySubjectId: call.subjectId,
    });
    const refused = call.delegation("Do it");
    const result = await call.sync({ entries: [refused], deliver: false });
    expect(result.accepted[0]!.entry.turnId).toBeNull();
    expect(result.outbound).toHaveLength(1);
    expect(result.outbound[0]).toMatchObject({
      kind: "error",
      delegationItemId: refused.delegationItemId,
      payload: { code: "delegation_refused" },
      text: 'This request was not started: model "gpt-5.6-terra" is not allowed by this workspace\'s model policy. Nothing is running for it. Tell the user the reason. They can choose another model in the chat, or resolve the reason, and then ask again.',
    });
    expect(await call.turns()).toHaveLength(0);
    // The client's retry neither repeats the refusal nor fails the call.
    const retried = await call.sync({ entries: [refused] });
    expect(retried.accepted[0]!.replay).toBe(true);
    expect(retried.outbound).toHaveLength(1);

    await call.pick({ model: "gpt-5.6-luna", reasoningEffort: "low", latencyMode: "standard" });
    await call.sync({ entries: [call.delegation("Do it")] });
    expect((await call.turns()).map((turn) => turn.model)).toEqual(["gpt-5.6-luna"]);
  });
});

const PAUSED_REASON =
  "  <reason>The chat is paused, so this work is held. It continues when someone resumes the chat.</reason>";

describe("a paused chat (sync route, real PostgreSQL)", () => {
  test("replaces a promised reset silently, says nothing twice, and follows the resume", async () => {
    const reset = new Date(Date.now() + 2 * 3_600_000);
    const { call, turnId } = await delegatedAndParked("no_eligible_capacity", reset);
    expect(notices((await call.sync()).outbound)[0]!.text).toContain("expected_to_continue");
    await call.control("pause");
    const paused = notices((await call.sync()).outbound);
    expect(paused).toHaveLength(1);
    expect(paused[0]!.payload.channel).toBeNull();
    expect(paused[0]!.text).toBe(
      [
        "<session_work_waiting>",
        "  <status>waiting_not_running</status>",
        PAUSED_REASON,
        "  <instruction>The session agent's work is waiting. Nothing is running for it now. The user may already know: do not announce it again, but answer from it. Until a later update says it continued, never say or imply that it is under way, being checked or nearly done. Do not delegate the same request again unless the user asks you to.</instruction>",
        "</session_work_waiting>",
      ].join("\n"),
    );
    expect((await call.sync()).outbound).toEqual([]);
    await call.control("resume");
    expect((await call.sync()).outbound).toEqual([]);
    // Resumed into the same shortage: its reset holds again.
    await call.park(turnId, "no_eligible_capacity", reset);
    const [again] = notices((await call.sync()).outbound);
    expect(again!.text).toContain("expected_to_continue");
    await call.run(turnId, 30);
    expect((await call.sync()).outbound[0]!.text).toStartWith("<session_work_continued>");
  });

  test("is told aloud when the call has heard of no wait, in the same words to every chat", async () => {
    for (const from of ["all", "none"] as const) {
      const { call } = await delegatedAndParked("model_not_allowed");
      await call.configure(from);
      await call.control("pause");
      const [told] = notices((await call.sync()).outbound);
      expect(told!.payload.channel).toBe("speakable");
      expect(told!.text).toContain(PAUSED_REASON);
      expect(told!.text).not.toMatch(INTERNAL_NAMES);
    }
  });

  test("covers a pause of the parent chat or the whole workspace", async () => {
    for (const scope of ["parent", "workspace"] as const) {
      const { call } = await delegatedAndParked("no_eligible_capacity");
      await call.sync();
      if (scope === "parent") {
        const parent = await createSession(client.db, {
          accountId: call.accountId,
          workspaceId: call.workspaceId,
          initialMessage: "parent",
          resources: [],
          metadata: {},
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
        });
        await shared.admin.begin(async (tx) => {
          await tx`set local session_replication_role = replica`;
          await tx`update sessions set parent_session_id = ${parent.id} where id = ${call.sessionId}`;
        });
        await call.request("POST", `/../${parent.id}/control`, {
          action: "pause",
          clientEventId: crypto.randomUUID(),
        });
      } else {
        await controlHumanWorkspace(
          { db: client.db, bus: new MemoryEventBus(), workflowClient } as never,
          { accountId: call.accountId, workspaceId: call.workspaceId, subjectId: call.subjectId },
          { action: "pause", clientEventId: crypto.randomUUID() },
        );
      }
      const [told] = notices((await call.sync()).outbound);
      expect(told!.text).toContain(PAUSED_REASON);
    }
  });
});

describe("a released turn that waits for the person (sync route, real PostgreSQL)", () => {
  test("settles the wait without saying it runs, also when a newer request replaced it", async () => {
    const asked = await delegatedAndParked("model_not_allowed");
    await asked.call.sync();
    await asked.call.ask(asked.turnId);
    expect((await asked.call.sync()).outbound).toEqual([]);

    const replaced = await delegatedAndParked("model_not_allowed");
    await replaced.call.sync();
    const next = await replaced.call.sync({ entries: [replaced.call.delegation("Do that")] });
    const nextTurnId = next.accepted[0]!.entry.turnId!;
    await replaced.call.end(replaced.turnId, "superseded", nextTurnId);
    await replaced.call.ask(nextTurnId);
    expect((await replaced.call.sync()).outbound).toEqual([]);

    for (const { call } of [asked, replaced]) {
      const states = await shared.admin`select payload #>> '{workWait,state}' as state
        from session_realtime_entries
        where realtime_id = ${call.realtimeId} and payload ->> 'source' = 'work_wait'`;
      expect(states.map((row) => row.state)).toEqual(["settled"]);
    }
  });
});

/** One chat on a deployment that sells credits, with every kind of model connected. */
async function paidChat(credits: boolean): Promise<Call> {
  const call = await Call.chat();
  call.server = paidApp;
  const { accountId, workspaceId, subjectId } = call;
  const [personal] = await shared.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${accountId}, 'Personal') returning id`;
  await shared.admin`
    insert into organization_memberships (account_id, subject_id, role, status, personal_workspace_id)
    values (${accountId}, ${subjectId}, 'owner', 'active', ${personal!.id})
    on conflict (account_id, subject_id) do update set role = 'owner', status = 'active'`;
  await shared.admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, role)
    values (${accountId}, ${workspaceId}, ${subjectId}, 'owner') on conflict do nothing`;
  // The person joined before they opened the chat.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set owner_subject_id = ${subjectId},
        owner_organization_membership_id = (select id from organization_memberships
          where account_id = ${accountId} and subject_id = ${subjectId})
      where id = ${call.sessionId}`;
  });
  if (credits) {
    await applyCreditLedgerEntry(client.db, {
      accountId,
      workspaceId,
      type: "grant",
      amountMicros: 50_000_000,
      sourceType: "test",
      sourceId: accountId,
      idempotencyKey: `credit:${accountId}`,
      metadata: {},
    });
  }
  for (const [providerKind, upstreamModelId] of [
    ["vercel_gateway", "anthropic/claude-sonnet-4.6"],
    ["anthropic", "claude-fixture-model"],
    ["claude_subscription", "claude-sonnet-5-5"],
  ] as const) {
    // A Claude subscription is connected per test, not by an API key.
    if (providerKind !== "claude_subscription") {
      const spec = workspaceProviderApiKeyConnectionSpec(providerKind);
      await createConnection(client.db, {
        accountId,
        workspaceId,
        subjectId: null,
        kind: "api_key",
        providerDomain: spec.providerDomain,
        metadata: { credentialRole: spec.credentialRole },
        credentialEncrypted: "never-read",
        createdBySubjectId: subjectId,
      });
    }
    await createWorkspaceProviderCustomModel(client.db, {
      accountId,
      workspaceId,
      providerKind,
      upstreamModelId,
      operationId: crypto.randomUUID(),
      requestHash: "a".repeat(64),
      createdBySubjectId: subjectId,
    });
  }
  await upsertOrganizationModelProviderConnection(client.db, {
    organizationId: accountId,
    actorSubjectId: subjectId,
    providerKind: "opper",
    credentialEncrypted: "never-read",
    credentialDigest: "digest",
    operationId: crypto.randomUUID(),
  });
  await createOrganizationModelProviderCustomModel(client.db, {
    organizationId: accountId,
    actorSubjectId: subjectId,
    providerKind: "opper",
    upstreamModelId: "aws/claude-sonnet-4-6-eu",
    operationId: crypto.randomUUID(),
  });
  return call;
}

async function connectSubscription({ accountId, workspaceId, subjectId }: Call, provider: string) {
  if (provider !== "antigravity") {
    await shared.admin`insert into subscription_connections (
        account_id, provider, kind, credential_encrypted, ownership, scope_kind,
        provider_account_id, plan_type, provider_state, last_refresh_at)
      values (${accountId}, ${provider}, 'subscription', 'never-read', 'shared', 'organization',
        ${crypto.randomUUID()}, 'pro', '{}'::jsonb, now())`;
    return;
  }
  // Only ever a person's own, allowed here for shared chats.
  const [membership] = await shared.admin<{ workspace: string }[]>`
    select personal_workspace_id as workspace from organization_memberships
    where account_id = ${accountId} and subject_id = ${subjectId}`;
  const connected = await connectSubscriptionCoreAntigravityConnection(client.db, {
    accountId,
    workspaceId: membership!.workspace,
    subjectId,
    encryptionKey: Buffer.alloc(32, 7),
    signIn: {
      subject: subjectId,
      email: "owner@example.test",
      expiresAt: new Date(Date.now() + 3_600_000),
      plan: "standard",
      tokens: { accessToken: "access", refreshToken: "refresh", projectId: "project" },
      modelIds: ["antigravity/gemini-3-flash"],
    },
  });
  if (connected.kind !== "connected") throw new Error(connected.reason);
  await shared.admin`insert into organization_user_resource_grants (
      account_id, authority_id, owner_organization_membership_id, workspace_id, action, mode,
      context)
    select account_id, authority_id, owner_organization_membership_id, ${workspaceId},
      'subscription_connection.use', 'always', 'workspace_shared'
    from subscription_connections where id = ${connected.id}`;
}

const WORKSPACE_GATEWAY_MODEL = "workspace-gateway/anthropic/claude-sonnet-4.6";
const CLAUDE_MODEL = "workspace-claude-subscription/claude-sonnet-5-5";
const NOT_SERVED = "Your Antigravity subscription cannot serve this model here";
const REFUSED = /^This request was not started: (.*?)\.? Nothing is running for it\./s;

describe("a request is admitted alike when typed and when spoken (routes, real PostgreSQL)", () => {
  /** Expected without credits, then with them; `null` is accepted. */
  const table: Array<[kind: string, model: string, connect: string | null, ...(string | null)[]]> =
    [
      ["deployment", "gpt-5.6-terra", null, "No credits available", null],
      ["workspace gateway", WORKSPACE_GATEWAY_MODEL, null, null, null],
      ["own key", "workspace-anthropic/claude-fixture-model", null, null, null],
      ["organization", "organization-opper/aws/claude-sonnet-4-6-eu", null, null, null],
      ["Codex, connected", "codex/gpt-6-sol", "codex", null, null],
      ["Codex, not connected", "codex/gpt-6-sol", null, "No credits available", null],
      ["Claude, connected", CLAUDE_MODEL, "claude", null, null],
      ["Claude, not connected", CLAUDE_MODEL, null, "No credits available", null],
      ["Antigravity, connected", "antigravity/gemini-3-flash", "antigravity", null, null],
      ["Antigravity, not connected", "antigravity/gemini-3-flash", null, NOT_SERVED, NOT_SERVED],
    ];

  async function typed(call: Call, model: string | null): Promise<string> {
    try {
      await call.request("POST", "/steer", {
        text: "Do it",
        clientEventId: crypto.randomUUID(),
        ...(model ? { model } : {}),
      });
      return "accepted";
    } catch (error) {
      const [, body] = /: \d{3} (.*)$/s.exec((error as Error).message)!;
      return body!;
    }
  }

  async function spoken(call: Call): Promise<string> {
    await call.start();
    await call.sync({ started: true });
    const result = await call.sync({ entries: [call.delegation("Do it")] });
    if (result.accepted[0]!.entry.turnId) return "accepted";
    return REFUSED.exec(result.outbound[0]!.text)![1]!;
  }

  for (const [kind, model, connect, ...expected] of table) {
    test(`${kind}, without and with credits`, async () => {
      for (const credits of [false, true]) {
        const [writer, speaker] = [await paidChat(credits), await paidChat(credits)];
        if (connect) {
          await connectSubscription(writer, connect);
          await connectSubscription(speaker, connect);
        }
        await speaker.pick({ model, reasoningEffort: "medium", latencyMode: "standard" });
        const [written, said] = [await typed(writer, model), await spoken(speaker)];
        expect(written).toContain(said);
        expect(said).toStartWith(expected[credits ? 1 : 0] ?? "accepted");
      }
    });
  }

  test("a chat on a workspace's own model needs no credits, with no pick", async () => {
    const call = await paidChat(false);
    await shared.admin`update sessions set model = ${WORKSPACE_GATEWAY_MODEL}
      where id = ${call.sessionId}`;
    expect(await spoken(call)).toBe("accepted");
    expect(await typed(call, null)).toBe("accepted");
  });
});

describe("a voice call acts for the person speaking (routes, real PostgreSQL)", () => {
  /** The end of a call the voice did not pass on during it. */
  const rest = (call: Call) => ({ entries: [call.transcript("user", "And archive the old one")] });
  const lastTurn = async (call: Call) => (await call.turns()).at(-1)!.id;

  test("with the chat's full access, for each request and for what was said last", async () => {
    const call = await Call.chat();
    await call.giveFullAccess();
    await call.start();
    await call.sync({ started: true });
    const { accepted } = await call.sync({ entries: [call.delegation("Rename the workspace")] });
    const requested = accepted[0]!.entry.turnId!;
    // What they said is their own message.
    const own = { kind: "full_access", subjectId: call.subjectId, sentByPerson: true } as const;
    expect(await call.actsAs(requested)).toEqual(own);
    await call.sync(rest(call));
    await call.hangUp();
    const handedOff = await lastTurn(call);
    expect(handedOff).not.toBe(requested);
    expect(await call.actsAs(handedOff)).toEqual(own);
  });

  test("also when the call only had a hand-off, or ran out without a hang-up", async () => {
    const short = await Call.chat();
    await short.giveFullAccess();
    await short.start();
    await short.sync({ started: true });
    await short.sync(rest(short));
    await short.hangUp();
    expect(await short.actsAs(await lastTurn(short))).toMatchObject({ kind: "full_access" });

    const lost = await Call.chat();
    await lost.giveFullAccess();
    await lost.start();
    await lost.sync({ started: true });
    const { accepted } = await lost.sync({ entries: [lost.delegation("Rename it")] });
    await lost.sync(rest(lost));
    await lost.runOut();
    const handedOff = await lastTurn(lost);
    expect(handedOff).not.toBe(accepted[0]!.entry.turnId!);
    expect(await lost.actsAs(handedOff)).toMatchObject({ kind: "full_access" });
  });

  test("never with another person's full access", async () => {
    const owner = await Call.chat();
    await owner.giveFullAccess();
    const colleague = await owner.colleague();
    await shared.admin`insert into workspace_memberships (account_id, workspace_id, subject_id)
      values (${owner.accountId}, ${owner.workspaceId}, ${colleague.subjectId})`;
    await colleague.start();
    await colleague.sync({ started: true });
    const { accepted } = await colleague.sync({ entries: [colleague.delegation("Rename it")] });
    expect(await owner.actsAs(accepted[0]!.entry.turnId!)).toMatchObject({
      kind: "read_only",
      subjectId: colleague.subjectId,
    });
    await colleague.sync(rest(colleague));
    await colleague.hangUp();
    expect(await owner.actsAs(await lastTurn(owner))).toMatchObject({
      kind: "read_only",
      subjectId: colleague.subjectId,
    });
  });
});

describe("what a call's hand-off may do (routes, real PostgreSQL)", () => {
  const rest = (call: Call) => ({ entries: [call.transcript("user", "And archive the old one")] });
  const lastTurn = async (call: Call) => (await call.turns()).at(-1)!.id;

  /** A live call in a chat with full access, whose first request was accepted. */
  async function requested(signedIn = true): Promise<{ call: Call; turnId: string }> {
    const call = await Call.chat();
    await call.giveFullAccess();
    await call.signIn(signedIn);
    await call.start();
    await call.sync({ started: true });
    const { accepted } = await call.sync({ entries: [call.delegation("Rename the workspace")] });
    return { call, turnId: accepted[0]!.entry.turnId! };
  }

  async function refuseNext(call: Call): Promise<void> {
    await upsertWorkspaceModelPolicy(client.db, {
      accountId: call.accountId,
      workspaceId: call.workspaceId,
      allowedProviders: null,
      allowedModels: ["gpt-5.6-luna"],
      updatedBySubjectId: call.subjectId,
    });
    const refused = await call.sync({ entries: [call.delegation("And that")] });
    expect(refused.accepted[0]!.entry.turnId).toBeNull();
  }

  async function grantOf(turnId: string): Promise<string | null> {
    const [row] = await shared.admin<{ subject: string }[]>`
      select subject_id as subject from session_turn_app_action_grants where turn_id = ${turnId}`;
    return row?.subject ?? null;
  }

  test("nothing when the chat becomes private, also when the call had already run out", async () => {
    for (const lapsed of [false, true]) {
      const { call, turnId } = await requested();
      expect(await grantOf(turnId)).toBe(call.subjectId);
      await call.sync(rest(call));
      if (lapsed) await call.lapse();
      await withWorkspaceSessionActivityRls(client.db, call.workspaceId, async (tx) => {
        const lock = await lockSessionForVisibilityWork(tx, call);
        await endSessionRealtimeForPrivateTransitionInTransaction(tx, lock!.session);
      });
      const [ended] = await shared.admin<{ reason: string }[]>`
        select end_reason as reason from session_realtime_modes where id = ${call.realtimeId}`;
      expect(ended!.reason).toBe(lapsed ? "lease_expired" : "authority_revoked");
      const handedOff = await lastTurn(call);
      expect(handedOff).not.toBe(turnId);
      expect(await grantOf(handedOff)).toBeNull();
      expect(await call.actsAs(handedOff)).not.toMatchObject({ kind: "full_access" });
    }
  });

  test("the speaker's access when the call's last request was refused", async () => {
    const { call, turnId } = await requested();
    await refuseNext(call);
    await call.sync(rest(call));
    await call.runOut();
    const handedOff = await lastTurn(call);
    expect(handedOff).not.toBe(turnId);
    expect(await call.actsAs(handedOff)).toEqual({
      kind: "full_access",
      subjectId: call.subjectId,
      sentByPerson: true,
    });
  });

  test("nothing when the hang-up itself has no access, whatever an earlier request had", async () => {
    const { call, turnId } = await requested();
    await call.sync(rest(call));
    await call.signIn(false);
    await call.hangUp();
    const handedOff = await lastTurn(call);
    expect(handedOff).not.toBe(turnId);
    expect(await grantOf(handedOff)).toBeNull();
    expect(await call.actsAs(handedOff)).not.toMatchObject({ kind: "full_access" });
  });

  test("never more than the call's own requests had", async () => {
    // Its only accepted request came without a signed-in person.
    const { call } = await requested(false);
    await call.signIn(true);
    await refuseNext(call);
    await call.sync(rest(call));
    await call.runOut();
    expect(await grantOf(await lastTurn(call))).toBeNull();

    // A colleague's own call takes nothing from the owner's earlier one.
    const { call: owner } = await requested();
    await owner.hangUp();
    const colleague = await owner.colleague();
    await shared.admin`insert into workspace_memberships (account_id, workspace_id, subject_id)
      values (${owner.accountId}, ${owner.workspaceId}, ${colleague.subjectId})`;
    await colleague.start();
    await colleague.sync({ started: true });
    await refuseNext(colleague);
    await colleague.sync(rest(colleague));
    await colleague.runOut();
    const handedOff = await lastTurn(owner);
    expect(await grantOf(handedOff)).toBeNull();
    expect(await owner.actsAs(handedOff)).not.toMatchObject({ kind: "full_access" });
  });

  test("nothing from the same person's earlier call in the chat", async () => {
    const { call, turnId } = await requested();
    expect(await grantOf(turnId)).toBe(call.subjectId);
    await call.hangUp();
    const before = await lastTurn(call);
    await call.start();
    await call.sync({ started: true });
    await refuseNext(call);
    await call.sync(rest(call));
    await call.runOut();
    const handedOff = await lastTurn(call);
    expect(handedOff).not.toBe(before);
    expect(await grantOf(handedOff)).toBeNull();
    expect(await call.actsAs(handedOff)).not.toMatchObject({ kind: "full_access" });
  });
});

describe("a voice request counts as one run (sync route, real PostgreSQL)", () => {
  test("once when accepted, never for a retry, a repeat or a refusal", async () => {
    const call = await (await Call.chat()).start();
    const runs = async () =>
      (
        await shared.admin`select turn_id from usage_events
          where session_id = ${call.sessionId} and event_type = 'agent_run.created'`
      ).map((row) => row.turn_id);
    await call.sync({ started: true });
    const first = call.delegation("Check it");
    const { accepted } = await call.sync({ entries: [first] });
    const turnId = accepted[0]!.entry.turnId!;
    expect(await runs()).toEqual([turnId]);
    await call.sync({ entries: [first] });
    const repeated = await call.sync({ entries: [call.delegation("Check it")] });
    expect(repeated.accepted[0]!.entry.turnId).toBe(turnId);
    expect(await runs()).toEqual([turnId]);
    await upsertWorkspaceModelPolicy(client.db, {
      accountId: call.accountId,
      workspaceId: call.workspaceId,
      allowedProviders: null,
      allowedModels: ["gpt-5.6-luna"],
      updatedBySubjectId: call.subjectId,
    });
    const refused = await call.sync({ entries: [call.delegation("And that")] });
    expect(refused.accepted[0]!.entry.turnId).toBeNull();
    expect(await runs()).toEqual([turnId]);
  });

  test("several requests in one sync each count against the monthly run limit, as typed ones do", async () => {
    const cases: Array<{ chat: () => Promise<Call>; model: string | null }> = [
      {
        // No credits sold: only the run limit applies.
        chat: async () => Object.assign(await Call.chat(), { server: cappedApp }),
        model: null,
      },
      {
        chat: async () => Object.assign(await paidChat(true), { server: cappedPaidApp }),
        model: "gpt-5.6-terra",
      },
      {
        // A subscription whose funding is checked before the transaction.
        chat: async () => {
          const call = Object.assign(await paidChat(false), { server: cappedPaidApp });
          await connectSubscription(call, "claude");
          return call;
        },
        model: CLAUDE_MODEL,
      },
      {
        // Codex is funded on acceptance, so each request was already checked
        // inside the transaction; it stays so.
        chat: async () => {
          const call = Object.assign(await paidChat(false), { server: cappedPaidApp });
          await connectSubscription(call, "codex");
          return call;
        },
        model: "codex/gpt-6-sol",
      },
    ];
    for (const { chat, model } of cases) {
      const call = await chat();
      if (model) await call.pick({ model, reasoningEffort: "medium", latencyMode: "standard" });
      await call.start();
      await call.sync({ started: true });
      const { accepted, outbound } = await call.sync({
        entries: ["One", "Two", "Three"].map((words) => call.delegation(words)),
      });
      expect({ model, accepted: accepted.map(({ entry }) => entry.turnId !== null) }).toEqual({
        model,
        accepted: [true, true, false],
      });
      const refusals = outbound.flatMap((entry) => REFUSED.exec(entry.text)?.[1] ?? []);
      expect(refusals).toEqual(["monthly agent run limit reached (2)"]);
      const [runs] = await shared.admin<{ count: number }[]>`select count(*)::int as count
        from usage_events where workspace_id = ${call.workspaceId}
          and event_type = 'agent_run.created'`;
      expect(runs!.count).toBe(2);
    }
  });
});

describe("a call's own entry on a wait notice's id (sync route, real PostgreSQL)", () => {
  /** A call whose first notice id its client may also use; about one call in eight. */
  async function callWhoseClientCanTakeNoticeId(): Promise<{ call: Call; noticeId: string }> {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const call = await (await Call.chat()).start();
      const [row] = await shared.admin<{ id: string }[]>`
        select md5(${call.realtimeId}::text || ':work_wait:1')::uuid::text as id`;
      const entry = { operationId: row!.id, kind: "interruption" };
      if (SessionRealtimeInboundEntry.safeParse(entry).success) {
        return { call, noticeId: row!.id };
      }
    }
    throw new Error("no call whose notice id is a valid client operation id");
  }

  function claim(noticeId: string, workWait: Record<string, unknown>) {
    return { operationId: noticeId, kind: "interruption", payload: { workWait } };
  }

  test("is not taken for a notice the voice heard", async () => {
    const { call, noticeId } = await callWhoseClientCanTakeNoticeId();
    await call.sync({ started: true });
    const { accepted } = await call.sync({ entries: [call.delegation("Check the report")] });
    const turnId = accepted[0]!.entry.turnId!;
    await call.sync({
      entries: [
        claim(noticeId, {
          state: "waiting",
          turnId,
          cause: "capacity:codex:model_not_allowed",
          resetsAt: null,
        }),
      ],
    });
    await call.park(turnId, "model_not_allowed");
    const told = notices((await call.sync()).outbound);
    expect(told.map((entry) => entry.payload.channel)).toEqual(["speakable"]);
    expect((await call.sync()).outbound).toEqual([]);
    await call.run(turnId, 30);
    expect(notices((await call.sync()).outbound)[0]!.text).toStartWith("<session_work_continued>");
    const ids = await shared.admin<{ ordinal: number }[]>`
      select ordinal from session_realtime_entries, generate_series(1, 4) as ordinal
      where realtime_id = ${call.realtimeId} and payload->>'source' = 'work_wait'
        and operation_id = md5(${call.realtimeId}::text || ':work_wait:' || ordinal)::uuid
      order by ordinal`;
    expect(ids.map(({ ordinal }) => ordinal)).toEqual([2, 3]);
  });

  test("taken before the provider started, does not break the call's syncs", async () => {
    const { call, noticeId } = await callWhoseClientCanTakeNoticeId();
    await call.sync({
      entries: [claim(noticeId, { state: "waiting", turnId: "not-a-turn", cause: "x" })],
    });
    expect((await call.sync({ started: true })).outbound).toEqual([]);
    const { accepted } = await call.sync({ entries: [call.delegation("Check the report")] });
    await call.park(accepted[0]!.entry.turnId!, "model_not_allowed");
    expect(notices((await call.sync()).outbound)).toHaveLength(1);
  });
});

describe("a delegated turn that failed after it started (real PostgreSQL)", () => {
  const error = "Codex rate limit: gpt-6-sol is not available for account a@example.test";
  async function failed(from: "all" | "none", live: boolean) {
    const call = await (await Call.chat()).start();
    await call.configure(from);
    await call.sync({ started: true });
    const { accepted } = await call.sync({ entries: [call.delegation("Do it")] });
    const turnId = accepted[0]!.entry.turnId!;
    // Work the voice did not hand over reaches it through the chat instead.
    if (!live)
      await shared.admin`update session_realtime_entries set turn_id = null
        where realtime_id = ${call.realtimeId} and turn_id = ${turnId}`;
    await withWorkspaceSessionActivityRls(client.db, call.workspaceId, (tx) =>
      projectSessionRealtimeDelegationTerminalInTransaction(tx, {
        accountId: call.accountId,
        workspaceId: call.workspaceId,
        sessionId: call.sessionId,
        turnId,
        turnStatus: "failed",
        terminalEvent: {
          id: crypto.randomUUID(),
          type: "turn.failed",
          payload: { code: "codex_rate_limited", error },
        },
      }),
    );
    const { outbound } = await call.sync();
    expect(outbound).toHaveLength(1);
    return outbound[0]!;
  }

  test("tells why, or a neutral text where the agent may not talk about its model", async () => {
    for (const live of [true, false]) {
      const full = await failed("all", live);
      expect(full.text).toBe(error);
      expect(full.payload).toMatchObject({ code: "codex_rate_limited", terminal: { error } });
      const neutral = await failed("none", live);
      expect(neutral.text).toBe(
        "This work stopped because of a problem and did not finish. Nothing is running for it. The user can ask for it again, or tell someone who manages the app.",
      );
      expect(JSON.stringify(neutral.payload)).not.toMatch(INTERNAL_NAMES);
    }
  });
});
