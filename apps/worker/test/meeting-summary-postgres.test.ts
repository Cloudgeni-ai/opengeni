import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as codex from "@opengeni/codex";
import { configuredModels, withCodexCatalogProvider } from "@opengeni/config";
import { projectAgentEffectiveTools } from "@opengeni/contracts";
import {
  resolveDefaultSessionModel,
  sessionEffectiveToolProjectionInput,
  swapActiveSandbox,
  updateSessionToolPolicy,
} from "@opengeni/core";
import {
  claimSessionWorkForAttempt,
  claimRecordingTranscriptVersion,
  completeRecordingTranscriptVersion,
  connectSubscriptionCoreCodexConnection,
  createDb,
  createEventSource,
  createScheduledTask,
  createRecording,
  createRecordingTranscriptVersion,
  createSession,
  encryptEnvironmentValue,
  ensureManagedAccessForUser,
  finalizeRecording,
  freezeAgentLearningPolicy,
  importRecordingTranscript,
  markRecordingDeleting,
  getRecording,
  getSessionForSubject,
  listRecordingNotes,
  markRecordingChunksUploaded,
  meetingSummaryStatus,
  reserveRecordingChunks,
  saveRecordingNote,
  setScheduledTaskEvents,
  updateWorkspaceSettings,
  withSessionRlsActorContext,
  issueSelfUserResourceGrant,
  withBillingOriginOverride,
  type DbClient,
  type SessionCreateInput,
} from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { meetingSummaryModel, startMeetingSummary } from "../src/activities/meeting-summary";
import { createRecordingActivities } from "../src/activities/recordings/activities";
import { createSessionArchiveActivities } from "../src/activities/session-archive";
import type { ControlActivityServices } from "../src/activities/types";

// The built-in meeting summary (docs/recordings.md, "Notes") against real
// PostgreSQL: one ordinary chat per ready transcript, on the model a new chat
// gets when the workspace's shared subscription accounts serve it, and none
// when the setting is off, notes exist, or no subscription account can serve.

const realDb = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const encryptionKey = Buffer.alloc(32, 41);
const settings = testSettings({
  productAccessMode: "managed",
  codexSubscriptionEnabled: true,
  environmentsEncryptionKey: encryptionKey.toString("base64"),
  sandboxBackend: "none",
});
const codexModels = configuredModels(withCodexCatalogProvider(settings)).filter((model) =>
  model.id.startsWith("codex/"),
);

let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  if (!realDb) return;
  shared = await acquireSharedTestDatabase("meeting-summary");
  if (!shared) throw new Error("Real PostgreSQL is required");
  client = createDb(shared.appUrl, { max: 6 });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

const restores: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  while (restores.length) restores.pop()!.mockRestore();
});

function serveCodex() {
  restores.push(
    spyOn(codex, "fetchCodexModels").mockResolvedValue({
      ok: true,
      status: 200,
      slugs: codexModels.map((model) => model.upstreamModelId),
    }),
  );
}

function services(overrides: Partial<typeof settings> = {}): ControlActivityServices {
  return {
    db: client.db,
    bus: new MemoryEventBus(),
    settings: { ...settings, ...overrides },
    objectStorage: null,
    wakeSessionWorkflow: null,
    signalSessionAttemptQuiesced: null,
    inspectSessionAttemptActivity: null,
  } as unknown as ControlActivityServices;
}

/** Claims the summary chat's first turn as the worker does and freezes its
 * learning policy, the first thing a run does before the model is called. */
async function freezeFirstTurnLearning(
  scope: { accountId: string; workspaceId: string },
  sessionId: string,
) {
  const [turn] = await shared!.admin<{ human: string | null; workflowId: string }[]>`
    select initiating_human_subject_id as human, temporal_workflow_id as "workflowId"
    from session_turns where session_id = ${sessionId}::uuid`;
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
    sessionId,
    workflowId: turn!.workflowId,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error(`Claim failed: ${claim.reason}`);
  const policy = await freezeAgentLearningPolicy(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    actor: {
      kind: "agent",
      sessionId,
      turnId: claim.turn.id,
      attemptId,
      executionGeneration: claim.turn.executionGeneration,
    },
  });
  return { human: turn!.human, policy };
}

async function workspace(options: { subscription: boolean; personal?: boolean }) {
  const userId = `meeting-summary-${crypto.randomUUID()}`;
  await shared!.admin`
    insert into auth_users (id, name, email, email_verified)
    values (${userId}, 'Ingrid Solberg', ${`${userId}@example.test`}, true)`;
  const access = await ensureManagedAccessForUser(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Ingrid Solberg",
  });
  const { accountId } = access.workspaceGrants.find(
    (grant) => grant.workspaceId === access.defaultWorkspaceId,
  )!;
  const owner = `user:${userId}`;
  const [membership] = await shared!.admin<{ id: string; personal: string }[]>`
    select id::text as id, personal_workspace_id::text as personal from organization_memberships
    where account_id = ${accountId}::uuid and subject_id = ${owner}
      and status = 'active' and revoked_at is null`;
  // The organization's default workspace, or the owner's own Personal one.
  const workspaceId = options.personal ? membership!.personal : access.defaultWorkspaceId;
  if (options.subscription) {
    const tokens = encryptEnvironmentValue(
      encryptionKey,
      JSON.stringify({ access_token: "a", refresh_token: "r", id_token: "i" }),
    );
    await shared!.admin`
      insert into subscription_connections (
        account_id, provider, kind, credential_encrypted, ownership, scope_kind,
        provider_account_id, plan_type, provider_state, expires_at, last_refresh_at, label
      ) values (
        ${accountId}::uuid, 'codex', 'subscription', ${tokens}, 'shared', 'organization',
        ${`chatgpt-${userId}`}, 'pro', ${shared!.admin.json({ isFedramp: false })}::jsonb,
        ${new Date(Date.now() + 86_400_000).toISOString()}::timestamptz, now(), 'Team'
      )`;
  }
  const actor = { workspaceId, subjectId: owner };

  /**
   * A meeting whose transcript just became ready; returns the summary input.
   * A silent one is unnamed and its transcript has no lines, as when the
   * microphone sent nothing.
   */
  async function meeting(
    visibility: "private" | "workspace" = "private",
    shape: { silent?: boolean } = {},
  ) {
    const recordingId = crypto.randomUUID();
    await createRecording(client.db, {
      ...actor,
      accountId,
      recordingId,
      ...(shape.silent ? {} : { title: "Roof planning" }),
      visibility,
      tracks: [{ trackNumber: 0, source: "microphone", mimeType: "audio/webm" }],
    });
    await reserveRecordingChunks(client.db, {
      ...actor,
      recordingId,
      trackNumber: 0,
      chunks: [
        {
          chunkNumber: 0,
          byteLength: 100,
          sha256: "a".repeat(64),
          startMilliseconds: 0,
          durationMilliseconds: 60_000,
        },
      ],
    });
    await markRecordingChunksUploaded(client.db, {
      ...actor,
      recordingId,
      trackNumber: 0,
      chunkNumbers: [0],
    });
    const versionId = crypto.randomUUID();
    await finalizeRecording(client.db, {
      ...actor,
      recordingId,
      tracks: [{ trackNumber: 0, chunkCount: 1 }],
      transcription: { providerId: "elevenlabs", model: "scribe_v2", options: {} },
      versionId,
    });
    const processingOwner = crypto.randomUUID();
    await claimRecordingTranscriptVersion(client.db, {
      ...actor,
      versionId,
      processingOwner,
      leaseSeconds: 600,
    });
    await completeRecordingTranscriptVersion(client.db, {
      ...actor,
      versionId,
      processingOwner,
      languages: ["en"],
      diarized: true,
      diarization: "provider",
      audioMilliseconds: 60_000,
      segments: shape.silent
        ? []
        : [
            {
              startMilliseconds: 0,
              endMilliseconds: 4_000,
              trackNumber: 0,
              speakerLabel: "speaker_0",
              text: "Tomas will order the roof tiles by Friday.",
            },
          ],
    });
    return { accountId, workspaceId, recordingId, versionId, ownerSubjectId: owner };
  }

  /** Another person's Only me meeting in this same workspace. */
  async function someoneElsesMeeting() {
    const { recordingId } = await meeting("private");
    const copyId = crypto.randomUUID();
    await shared!.admin`
      insert into recordings select (jsonb_populate_record(null::recordings, to_jsonb(r)
        || ${shared!.admin.json({ id: copyId, owner_subject_id: `user:someone-${copyId}` })}::jsonb)).*
      from recordings r where r.id = ${recordingId}::uuid`;
    return copyId;
  }

  async function sessionsFor(recordingId: string) {
    return await shared!.admin<{ id: string }[]>`
      select id::text as id from sessions
      where workspace_id = ${workspaceId}::uuid
        and metadata ->> 'meetingSummaryRecordingId' = ${recordingId}`;
  }

  /** Transcribe a meeting again; returns the summary input for the new version. */
  async function rerun(recordingId: string) {
    const versionId = crypto.randomUUID();
    await createRecordingTranscriptVersion(client.db, {
      ...actor,
      recordingId,
      versionId,
      transcription: { providerId: "elevenlabs", model: "scribe_v2", options: {} },
    });
    const processingOwner = crypto.randomUUID();
    await claimRecordingTranscriptVersion(client.db, {
      ...actor,
      versionId,
      processingOwner,
      leaseSeconds: 600,
    });
    await completeRecordingTranscriptVersion(client.db, {
      ...actor,
      versionId,
      processingOwner,
      languages: ["en"],
      diarized: true,
      diarization: "provider",
      audioMilliseconds: 60_000,
      segments: [
        {
          startMilliseconds: 0,
          endMilliseconds: 4_000,
          trackNumber: 0,
          speakerLabel: "speaker_1",
          text: "Tomas will order the roof tiles by Friday.",
        },
      ],
    });
    return { accountId, workspaceId, recordingId, versionId, ownerSubjectId: owner };
  }
  const grant = access.workspaceGrants.find((each) => each.workspaceId === workspaceId)!;
  /** A person connects their own Codex subscription in their Personal workspace. */
  async function connectCodexOf(subjectId: string, personalWorkspaceId: string) {
    await shared!.admin`
      update subscription_settings set personal_connections_allowed = true
      where account_id = ${accountId}::uuid and workspace_id is null`;
    const connected = await withSessionRlsActorContext({ subjectId }, () =>
      connectSubscriptionCoreCodexConnection(client.db, {
        accountId,
        workspaceId: personalWorkspaceId,
        subjectId,
        personal: true,
        credentialEncrypted: encryptEnvironmentValue(
          encryptionKey,
          JSON.stringify({
            access_token: "a",
            refresh_token: "r",
            id_token: "i",
          }),
        ),
        providerAccountId: `chatgpt-own-${crypto.randomUUID()}`,
        providerSubjectId: `own-${crypto.randomUUID()}`,
        planType: "pro",
        isFedramp: false,
        expiresAt: new Date(Date.now() + 86_400_000),
        lastRefreshAt: new Date(),
        accountEmail: null,
        label: "Mine",
      }),
    );
    if (connected.kind !== "connected") throw new Error(`refused: ${connected.reason}`);
    return connected.id;
  }
  /** The owner connects their own Codex subscription. */
  async function connectOwnCodex() {
    const connectionId = await connectCodexOf(owner, membership!.personal);
    return { connectionId, membershipId: membership!.id };
  }
  /** The owner turns on one of their own accounts for their turns here. */
  async function turnOnOwn(connectionId: string) {
    const [connection] = await shared!.admin<{ authority_id: string }[]>`
      select authority_id::text from subscription_connections where id = ${connectionId}::uuid`;
    await withSessionRlsActorContext({ subjectId: owner }, () =>
      issueSelfUserResourceGrant(client.db, {
        accountId,
        workspaceId,
        subjectId: owner,
        authorityId: connection!.authority_id,
        resourceKind: "subscription_connection",
        mode: "always",
        context: "workspace_shared",
        workspaceSharedAcknowledged: true,
      }),
    );
  }
  /** A colleague in the same organization and workspace connects their own. */
  async function connectColleagueCodex() {
    const colleague = `user:colleague-${crypto.randomUUID()}`;
    const [personal] = await shared!.admin<{ id: string }[]>`
      insert into workspaces (account_id, name)
      values (${accountId}::uuid, 'Colleague Personal') returning id::text as id`;
    await shared!.admin`
      insert into organization_memberships (account_id, subject_id, role, status, personal_workspace_id)
      values (${accountId}::uuid, ${colleague}, 'member', 'active', ${personal!.id}::uuid)`;
    await shared!.admin`
      insert into workspace_memberships (account_id, workspace_id, subject_id, role)
      values (${accountId}::uuid, ${workspaceId}::uuid, ${colleague}, 'member')`;
    return await connectCodexOf(colleague, personal!.id);
  }
  return {
    accountId,
    workspaceId,
    owner,
    actor,
    grant,
    connectOwnCodex,
    turnOnOwn,
    connectColleagueCodex,
    meeting,
    rerun,
    someoneElsesMeeting,
    sessionsFor,
  };
}

describe("built-in meeting summary", () => {
  test("an API-origin recording cannot start notes on a connected subscription", async () => {
    if (!realDb) return;
    serveCodex();
    const scope = await workspace({ subscription: true });
    const input = await scope.meeting("private");
    expect(
      await withBillingOriginOverride("api", () => startMeetingSummary(services(), input)),
    ).toEqual({
      started: false,
      reason: "subscription_api_unavailable",
    });
    expect(await scope.sessionsFor(input.recordingId)).toEqual([]);
  });
  test("a ready transcript starts exactly one Only me chat for the owner, on the chat's subscription model", async () => {
    if (!realDb) return;
    serveCodex();
    const scope = await workspace({ subscription: true });
    const input = await scope.meeting("private");

    const first = await startMeetingSummary(services(), input);
    const again = await startMeetingSummary(services(), input);
    if (!first.started || !again.started) throw new Error(JSON.stringify({ first, again }));
    expect(again.sessionId).toBe(first.sessionId);
    expect(await scope.sessionsFor(input.recordingId)).toEqual([{ id: first.sessionId }]);

    // The model a new chat gets here, the one the shared Codex account serves.
    const chat = await resolveDefaultSessionModel(client.db, withCodexCatalogProvider(settings), {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      subjectId: scope.owner,
    });
    expect(chat.source).toBe("subscription");
    expect(first.model).toBe(chat.model);

    const session = await getSessionForSubject(
      client.db,
      scope.workspaceId,
      first.sessionId,
      scope.owner,
    );
    expect(session).toMatchObject({
      model: chat.model,
      tenancy: { visibility: "private", ownedByCurrentUser: true },
      sandboxBackend: "none",
      policyRole: "meeting_summary",
      createdBy: { kind: "service", subjectId: "meeting-summary" },
      firstPartyMcpTools: ["meeting_read", "meeting_notes_save"],
      resources: [],
    });
    // What the agent can call: the two meeting tools and privacy_facts, which
    // the chat turns on. No wait_for_input: with no compute, children, goal,
    // automation, browser, media or question to answer, nothing could wake it.
    const projected = projectAgentEffectiveTools(
      sessionEffectiveToolProjectionInput(session as never, session!.tools, {
        settings,
        humanInputEnabled: true,
        hasWorkspaceSkills: true,
        objectStorageAvailable: true,
      }),
    );
    expect(projected.tools.map((tool) => tool.name).sort()).toEqual([
      "opengeni__meeting_notes_save",
      "opengeni__meeting_read",
      "privacy_facts",
    ]);
    const [turn] = await shared!.admin<{ count: number; authority: string; codex: string }[]>`
      select count(*)::int as count, min(subscription_authority::text) as authority, min(codex_provider_account_authority_snapshot::text) as codex from session_turns where session_id = ${first.sessionId}::uuid`;
    // Its one turn is placed like any chat turn, on the shared accounts only:
    // no personal account is frozen into its subscription authority.
    expect(turn?.count).toBe(1);
    expect(JSON.parse(turn!.authority)).toEqual({ version: 2, personal: [] });
    expect(JSON.parse(turn!.codex)).toEqual({ scope: "workspace", version: 1 });
    const [row] = await shared!.admin<{ visibility: string; owner: string | null }[]>`
      select visibility, owner_subject_id as owner from sessions where id = ${first.sessionId}::uuid`;
    expect(row).toEqual({ visibility: "user_private", owner: scope.owner });

    // The service starts it, but the turn runs for the meeting's owner, like
    // their own Only me automation: the run's first step, freezing what it may
    // learn, gets their personal layer instead of refusing a human-less turn
    // in their private chat.
    const run = await freezeFirstTurnLearning(scope, first.sessionId);
    expect(run.human).toBe(scope.owner);
    expect(run.policy).toMatchObject({ defaultScope: "personal", subjectId: scope.owner });
  }, 180_000);

  test("the meeting page reads the summary chat's progress", async () => {
    if (!realDb) return;
    serveCodex();
    const scope = await workspace({ subscription: true });
    const input = await scope.meeting("private");
    const status = () =>
      meetingSummaryStatus(client.db, { ...scope.actor, recordingId: input.recordingId });
    // Before the transcript's summary starts: automatic, no chat yet.
    expect(await status()).toEqual({ automatic: true, chat: null });
    const started = await startMeetingSummary(services(), input);
    if (!started.started) throw new Error(started.reason);
    const writing = await status();
    expect(writing.chat).toMatchObject({ sessionId: started.sessionId, state: "writing" });
    expect(Number.isNaN(Date.parse(writing.chat!.startedAt))).toBe(false);
    for (const [sessionStatus, state] of [
      ["running", "writing"],
      ["waiting_capacity", "writing"],
      ["idle", "finished"],
      ["requires_action", "finished"],
      ["failed", "failed"],
      ["cancelled", "failed"],
    ] as const) {
      await shared!
        .admin`update sessions set status = ${sessionStatus} where id = ${started.sessionId}::uuid`;
      expect((await status()).chat?.state).toBe(state);
    }
    // An archived chat is no longer reported; the setting turned off is.
    await shared!
      .admin`update sessions set archived_at = now() where id = ${started.sessionId}::uuid`;
    await updateWorkspaceSettings(client.db, scope.workspaceId, {
      recordings: { autoSummary: false },
    });
    expect(await status()).toEqual({ automatic: false, chat: null });
  }, 180_000);

  test("a shared meeting gets a workspace chat", async () => {
    if (!realDb) return;
    serveCodex();
    const scope = await workspace({ subscription: true });
    const input = await scope.meeting("workspace");
    const started = await startMeetingSummary(services(), input);
    if (!started.started) throw new Error(started.reason);
    const [row] = await shared!.admin<{ visibility: string; owner: string | null }[]>`
      select visibility, owner_subject_id as owner from sessions where id = ${started.sessionId}::uuid`;
    expect(row).toEqual({ visibility: "workspace_shared", owner: null });
    // No one person's: it learns into the workspace, for no human.
    const run = await freezeFirstTurnLearning(scope, started.sessionId);
    expect(run.human).toBeNull();
    expect(run.policy).toMatchObject({ defaultScope: "workspace" });
  }, 180_000);

  test("deleting a meeting archives its summary chat and stops its waiting turn, unless someone wrote in it", async () => {
    if (!realDb) return;
    serveCodex();
    const scope = await workspace({ subscription: true });
    const untouched = await scope.meeting("private");
    const written = await scope.meeting("private");
    const first = await startMeetingSummary(services(), untouched);
    const second = await startMeetingSummary(services(), written);
    if (!first.started || !second.started) throw new Error(JSON.stringify({ first, second }));
    // Someone wrote in the second meeting's summary chat: it is theirs now.
    await shared!.admin`
      insert into session_turns
      select (jsonb_populate_record(null::session_turns, to_jsonb(t) || jsonb_build_object(
        'id', gen_random_uuid(),
        'trigger_event_id', gen_random_uuid(),
        'temporal_workflow_id', 'talked-' || gen_random_uuid(),
        'position', t.position + 1,
        'status', 'completed',
        'active_attempt_id', null,
        'initiator_kind', 'subject',
        'initiator_subject_id', ${scope.owner}::text,
        'initiating_human_subject_id', ${scope.owner}::text
      ))).*
      from session_turns t where t.session_id = ${second.sessionId}::uuid`;

    const recordings = createRecordingActivities(async () => services());
    for (const input of [untouched, written]) {
      await markRecordingDeleting(client.db, {
        workspaceId: input.workspaceId,
        subjectId: input.ownerSubjectId,
        recordingId: input.recordingId,
      });
    }
    const archived = await recordings.archiveDeletedMeetingSummaries(untouched);
    expect(archived.map((each) => each.sessionId)).toEqual([first.sessionId]);
    expect(await recordings.archiveDeletedMeetingSummaries(written)).toEqual([]);
    // Repeating it finds nothing new.
    expect(await recordings.archiveDeletedMeetingSummaries(untouched)).toEqual([]);

    const stop = createSessionArchiveActivities(async () => services());
    expect(await stop.stopArchivedSessionWork(archived[0]!)).toEqual({ pending: true });
    const rows = await shared!.admin<
      { id: string; archived: boolean; by: string | null; open: number }[]
    >`
      select s.id::text as id, s.archived_at is not null as archived, s.archive_requested_by as by,
        (select count(*)::int from session_turns t
          where t.session_id = s.id and t.status in ('queued', 'running')) as open
      from sessions s where s.id in (${first.sessionId}::uuid, ${second.sessionId}::uuid)
      order by s.id = ${first.sessionId}::uuid desc`;
    expect(rows).toEqual([
      { id: first.sessionId, archived: true, by: scope.owner, open: 0 },
      { id: second.sessionId, archived: false, by: null, open: 1 },
    ]);
  }, 180_000);

  test("a transcript with nothing said starts no notes and leaves the meeting unnamed", async () => {
    if (!realDb) return;
    serveCodex();
    const scope = await workspace({ subscription: true });
    const input = await scope.meeting("private", { silent: true });
    expect(await startMeetingSummary(services(), input)).toEqual({
      started: false,
      reason: "no_speech",
    });
    expect(await scope.sessionsFor(input.recordingId)).toEqual([]);
    expect(
      await getRecording(client.db, { ...scope.actor, recordingId: input.recordingId }),
    ).toMatchObject({ titleSource: "default" });
    expect(
      await listRecordingNotes(client.db, { ...scope.actor, recordingId: input.recordingId }),
    ).toEqual([]);
    // Recorded again with speech, the same meeting gets its notes as usual.
    const spoken = await scope.rerun(input.recordingId);
    const started = await startMeetingSummary(services(), spoken);
    if (!started.started) throw new Error(JSON.stringify(started));
    expect(await scope.sessionsFor(input.recordingId)).toEqual([{ id: started.sessionId }]);
  }, 180_000);

  test("nothing starts when the setting is off or notes exist; the owner's automations don't stop it", async () => {
    if (!realDb) return;
    serveCodex();
    const off = await workspace({ subscription: true });
    await updateWorkspaceSettings(client.db, off.workspaceId, {
      recordings: { autoSummary: false },
    });
    const offInput = await off.meeting();
    expect(await startMeetingSummary(services(), offInput)).toEqual({
      started: false,
      reason: "turned_off",
    });
    expect(await off.sessionsFor(offInput.recordingId)).toEqual([]);

    const noted = await workspace({ subscription: true });
    const notedInput = await noted.meeting();
    await saveRecordingNote(client.db, {
      ...noted.actor,
      recordingId: notedInput.recordingId,
      kind: "notes",
      body: "Already written.",
    });
    expect(await startMeetingSummary(services(), notedInput)).toEqual({
      started: false,
      reason: "has_notes",
    });
    expect(await noted.sessionsFor(notedInput.recordingId)).toEqual([]);

    // An automation of the owner's for ready transcripts, such as the
    // "Meeting notes" template, doesn't stop it: nothing can tell whether the
    // automation writes notes, and whichever saves notes first keeps them.
    const automated = await workspace({ subscription: true });
    const space = {
      accountId: automated.accountId,
      workspaceId: automated.workspaceId,
      subjectId: automated.owner,
    };
    const { source } = await createEventSource(client.db, {
      ...space,
      createdBySubjectId: automated.owner,
      kind: "webhook",
      adapter: "standard",
      name: "This workspace",
      ownerSubjectId: automated.owner,
      visibility: "private",
      secretEncrypted: "encrypted-secret",
    });
    const task = await createScheduledTask(client.db, {
      accountId: automated.accountId,
      workspaceId: automated.workspaceId,
      ownerSubjectId: automated.owner,
      name: "Meeting notes",
      status: "active",
      schedule: { type: "manual" },
      temporalScheduleId: `schedule-${crypto.randomUUID()}`,
      runMode: "new_session_per_run",
      overlapPolicy: "buffer_one",
      agentConfig: { prompt: "Write the notes", resources: [], tools: [], metadata: {} },
      metadata: {},
      createdBy: { kind: "subject", subjectId: automated.owner },
    } as Parameters<typeof createScheduledTask>[1]);
    await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: task.id,
      triggers: [
        {
          sourceId: source.id,
          eventTypes: ["recording.transcript.ready"],
          conditions: [],
          includeOwnEvents: false,
        },
      ],
    });
    const automatedInput = await automated.meeting();
    const alongside = await startMeetingSummary(
      services({ eventTriggersEnabled: true }),
      automatedInput,
    );
    if (!alongside.started) throw new Error(JSON.stringify(alongside));
    expect(await automated.sessionsFor(automatedInput.recordingId)).toEqual([
      { id: alongside.sessionId },
    ]);
  }, 180_000);

  test("a re-run writes again the notes an earlier summary wrote, unless someone touched them", async () => {
    if (!realDb) return;
    serveCodex();
    const scope = await workspace({ subscription: true });
    const firstPrompt = async (sessionId: string) => {
      const [turn] = await shared!.admin<{ prompt: string }[]>`
        select prompt from session_turns where session_id = ${sessionId}::uuid order by position limit 1`;
      return turn!.prompt;
    };
    /** The summary chat saving its notes, as meeting_notes_save does. */
    const saveAs = async (
      recordingId: string,
      sessionId: string | null,
      expectedRevision?: number,
    ) =>
      await saveRecordingNote(client.db, {
        ...scope.actor,
        recordingId,
        kind: "notes",
        body: `Notes ${crypto.randomUUID()}`,
        sessionId,
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
      });

    // Untouched: the new summary writes them again, over exactly that revision.
    const input = await scope.meeting();
    const first = await startMeetingSummary(services(), input);
    if (!first.started) throw new Error(first.reason);
    expect(await firstPrompt(first.sessionId)).toContain("expectedRevision 0");
    await saveAs(input.recordingId, first.sessionId, 0);
    const again = await startMeetingSummary(services(), await scope.rerun(input.recordingId));
    if (!again.started) throw new Error(again.reason);
    expect(again.sessionId).not.toBe(first.sessionId);
    const prompt = await firstPrompt(again.sessionId);
    expect(prompt).toContain("Its transcript was made again");
    expect(prompt).toContain("If that revision is not 1, someone changed the notes since");
    expect(prompt).toContain("and expectedRevision 1.");
    // The second summary's own notes are untouched too, for a third run.
    await saveAs(input.recordingId, again.sessionId, 1);
    const third = await startMeetingSummary(services(), await scope.rerun(input.recordingId));
    if (!third.started) throw new Error(third.reason);
    expect(await firstPrompt(third.sessionId)).toContain("and expectedRevision 2.");

    // A person's edit keeps the notes.
    const edited = await scope.meeting();
    const editedSummary = await startMeetingSummary(services(), edited);
    if (!editedSummary.started) throw new Error(editedSummary.reason);
    await saveAs(edited.recordingId, editedSummary.sessionId, 0);
    await saveAs(edited.recordingId, null, 1);
    expect(await startMeetingSummary(services(), await scope.rerun(edited.recordingId))).toEqual({
      started: false,
      reason: "has_notes",
    });

    // So does anyone talking to the notes chat.
    const talked = await scope.meeting();
    const talkedSummary = await startMeetingSummary(services(), talked);
    if (!talkedSummary.started) throw new Error(talkedSummary.reason);
    await saveAs(talked.recordingId, talkedSummary.sessionId, 0);
    await shared!.admin`
      insert into session_turns
      select (jsonb_populate_record(null::session_turns, to_jsonb(t) || jsonb_build_object(
        'id', gen_random_uuid(),
        'trigger_event_id', gen_random_uuid(),
        'temporal_workflow_id', 'talked-' || gen_random_uuid(),
        'position', t.position + 1,
        'status', 'completed',
        'active_attempt_id', null,
        'initiator_kind', 'subject',
        'initiator_subject_id', ${scope.owner}::text,
        'initiating_human_subject_id', ${scope.owner}::text
      ))).*
      from session_turns t where t.session_id = ${talkedSummary.sessionId}::uuid`;
    expect(await startMeetingSummary(services(), await scope.rerun(talked.recordingId))).toEqual({
      started: false,
      reason: "has_notes",
    });
  }, 180_000);

  test("without a subscription account that can serve it, nothing starts and no credits are spent", async () => {
    if (!realDb) return;
    serveCodex();
    const scope = await workspace({ subscription: false });
    const input = await scope.meeting();
    expect(await startMeetingSummary(services(), input)).toEqual({
      started: false,
      reason: "no_subscription",
    });
    expect(await startMeetingSummary(services({ codexSubscriptionEnabled: false }), input)).toEqual(
      { started: false, reason: "no_subscription" },
    );
    expect(await scope.sessionsFor(input.recordingId)).toEqual([]);
  }, 180_000);

  /** The first turn's frozen human and personal subscription authority. */
  async function firstTurnAuthority(sessionId: string) {
    const [turn] = await shared!.admin<{ human: string | null; authority: string }[]>`
      select initiating_human_subject_id as human, subscription_authority::text as authority
      from session_turns where session_id = ${sessionId}::uuid`;
    const authority = JSON.parse(turn!.authority) as {
      version: number;
      personal: Array<{ provider: string; ownerMembershipId: string }>;
    };
    return { human: turn!.human, authority };
  }

  test("an Only me meeting in the owner's Personal workspace gets notes on their own subscription", async () => {
    if (!realDb) return;
    serveCodex();
    const scope = await workspace({ subscription: false, personal: true });
    const own = await scope.connectOwnCodex();
    const input = await scope.meeting("private");
    const started = await startMeetingSummary(services(), input);
    if (!started.started) throw new Error(started.reason);
    expect(started.model.startsWith("codex/")).toBe(true);
    // Its turn runs for the owner and may use exactly the owner's own
    // accounts, as their own message in that chat would.
    const { human, authority } = await firstTurnAuthority(started.sessionId);
    expect(human).toBe(scope.owner);
    expect(authority).toEqual({
      version: 2,
      personal: [
        expect.objectContaining({
          provider: "codex",
          ownerMembershipId: own.membershipId,
        }),
      ],
    });
  }, 180_000);

  test("in a shared workspace an Only me meeting's notes freeze the owner entry, as the owner's own message would", async () => {
    if (!realDb) return;
    serveCodex();
    const scope = await workspace({ subscription: true });
    const own = await scope.connectOwnCodex();
    const input = await scope.meeting("private");
    const started = await startMeetingSummary(services(), input);
    if (!started.started) throw new Error(started.reason);
    // The owner turned no account on here, so the entry serves only an
    // explicit choice of their own account in this chat (D-53), exactly as
    // for the owner's own message; the next test turns one on.
    const { human, authority } = await firstTurnAuthority(started.sessionId);
    expect(human).toBe(scope.owner);
    expect(authority).toEqual({
      version: 2,
      personal: [
        expect.objectContaining({
          provider: "codex",
          ownerMembershipId: own.membershipId,
        }),
      ],
    });
  }, 180_000);

  test("a shared meeting's notes never use one person's own subscription", async () => {
    if (!realDb) return;
    serveCodex();
    const scope = await workspace({ subscription: true });
    await scope.connectOwnCodex();
    const input = await scope.meeting("workspace");
    const started = await startMeetingSummary(services(), input);
    if (!started.started) throw new Error(started.reason);
    const { human, authority } = await firstTurnAuthority(started.sessionId);
    expect(human).toBeNull();
    expect(authority).toEqual({ version: 2, personal: [] });
  }, 180_000);

  test("SUB-ELIG-05: in a shared workspace an Only me meeting's notes use only the account the owner turned on there", async () => {
    if (!realDb) return;
    serveCodex();
    const scope = await workspace({ subscription: true });
    await scope.connectOwnCodex();
    const turnedOn = await scope.connectOwnCodex();
    await scope.turnOnOwn(turnedOn.connectionId);
    const input = await scope.meeting("private");
    const started = await startMeetingSummary(services(), input);
    if (!started.started) throw new Error(started.reason);
    // Exactly the owner's own message in that chat: the one account they
    // turned on for their own turns in this workspace, never their others.
    const { human, authority } = await firstTurnAuthority(started.sessionId);
    expect(human).toBe(scope.owner);
    expect(authority).toEqual({
      version: 2,
      personal: [
        {
          provider: "codex",
          ownerMembershipId: turnedOn.membershipId,
          authorityGeneration: expect.any(Number),
          sharedSessionChoice: {
            sessionId: started.sessionId,
            connectionId: turnedOn.connectionId,
          },
        },
      ],
    });
  }, 180_000);

  test("a shared meeting's notes never use the account its owner turned on either", async () => {
    if (!realDb) return;
    serveCodex();
    const scope = await workspace({ subscription: true });
    const own = await scope.connectOwnCodex();
    await scope.turnOnOwn(own.connectionId);
    const input = await scope.meeting("workspace");
    const started = await startMeetingSummary(services(), input);
    if (!started.started) throw new Error(started.reason);
    const { human, authority } = await firstTurnAuthority(started.sessionId);
    expect(human).toBeNull();
    expect(authority).toEqual({ version: 2, personal: [] });
  }, 180_000);

  test("someone else's subscription never serves a person's Only me meeting notes", async () => {
    if (!realDb) return;
    serveCodex();
    const scope = await workspace({ subscription: true });
    await scope.connectColleagueCodex();
    const input = await scope.meeting("private");
    const started = await startMeetingSummary(services(), input);
    if (!started.started) throw new Error(started.reason);
    const { authority } = await firstTurnAuthority(started.sessionId);
    expect(authority).toEqual({ version: 2, personal: [] });
  }, 180_000);

  test("in an EU-only workspace nothing starts on a subscription model outside the EU", async () => {
    if (!realDb) return;
    serveCodex();
    const scope = await workspace({ subscription: true });
    const input = await scope.meeting();
    await shared!.admin`insert into organization_inference_residency
        (account_id, eu_only, version, updated_by_subject_id)
      values (${scope.accountId}, true, 1, ${scope.owner})
      on conflict (account_id) do update set eu_only = true`;
    expect(await startMeetingSummary(services(), input)).toEqual({
      started: false,
      reason: "region_restricted",
    });
    expect(await scope.sessionsFor(input.recordingId)).toEqual([]);
  }, 180_000);

  test("no other session can pass as a meeting summary or widen one", async () => {
    if (!realDb) return;
    const scope = await workspace({ subscription: false });
    const own = await scope.meeting("private");
    const other = await workspace({ subscription: false });
    const theirs = await other.meeting("private");
    const someoneElses = await scope.someoneElsesMeeting();
    const exact: SessionCreateInput = {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      visibility: "user_private",
      meetingSummary: { recordingId: own.recordingId, ownerSubjectId: scope.owner },
      initialMessage: "Write the notes.",
      resources: [],
      tools: [{ kind: "mcp", id: "opengeni" }],
      metadata: { meetingSummaryRecordingId: own.recordingId },
      createdBy: { kind: "service", subjectId: "meeting-summary", label: "Opengeni meeting notes" },
      model: "codex/gpt-5.5",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      policyRole: "meeting_summary",
      firstPartyMcpTools: ["meeting_read", "meeting_notes_save"],
      createIdempotencyKey: `meeting-summary:${crypto.randomUUID()}`,
      subjectId: "meeting-summary",
    };
    const forged: Array<[string, Partial<SessionCreateInput>]> = [
      ["no proof", { meetingSummary: undefined }],
      ["a person as creator", { createdBy: { kind: "subject", subjectId: scope.owner } }],
      [
        "another tool",
        { firstPartyMcpTools: ["meeting_read", "meeting_notes_save", "sessions_list"] },
      ],
      ["a missing tool", { firstPartyMcpTools: ["meeting_read"] }],
      ["a sandbox", { sandboxBackend: "docker" }],
      [
        "a resource",
        { resources: [{ kind: "repository", url: "https://example.test/r.git" } as never] },
      ],
      [
        "another server",
        {
          tools: [
            { kind: "mcp", id: "opengeni" },
            { kind: "mcp", id: "github" },
          ],
        },
      ],
      ["another meeting", { metadata: { meetingSummaryRecordingId: theirs.recordingId } }],
      [
        "someone else's meeting",
        {
          meetingSummary: { recordingId: someoneElses, ownerSubjectId: scope.owner },
          metadata: { meetingSummaryRecordingId: someoneElses },
        },
      ],
      [
        "Only me for someone who doesn't own it",
        { meetingSummary: { recordingId: own.recordingId, ownerSubjectId: other.owner } },
      ],
      ["shared for an Only me meeting", { visibility: "workspace_shared" }],
      [
        "the role alone",
        {
          meetingSummary: undefined,
          createdBy: undefined,
          metadata: {},
          visibility: "workspace_shared",
        },
      ],
    ];
    for (const [label, change] of forged) {
      const attempt = {
        ...exact,
        ...change,
        createIdempotencyKey: `meeting-summary:${crypto.randomUUID()}`,
      };
      const outcome = await createSession(client.db, attempt).then(
        () => "created",
        (error: Error) => error.message,
      );
      if (process.env.MEETING_SUMMARY_DEBUG) console.log(label, "=>", outcome.slice(0, 160));
      expect({ label, outcome }).not.toEqual({ label, outcome: "created" });
    }
    expect(await scope.sessionsFor(own.recordingId)).toEqual([]);
    // The exact shape is accepted.
    const accepted = await createSession(client.db, exact);
    expect(await scope.sessionsFor(own.recordingId)).toHaveLength(1);

    // The database refuses the same forgeries on its own: the accepted row,
    // copied under a freshly opened private-create capability, with one change.
    const sharedMeeting = await scope.meeting("workspace");
    async function insertCopy(change: Record<string, unknown>) {
      const id = typeof change.id === "string" ? change.id : crypto.randomUUID();
      const row = {
        id,
        root_session_id: id,
        temporal_workflow_id: `session-${id}`,
        create_idempotency_key: `meeting-summary:${id}`,
        active_turn_id: null,
        execution_context_turn_id: null,
        input_wait_turn_id: null,
        ...change,
      };
      return await shared!.admin
        .begin(async (tx) => {
          await tx`select set_config('opengeni.account_id', ${scope.accountId}, true),
            set_config('opengeni.workspace_id', ${scope.workspaceId}, true),
            set_config('opengeni.subject_id', ${scope.owner}, true)`;
          const [capability] = await tx<{ capability_id: string }[]>`
            select capability_id::text from open_private_session_create_capability(
              ${scope.accountId}::uuid, ${scope.workspaceId}::uuid, ${id}::uuid, ${scope.owner})`;
          await tx`select set_config('opengeni.private_session_create_capability',
            ${capability!.capability_id}, true)`;
          await tx`insert into sessions select (jsonb_populate_record(null::sessions,
              to_jsonb(s) || ${tx.json(row as never)}::jsonb)).*
            from sessions s where s.id = ${accepted.id}::uuid`;
        })
        .then(
          () => "created",
          (error: { code?: string; message: string }) => error.code ?? error.message,
        );
    }
    const metadata = (recordingId: string) => ({
      metadata: { meetingSummaryRecordingId: recordingId },
    });
    for (const [label, change] of [
      [
        "a third tool",
        { first_party_mcp_tools: ["meeting_read", "meeting_notes_save", "sessions_list"] },
      ],
      ["a resource", { resources: [{ kind: "repository", url: "https://example.test/r.git" }] }],
      [
        "another server",
        {
          tools: [
            { kind: "mcp", id: "opengeni" },
            { kind: "mcp", id: "github" },
          ],
        },
      ],
      ["a Skill", { skills: [{ kind: "workspace", id: crypto.randomUUID() }] }],
      ["a sandbox", { sandbox_backend: "docker" }],
      ["another role", { policy_role: "automation" }],
      ["another key", { create_idempotency_key: `scheduler:${crypto.randomUUID()}` }],
      ["someone else's meeting", metadata(someoneElses)],
      ["a shared meeting", metadata(sharedMeeting.recordingId)],
      ["another workspace's meeting", metadata(theirs.recordingId)],
    ] as const) {
      expect({ label, outcome: await insertCopy(change) }).toEqual({ label, outcome: "42501" });
    }
    expect(await insertCopy({})).toBe("created");

    // And it keeps that shape: nothing can widen it once it exists.
    await expect(
      updateSessionToolPolicy(
        { db: client.db, bus: new MemoryEventBus(), settings },
        scope.grant,
        accepted.id,
        { mode: "workspace_default" },
      ),
    ).rejects.toMatchObject({ status: 409 });
    // Nor can it be moved onto a machine, which would give it a shell.
    await expect(
      swapActiveSandbox(
        { db: client.db, settings },
        {
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          sessionId: accepted.id,
          sessionBackend: accepted.sandboxBackend,
          sessionGroupId: accepted.sandboxGroupId,
          subjectId: scope.owner,
        },
        crypto.randomUUID(),
      ),
    ).rejects.toMatchObject({ status: 409 });
    for (const [label, assignment] of [
      ["tools", `first_party_mcp_tools = first_party_mcp_tools || '["sessions_list"]'::jsonb`],
      ["tool policy", `tool_policy = '{"mode":"workspace_default"}'::jsonb`],
      [
        "resources",
        `resources = '[{"kind":"repository","url":"https://example.test/r.git"}]'::jsonb`,
      ],
      ["sandbox", `sandbox_backend = 'docker'`],
      ["machine", `active_sandbox_id = '${crypto.randomUUID()}'::uuid`],
      ["meeting", `metadata = '{"meetingSummaryRecordingId":"${someoneElses}"}'::jsonb`],
      ["role", `policy_role = null`],
    ] as const) {
      const outcome = await shared!.admin
        .unsafe(`update sessions set ${assignment} where id = $1::uuid`, [accepted.id])
        .then(
          () => "updated",
          (error: { code?: string }) => error.code,
        );
      expect({ label, outcome }).toEqual({ label, outcome: "42501" });
    }
    const server = await shared!.admin`
      insert into session_mcp_servers (account_id, workspace_id, session_id, server_id, url)
      values (${scope.accountId}::uuid, ${scope.workspaceId}::uuid, ${accepted.id}::uuid, 'extra', 'https://example.test/mcp')`.then(
      () => "inserted",
      (error: { code?: string; message: string }) => error.code ?? error.message,
    );
    expect(server).toBe("42501");
    // Ordinary progress still writes, such as its title.
    await shared!
      .admin`update sessions set title = 'Roof planning notes' where id = ${accepted.id}::uuid`;
    // A person's copy, as a fork makes, is their ordinary chat and stays editable.
    const forkId = crypto.randomUUID();
    expect(
      await insertCopy({
        id: forkId,
        root_session_id: forkId,
        created_by_kind: "subject",
        created_by_subject_id: scope.owner,
      }),
    ).toBe("created");
    await shared!
      .admin`update sessions set resources = '[{"kind":"repository","url":"https://x.test/r"}]'::jsonb where id = ${forkId}::uuid`;

    // Applying the migration again changes nothing.
    const guard = async () =>
      await shared!.admin<{ definition: string }[]>`
        select pg_get_functiondef('guard_session_authority_write()'::regprocedure) as definition`;
    const before = await guard();
    await shared!.admin.unsafe(
      await Bun.file(
        `${import.meta.dir}/../../../packages/db/drizzle/1005_meeting_summary_private_sessions.sql`,
      ).text(),
    );
    expect(await guard()).toEqual(before);
    expect(await insertCopy({ resources: [{ kind: "repository", url: "https://x.test/r" }] })).toBe(
      "42501",
    );
  }, 180_000);

  test("a meeting imported as text gets the same one notes chat, however often its summary starts", async () => {
    if (!realDb) return;
    serveCodex();
    const scope = await workspace({ subscription: true });
    const { recording, version } = await importRecordingTranscript(client.db, {
      ...scope.actor,
      accountId: scope.accountId,
      recordingId: crypto.randomUUID(),
      versionId: crypto.randomUUID(),
      title: "Roof planning",
      visibility: "private",
      language: "en",
      segments: [
        {
          startMilliseconds: 0,
          endMilliseconds: 4_000,
          speaker: "Tomas",
          text: "I will order the roof tiles by Friday.",
        },
      ],
    });
    const input = {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      recordingId: recording.id,
      versionId: version.id,
      ownerSubjectId: scope.owner,
    };
    const recordings = createRecordingActivities(async () => ({
      ...services(),
      observability: createObservability(settings, { component: "worker-control" }),
    }));
    // A retried activity or a repeated import runs it again.
    await recordings.summarizeImportedRecording(input);
    await recordings.summarizeImportedRecording(input);
    expect(await scope.sessionsFor(recording.id)).toHaveLength(1);
  }, 180_000);
});

describe("meetingSummaryModel", () => {
  const all = configuredModels(withCodexCatalogProvider(settings));
  const served = codexModels[0]!;
  const other = codexModels[1]!;
  const paid = all.find((model) => model.cost !== "subscription")!;
  const selection = (model: (typeof all)[number], selectable = true) =>
    ({
      model,
      policyAllowed: true,
      credentialReadiness: { status: "ready" },
      availability: { selectable },
    }) as never;
  const chat = (model: (typeof all)[number]) => ({
    model: model.id,
    reasoningEffort: "medium" as const,
    source: "workspace" as const,
  });

  test("takes the chat's default when a subscription serves it", () => {
    expect(
      meetingSummaryModel({
        settings,
        selections: [selection(served), selection(other)],
        chatDefault: chat(served),
      }),
    ).toEqual(chat(served));
  });

  test("a paid chat default gives way to a model a subscription serves", () => {
    const chosen = meetingSummaryModel({
      settings,
      selections: [selection(paid), selection(other)],
      chatDefault: chat(paid),
    });
    expect(chosen).toMatchObject({ model: other.id, source: "subscription" });
  });

  test("never a paid model or one no subscription can serve", () => {
    expect(
      meetingSummaryModel({ settings, selections: [selection(paid)], chatDefault: chat(paid) }),
    ).toBeNull();
    expect(
      meetingSummaryModel({
        settings,
        selections: [selection(paid), selection(served, false)],
        chatDefault: chat(served),
      }),
    ).toBeNull();
  });

  test("under EU-only inference only a model whose route is EU counts", () => {
    const eu = { ...settings, requiredModelGeography: "eu" as const };
    expect(
      meetingSummaryModel({
        settings: eu,
        selections: [selection(served), selection(other)],
        chatDefault: chat(served),
      }),
    ).toBeNull();
    const euResidency = {
      geography: "eu" as const,
      deploymentType: "self_hosted" as const,
      regions: [],
      evidence: {
        source: "operator_declaration" as const,
        reference: "test",
        verifiedAt: "2026-10-27",
      },
    };
    expect(
      meetingSummaryModel({
        settings: eu,
        selections: [selection({ ...served, residency: euResidency })],
        chatDefault: chat(served),
      }),
    ).toEqual(chat(served));
  });
});
