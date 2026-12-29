/**
 * Call recordings and dictations taken into a chat: one recording per call,
 * Only me, on the call's clock, gone a day after the server created it; a
 * dictation is taken once and carried by the message that names it, once.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  attachTakenDictationsToTurn,
  beginSessionRealtimeInTransaction,
  bootstrapWorkspace,
  CALL_RECORDING_MAX_STARTED_AGO_MS,
  claimSessionWorkForAttempt,
  createCallRecording,
  createDb,
  createRecording,
  createSession,
  getCallRecordingSummary,
  initializeSessionStartAtomically,
  listDueRecordingRetention,
  listRecordings,
  markRecordingChunksUploaded,
  readRecordingMediaIndex,
  reserveRecordingChunks,
  takeDictation,
  updateRecording,
  withWorkspaceSessionActivityRls,
  type SessionActivityDatabase,
} from "../src/index";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

setDefaultTimeout(60_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("call-recordings");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 4 });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const sha = (seed: string) => seed.repeat(64).slice(0, 64);

async function chat(scope: { accountId: string; workspaceId: string }) {
  const session = await createSession(client.db, {
    ...scope,
    initialMessage: "hello",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  return session.id;
}

async function fixture() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `call-recordings-account-${suffix}`,
    accountName: "Call recordings",
    workspaceExternalSource: "test",
    workspaceExternalId: `call-recordings-workspace-${suffix}`,
    workspaceName: "Call recordings",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  const sessionId = await chat(scope);
  const subjectId = grant.subjectId;
  return { ...scope, sessionId, subjectId, actor: { workspaceId: scope.workspaceId, subjectId } };
}

async function startCall(input: Awaited<ReturnType<typeof fixture>>) {
  const started = await withWorkspaceSessionActivityRls(client.db, input.workspaceId, (db) =>
    db.transaction((tx) =>
      beginSessionRealtimeInTransaction(tx as unknown as SessionActivityDatabase, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        operationId: crypto.randomUUID(),
        ownerSubjectId: input.subjectId,
        browserInstanceId: `browser-${crypto.randomUUID()}`,
        ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
        model: "gpt-live-1-boulder-alpha" as const,
      }),
    ),
  );
  return started.mode.id;
}

async function claimTurn(input: Awaited<ReturnType<typeof fixture>>) {
  await initializeSessionStartAtomically(client.db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const claim = await claimSessionWorkForAttempt(client.db, input.workspaceId, {
    sessionId: input.sessionId,
    workflowId: `session-${input.sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    dispatchId: `call-recordings-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error(`claim failed: ${claim.reason}`);
  return claim.turn.id;
}

describe("call recordings", () => {
  test("one private recording per call, on the call's clock, readable only from its chat", async () => {
    const scope = await fixture();
    const realtimeId = await startCall(scope);
    const recordingId = crypto.randomUUID();
    const input = {
      ...scope.actor,
      accountId: scope.accountId,
      sessionId: scope.sessionId,
      realtimeId,
      recordingId,
      audioMimeType: "audio/webm;codecs=opus",
      // Only a duration crosses the wire: the client has captured for 90 s.
      startedMillisecondsAgo: 90_000,
    };
    const before = Date.now();
    const first = await createCallRecording(client.db, input);
    expect(first.created).toBeTrue();
    expect(first.recording).toMatchObject({
      id: recordingId,
      purpose: "call",
      visibility: "private",
    });
    // The server starts the call clock 90 s before its own now, and answers
    // with the call clock's time on its own clock.
    expect(first.elapsedMilliseconds).toBeGreaterThanOrEqual(90_000);
    expect(first.elapsedMilliseconds).toBeLessThan(95_000);
    const startedAt = Date.parse(first.recording.startedAt);
    expect(startedAt).toBeGreaterThanOrEqual(before - 90_000 - 1_000);
    expect(startedAt).toBeLessThanOrEqual(Date.now() - 90_000 + 1_000);
    // A second client of the same call (a reload) gets the same recording.
    const again = await createCallRecording(client.db, {
      ...input,
      recordingId: crypto.randomUUID(),
      // Whatever the reloaded page says, the call clock stays the first one.
      startedMillisecondsAgo: 0,
    });
    expect(again).toMatchObject({ created: false, recording: { id: recordingId } });
    expect(again.elapsedMilliseconds).toBeGreaterThanOrEqual(first.elapsedMilliseconds);
    expect(again.recording.startedAt).toBe(first.recording.startedAt);
    // A call in another chat is refused.
    const otherChat = await chat(scope);
    await expect(
      createCallRecording(client.db, {
        ...input,
        sessionId: otherChat,
        recordingId: crypto.randomUUID(),
      }),
    ).rejects.toThrow();

    // The owner can't share it with the workspace.
    await expect(
      updateRecording(client.db, { ...scope.actor, recordingId, visibility: "workspace" }),
    ).rejects.toMatchObject({ code: "call_private" });

    // No frames yet: the hand-off says so, at the call-clock time its client stamped.
    expect(
      await getCallRecordingSummary(client.db, {
        ...scope.actor,
        sessionId: scope.sessionId,
        realtimeId,
        asOf: new Date(),
        callClockMs: 61_500,
      }),
    ).toEqual({ recordingId, atMilliseconds: 61_500, framesRecorded: false });
    // A hand-off its client did not stamp has no time.
    expect(
      await getCallRecordingSummary(client.db, {
        ...scope.actor,
        sessionId: scope.sessionId,
        realtimeId,
        asOf: new Date(),
        callClockMs: null,
      }),
    ).toEqual({ recordingId, atMilliseconds: null, framesRecorded: false });

    // Audio chunks on track 0 and a frame on track 1 at 0:30.
    await reserveRecordingChunks(client.db, {
      ...scope.actor,
      recordingId,
      trackNumber: 0,
      chunks: [0, 1].map((chunkNumber) => ({
        chunkNumber,
        byteLength: 100,
        sha256: sha(String(chunkNumber)),
        startMilliseconds: chunkNumber * 5_000,
        durationMilliseconds: 5_000,
        ...(chunkNumber === 0 ? { startsRun: true } : {}),
      })),
    });
    await markRecordingChunksUploaded(client.db, {
      ...scope.actor,
      recordingId,
      trackNumber: 0,
      chunkNumbers: [0, 1],
    });
    await reserveRecordingChunks(client.db, {
      ...scope.actor,
      recordingId,
      trackNumber: 1,
      chunks: [
        {
          chunkNumber: 0,
          byteLength: 50,
          sha256: sha("f"),
          startMilliseconds: 30_000,
          durationMilliseconds: 0,
        },
      ],
    });
    // Reserved but not yet confirmed: the hand-off does not claim it.
    expect(
      await getCallRecordingSummary(client.db, {
        ...scope.actor,
        sessionId: scope.sessionId,
        realtimeId,
        asOf: new Date(),
        callClockMs: 61_500,
      }),
    ).toMatchObject({ framesRecorded: false });
    await markRecordingChunksUploaded(client.db, {
      ...scope.actor,
      recordingId,
      trackNumber: 1,
      chunkNumbers: [0],
    });
    const afterFrame = new Date();
    expect(
      await getCallRecordingSummary(client.db, {
        ...scope.actor,
        sessionId: scope.sessionId,
        realtimeId,
        asOf: afterFrame,
        callClockMs: 61_500,
      }),
    ).toMatchObject({ framesRecorded: true });
    // A hand-off before the frame on the call's clock does not claim it.
    expect(
      await getCallRecordingSummary(client.db, {
        ...scope.actor,
        sessionId: scope.sessionId,
        realtimeId,
        asOf: afterFrame,
        callClockMs: 10_000,
      }),
    ).toMatchObject({ framesRecorded: false });
    // Nor does one admitted before the frame was reserved, however late a retry asks.
    expect(
      await getCallRecordingSummary(client.db, {
        ...scope.actor,
        sessionId: scope.sessionId,
        realtimeId,
        asOf: new Date(afterFrame.getTime() - 60_000),
        callClockMs: 61_500,
      }),
    ).toMatchObject({ framesRecorded: false });

    const index = await readRecordingMediaIndex(client.db, {
      ...scope.actor,
      sessionId: scope.sessionId,
      recordingId,
    });
    expect(index?.tracks.map((track) => [track.kind, track.source, track.chunks.length])).toEqual([
      ["audio", "microphone", 2],
      ["video", "shared_video", 1],
    ]);
    expect(index?.tracks[1]!.chunks[0]).toMatchObject({ startMilliseconds: 30_000 });
    // Where each run begins is kept for the media tools.
    expect(index?.tracks[0]!.chunks.map((chunk) => chunk.startsRun)).toEqual([true, false]);
    // A reloaded page finds the call's recording and continues its numbers.
    const reloaded = await createCallRecording(client.db, {
      ...input,
      recordingId: crypto.randomUUID(),
    });
    expect(reloaded.created).toBeFalse();
    expect(reloaded.recording.id).toBe(recordingId);
    expect(reloaded.recording.tracks.map((track) => track.nextChunkNumber)).toEqual([2, 1]);
    // A call is never finalized: its length and track totals follow its uploaded chunks.
    expect(reloaded.recording.durationMilliseconds).toBe(10_000);
    expect(
      reloaded.recording.tracks.map((track) => [
        track.chunkCount,
        track.totalBytes,
        track.durationMilliseconds,
      ]),
    ).toEqual([
      [2, 200, 10_000],
      [1, 50, 30_000],
    ]);
    // Not from another chat, and not for another person.
    expect(
      await readRecordingMediaIndex(client.db, {
        ...scope.actor,
        sessionId: otherChat,
        recordingId,
      }),
    ).toBeNull();
    expect(
      await readRecordingMediaIndex(client.db, {
        workspaceId: scope.workspaceId,
        subjectId: `subject-${crypto.randomUUID()}`,
        sessionId: scope.sessionId,
        recordingId,
      }),
    ).toBeNull();
    // Calls never show up among the person's recordings.
    const listed = await listRecordings(client.db, { ...scope.actor });
    expect(listed.recordings.some((recording) => recording.id === recordingId)).toBeFalse();
  });

  test("a call recording is due a day after the server created it, or at once where no audio is kept", async () => {
    const scope = await fixture();
    const old = crypto.randomUUID();
    const fresh = crypto.randomUUID();
    // One call per chat at a time: start each in its own chat.
    const ids: string[] = [];
    const clientStarts = new Map<string, number>([
      // A client claiming it started a day ago (or a forged duration) cannot age the recording.
      [old, 25 * 60 * 60 * 1_000],
      [fresh, 0],
    ]);
    for (const [recordingId, startedMillisecondsAgo] of clientStarts) {
      const sessionId = await chat(scope);
      const realtimeId = await startCall({ ...scope, sessionId });
      const { recording } = await createCallRecording(client.db, {
        ...scope.actor,
        accountId: scope.accountId,
        sessionId,
        realtimeId,
        recordingId,
        audioMimeType: "audio/aac",
        startedMillisecondsAgo,
      });
      // The stored start is at most ten minutes before the server's now.
      const stored = Date.parse(recording.startedAt);
      expect(stored).toBeGreaterThanOrEqual(Date.now() - CALL_RECORDING_MAX_STARTED_AGO_MS - 5_000);
      expect(stored).toBeLessThanOrEqual(Date.now());
      ids.push(recordingId);
    }
    const dueOf = async () =>
      (await listDueRecordingRetention(client.db, 200)).filter((row) =>
        ids.includes(row.recordingId),
      );
    // Neither is due yet: retention counts from when the server created them.
    expect(await dueOf()).toEqual([]);
    await shared.admin`
      update recordings set created_at = now() - interval '25 hours'
      where id = ${old}`;
    const ours = await dueOf();
    expect(ours).toEqual([
      expect.objectContaining({
        kind: "recording",
        recordingId: old,
        workspaceId: scope.workspaceId,
      }),
    ]);

    // A workspace that now keeps no recording audio drops its calls at once.
    await shared.admin`
      update workspaces
      set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{recordings}',
        '{"retention":{"audioDays":0}}'::jsonb)
      where id = ${scope.workspaceId}`;
    expect((await dueOf()).map((row) => row.recordingId).sort()).toEqual([old, fresh].sort());
    // Keeping audio for some days again leaves the fresh one its day.
    await shared.admin`
      update workspaces
      set settings = jsonb_set(settings, '{recordings}', '{"retention":{"audioDays":3}}'::jsonb)
      where id = ${scope.workspaceId}`;
    expect((await dueOf()).map((row) => row.recordingId)).toEqual([old]);
  });
});

describe("dictations taken into a chat", () => {
  async function dictation(scope: Awaited<ReturnType<typeof fixture>>) {
    const recordingId = crypto.randomUUID();
    await createRecording(client.db, {
      ...scope.actor,
      accountId: scope.accountId,
      recordingId,
      purpose: "dictation",
      visibility: "private",
      tracks: [{ trackNumber: 0, source: "microphone", mimeType: "audio/webm" }],
    });
    return recordingId;
  }

  test("a dictation is taken once, only by its owner, and only a dictation", async () => {
    const scope = await fixture();
    const recordingId = await dictation(scope);
    expect(
      await takeDictation(client.db, { ...scope.actor, recordingId, sessionId: scope.sessionId }),
    ).toEqual({ taken: true, ownerSubjectId: scope.subjectId });
    // Taking it again, into this chat or another, is refused: its text goes in once.
    await expect(
      takeDictation(client.db, { ...scope.actor, recordingId, sessionId: scope.sessionId }),
    ).rejects.toMatchObject({ code: "already_taken" });
    const otherChat = await chat(scope);
    await expect(
      takeDictation(client.db, { ...scope.actor, recordingId, sessionId: otherChat }),
    ).rejects.toMatchObject({ code: "already_taken" });
    // A taken dictation is used: it is not offered again.
    const listed = await listRecordings(client.db, { ...scope.actor, purpose: "dictation" });
    expect(listed.recordings.some((recording) => recording.id === recordingId)).toBeFalse();

    const meeting = crypto.randomUUID();
    await createRecording(client.db, {
      ...scope.actor,
      accountId: scope.accountId,
      recordingId: meeting,
      visibility: "private",
      tracks: [{ trackNumber: 0, source: "microphone", mimeType: "audio/webm" }],
    });
    await expect(
      takeDictation(client.db, {
        ...scope.actor,
        recordingId: meeting,
        sessionId: scope.sessionId,
      }),
    ).rejects.toMatchObject({ code: "purpose_mismatch" });
  });

  test("where the workspace keeps no audio, taking deletes the dictation instead", async () => {
    const scope = await fixture();
    const recordingId = await dictation(scope);
    expect(
      await takeDictation(client.db, {
        ...scope.actor,
        recordingId,
        sessionId: scope.sessionId,
        keepAudio: false,
      }),
    ).toEqual({ taken: false, ownerSubjectId: scope.subjectId });
    const [row] = await shared.admin<{ state: string; sessionId: string | null }[]>`
      select state, session_id as "sessionId" from recordings where id = ${recordingId}`;
    expect(row).toEqual({ state: "deleting", sessionId: null });
    // It is gone: not offered again, and a repeat take finds nothing.
    const listed = await listRecordings(client.db, { ...scope.actor, purpose: "dictation" });
    expect(listed.recordings.some((recording) => recording.id === recordingId)).toBeFalse();
    await expect(
      takeDictation(client.db, {
        ...scope.actor,
        recordingId,
        sessionId: scope.sessionId,
        keepAudio: false,
      }),
    ).rejects.toMatchObject({ name: "RecordingNotFoundError" });
  });

  test("a message carries exactly the dictations it names, once, the same on a retry", async () => {
    const scope = await fixture();
    const turnId = await claimTurn(scope);
    const take = async () => {
      const recordingId = await dictation(scope);
      await takeDictation(client.db, { ...scope.actor, recordingId, sessionId: scope.sessionId });
      return recordingId;
    };
    const named = await take();
    // Taken, but its text was cleared away before sending: no message names it.
    const discarded = await take();
    const attach = (turn: string, recordingIds: string[]) =>
      attachTakenDictationsToTurn(client.db, {
        ...scope.actor,
        sessionId: scope.sessionId,
        turnId: turn,
        recordingIds,
      });
    expect(await attach(turnId, [named])).toEqual([
      { recordingId: named, durationMilliseconds: 0 },
    ]);
    // The same turn again (a retried attempt) gets the same answer.
    expect(await attach(turnId, [named])).toEqual([
      { recordingId: named, durationMilliseconds: 0 },
    ]);
    // A later message that names nothing carries nothing, whatever was taken before it.
    const laterTurn = crypto.randomUUID();
    expect(await attach(laterTurn, [])).toEqual([]);
    // One that names a dictation another message carries gets nothing for it.
    expect(await attach(laterTurn, [named])).toEqual([]);
    // Nor one that names a dictation of another chat, or of nobody.
    const elsewhere = await dictation(scope);
    const otherChat = await chat(scope);
    await takeDictation(client.db, {
      ...scope.actor,
      recordingId: elsewhere,
      sessionId: otherChat,
    });
    expect(await attach(laterTurn, [elsewhere, crypto.randomUUID()])).toEqual([]);
    const [row] = await shared.admin<{ attachedTurnId: string | null }[]>`
      select attached_turn_id as "attachedTurnId" from recordings where id = ${discarded}`;
    expect(row!.attachedTurnId).toBeNull();
  });
});
