import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AccessGrant } from "@opengeni/contracts";
import { createAndStartSessionWithOutcome, type ApiRouteDeps } from "@opengeni/core";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { resolveTurnExecutionPolicyV1 } from "@opengeni/config";
import {
  appendRecordingLiveSegments,
  claimRecordingTranscriptVersion,
  claimSessionWorkForAttempt,
  completeRecordingTranscriptVersion,
  createDb,
  createRecording,
  createRecordingPerson,
  createWorkspace,
  ensureManagedAccessForUser,
  finalizeRecording,
  getRecording,
  importRecordingTranscript,
  listRecordingNotes,
  markRecordingChunksUploaded,
  markRecordingImageUploaded,
  rememberEndUserLabel,
  reserveRecordingChunks,
  reserveRecordingImage,
  saveRecordingNote,
  startRecordingLiveTrack,
  updateRecording,
  updateRecordingSegments,
  updateRecordingSpeakers,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  formatMeetingTimestamp,
  meetingLink,
  parseMeetingTimestamp,
  registerMeetingTools,
} from "../src/mcp/meeting-tools";
import sharp from "sharp";

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
beforeAll(async () => {
  shared = await acquireSharedTestDatabase("meeting-tools");
  if (shared) client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
});

type Handler = (input: Record<string, unknown>) => Promise<{
  content: Array<
    { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
}>;

/** The meeting tools as an agent acting for `subjectId` calls them. */
function toolsFor(
  grant: AccessGrant,
  sessionId: string = crypto.randomUUID(),
  extraDeps: Partial<ApiRouteDeps> = {},
) {
  const raw = rawToolsFor(grant, sessionId, extraDeps);
  return async (name: string, input: Record<string, unknown>) => {
    const result = await raw(name, input);
    const first = result.content[0]!;
    return {
      ...JSON.parse(first.type === "text" ? first.text : "{}"),
      isError: result.isError === true,
    };
  };
}

/** The tools' whole results, pictures included. */
function rawToolsFor(
  grant: AccessGrant,
  sessionId: string = crypto.randomUUID(),
  extraDeps: Partial<ApiRouteDeps> = {},
) {
  const handlers = new Map<string, { handler: Handler; schema: Record<string, unknown> }>();
  const server = {
    registerTool(name: string, config: { inputSchema: Record<string, unknown> }, handler: Handler) {
      handlers.set(name, { handler, schema: config.inputSchema });
    },
  };
  registerMeetingTools({
    server: server as never,
    deps: { db: client!.db, ...extraDeps } as unknown as ApiRouteDeps,
    grant,
    sessionId,
    authorize: async () => undefined,
    json: (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] }),
  });
  return async (name: string, input: Record<string, unknown>) => {
    const tool = handlers.get(name)!;
    // Apply the declared defaults the way the MCP server does.
    const { z } = await import("zod/v4");
    const parsed = z.object(tool.schema as never).parse(input) as Record<string, unknown>;
    return await tool.handler(parsed);
  };
}

async function fixture() {
  const db = client!.db;
  const ownerUserId = `meeting-owner-${crypto.randomUUID()}`;
  await shared!.admin`
    insert into auth_users (id, name, email, email_verified)
    values (${ownerUserId}, 'Ingrid Solberg', ${`${ownerUserId}@example.test`}, true)`;
  const access = await ensureManagedAccessForUser(db, {
    userId: ownerUserId,
    email: `${ownerUserId}@example.test`,
    name: "Ingrid Solberg",
  });
  const { accountId, workspaceId } = access.workspaceGrants.find(
    (grant) => grant.workspaceId === access.defaultWorkspaceId,
  )!;
  const owner = `user:${ownerUserId}`;
  const grantFor = (subjectId: string): AccessGrant => ({
    accountId,
    workspaceId,
    subjectId,
    principalKind: "human_session",
    permissions: ["workspace:read", "sessions:read"],
  });
  const actor = { workspaceId, subjectId: owner };

  async function meeting(input: {
    /** Unnamed, as a meeting nobody named, when not given. */
    title?: string;
    visibility: "private" | "workspace";
    segments?: Array<{ at: number; label: string; text: string }>;
    /** Another workspace (and its organization) to store it in; this one by default. */
    in?: { accountId: string; workspaceId: string };
    /** Who recorded it; the owner by default. */
    by?: string;
  }) {
    const recordingId = crypto.randomUUID();
    const storedIn = {
      workspaceId: input.in?.workspaceId ?? workspaceId,
      subjectId: input.by ?? owner,
    };
    await createRecording(db, {
      ...storedIn,
      accountId: input.in?.accountId ?? accountId,
      recordingId,
      ...(input.title === undefined ? {} : { title: input.title }),
      visibility: input.visibility,
      tracks: [{ trackNumber: 0, source: "microphone", mimeType: "audio/webm" }],
    });
    if (!input.segments) return recordingId;
    await reserveRecordingChunks(db, {
      ...storedIn,
      recordingId,
      trackNumber: 0,
      chunks: [
        {
          chunkNumber: 0,
          byteLength: 100,
          sha256: "a".repeat(64),
          startMilliseconds: 0,
          durationMilliseconds: 300_000,
        },
      ],
    });
    await markRecordingChunksUploaded(db, {
      ...storedIn,
      recordingId,
      trackNumber: 0,
      chunkNumbers: [0],
    });
    const versionId = crypto.randomUUID();
    await finalizeRecording(db, {
      ...storedIn,
      recordingId,
      tracks: [{ trackNumber: 0, chunkCount: 1 }],
      transcription: { providerId: "elevenlabs", model: "scribe_v2", options: {} },
      versionId,
    });
    const processingOwner = crypto.randomUUID();
    await claimRecordingTranscriptVersion(db, {
      ...storedIn,
      versionId,
      processingOwner,
      leaseSeconds: 600,
    });
    await completeRecordingTranscriptVersion(db, {
      ...storedIn,
      versionId,
      processingOwner,
      languages: ["en"],
      diarized: true,
      diarization: "provider",
      audioMilliseconds: 300_000,
      segments: input.segments.map((segment) => ({
        startMilliseconds: segment.at,
        endMilliseconds: segment.at + 4_000,
        trackNumber: 0,
        speakerLabel: segment.label,
        text: segment.text,
      })),
    });
    return recordingId;
  }
  /** A workspace the owner (and anyone named) belongs to, in this organization or another. */
  async function workspace(
    name: string,
    options: { accountId?: string; members?: string[]; permissions?: string[] } = {},
  ): Promise<{ accountId: string; workspaceId: string }> {
    const account =
      options.accountId ??
      String(
        (await shared!.admin`insert into managed_accounts (name) values (${name}) returning id`)[0]!
          .id,
      );
    const created = await createWorkspace(db, { accountId: account, name });
    const permissions = JSON.stringify(options.permissions ?? ["sessions:read", "sessions:create"]);
    for (const subjectId of [owner, ...(options.members ?? [])]) {
      await shared!
        .admin`insert into workspace_memberships (account_id, workspace_id, subject_id, permissions)
        values (${account}, ${created.id}, ${subjectId}, ${permissions}::jsonb)`;
    }
    return { accountId: account, workspaceId: created.id };
  }
  async function leave(fromWorkspaceId: string) {
    await shared!.admin`delete from workspace_memberships
      where workspace_id = ${fromWorkspaceId} and subject_id = ${owner}`;
  }
  return { accountId, workspaceId, owner, actor, grantFor, meeting, workspace, leave };
}

describe("meeting tools", () => {
  test("timestamps read and write as m:ss and h:mm:ss", () => {
    expect(parseMeetingTimestamp("12:31")).toBe(751_000);
    expect(parseMeetingTimestamp("1:05:00")).toBe(3_900_000);
    expect(parseMeetingTimestamp("0:60")).toBeNull();
    expect(parseMeetingTimestamp("soon")).toBeNull();
    expect(formatMeetingTimestamp(751_400)).toBe("12:31");
    expect(formatMeetingTimestamp(3_900_000)).toBe("1:05:00");
  });

  test("search finds meetings by words and speaker, with the matching lines, page by page", async () => {
    if (!client) return;
    const scope = await fixture();
    const call = toolsFor(scope.grantFor(scope.owner));
    const roof = await scope.meeting({
      title: "Site walk",
      visibility: "workspace",
      segments: [
        { at: 0, label: "speaker_0", text: "Welcome." },
        { at: 65_000, label: "speaker_1", text: "The roof budget is tight." },
      ],
    });
    await updateRecordingSpeakers(client.db, {
      ...scope.actor,
      recordingId: roof,
      assignments: [{ label: "speaker_1", name: "Tomas" }],
    });
    const standup = await scope.meeting({
      title: "Standup",
      visibility: "private",
      segments: [{ at: 0, label: "speaker_0", text: "Roof crew starts Monday." }],
    });

    const found = await call("meetings_search", { query: "roof" });
    expect(found.meetings.map((meeting: { id: string }) => meeting.id).sort()).toEqual(
      [roof, standup].sort(),
    );
    const walk = found.meetings.find((meeting: { id: string }) => meeting.id === roof);
    expect(walk).toMatchObject({
      title: "Site walk",
      status: "ready",
      visibility: "workspace",
      recordedBy: "Ingrid Solberg",
      duration: "5:00",
      speakers: ["Speaker 1", "Tomas"],
      matches: ["[1:05] Tomas: The roof budget is tight."],
    });
    expect(found.meetings.find((meeting: { id: string }) => meeting.id === standup)).toMatchObject({
      visibility: "only_me",
    });
    // Each meeting carries its link last, after the fields results had before.
    expect(walk.link).toBe(`meeting:${roof}`);
    for (const meeting of found.meetings) expect(Object.keys(meeting).at(-1)).toBe("link");

    expect((await call("meetings_search", { person: "tomas" })).meetings).toHaveLength(1);
    const first = await call("meetings_search", { limit: 1 });
    expect(first.meetings).toHaveLength(1);
    const second = await call("meetings_search", { limit: 1, cursor: first.nextCursor });
    expect(second.meetings).toHaveLength(1);
    expect(second.meetings[0].id).not.toBe(first.meetings[0].id);
    expect(second.nextCursor).toBeNull();
    expect(await call("meetings_search", { cursor: "nonsense" })).toMatchObject({
      isError: true,
      error: { code: "invalid_cursor" },
    });
  });

  test("search and read name who recorded a meeting for product end users too, by their product id", async () => {
    if (!client) return;
    const scope = await fixture();
    const call = toolsFor(scope.grantFor(scope.owner));
    const endUser = async (profile?: { displayName?: string; email?: string }) => {
      const subjectId = `external_user:${crypto.randomUUID()}`;
      await shared!.admin`insert into workspace_memberships
          (account_id, workspace_id, subject_id, permissions)
        values (${scope.accountId}, ${scope.workspaceId}, ${subjectId},
          ${JSON.stringify(["sessions:read", "sessions:create"])}::jsonb)`;
      if (profile)
        await shared!.admin`insert into organization_end_user_profiles
            (account_id, subject_id, display_name, email)
          values (${scope.accountId}, ${subjectId}, ${profile.displayName ?? null},
            ${profile.email ?? null})`;
      return subjectId;
    };
    const named = await endUser({ displayName: "Kari Nordmann", email: "kari@example.test" });
    // The product's own id for Kari, as the product sent it.
    await shared!.admin`insert into organization_end_user_labels
        (account_id, subject_id, source, external_id)
      values (${scope.accountId}, ${named}, 'default', 'crm-42')`;
    const emailOnly = await endUser({ email: "ola@example.test" });
    const unnamed = await endUser();
    const meetings = {
      named: await scope.meeting({ title: "Crew briefing", visibility: "workspace", by: named }),
      emailOnly: await scope.meeting({ title: "Handover", visibility: "workspace", by: emailOnly }),
      unnamed: await scope.meeting({ title: "Inspection", visibility: "workspace", by: unnamed }),
    };
    const recordedBy = async () => {
      const found = (await call("meetings_search", {})).meetings as Array<{
        id: string;
        recordedBy?: string;
      }>;
      const read = async (id: string) =>
        (await call("meeting_read", { meetingId: id })).meeting.recordedBy as string | undefined;
      return {
        search: Object.fromEntries(
          Object.entries(meetings).map(([key, id]) => [
            key,
            found.find((meeting) => meeting.id === id)?.recordedBy,
          ]),
        ),
        read: {
          named: await read(meetings.named),
          emailOnly: await read(meetings.emailOnly),
          unnamed: await read(meetings.unnamed),
        },
      };
    };
    const expected = { named: "Kari Nordmann", emailOnly: "ola@example.test", unnamed: undefined };
    expect(await recordedBy()).toEqual({ search: expected, read: expected });

    // A member name in this workspace comes before an email, never before a name.
    for (const subjectId of [named, emailOnly])
      await shared!.admin`update workspace_memberships set subject_label = 'Site lead'
        where workspace_id = ${scope.workspaceId} and subject_id = ${subjectId}`;
    const relabelled = { ...expected, emailOnly: "Site lead" };
    expect(await recordedBy()).toEqual({ search: relabelled, read: relabelled });

    // Next to each name, the person's id: the product's own id when it is on
    // record, else the id of the end user; never the subject itself.
    const ids = async () => {
      const found = (await call("meetings_search", {})).meetings as Array<{
        id: string;
        recordedById?: string;
      }>;
      const read = async (id: string) =>
        (await call("meeting_read", { meetingId: id })).meeting.recordedById as string | undefined;
      const result: Record<string, { search?: string; read?: string }> = {};
      for (const [key, id] of Object.entries(meetings))
        result[key] = {
          search: found.find((meeting) => meeting.id === id)?.recordedById,
          read: await read(id),
        };
      return result;
    };
    const uuid = (subjectId: string) => subjectId.slice("external_user:".length);
    expect(await ids()).toEqual({
      named: { search: "crm-42", read: "crm-42" },
      emailOnly: { search: uuid(emailOnly), read: uuid(emailOnly) },
      unnamed: { search: uuid(unnamed), read: uuid(unnamed) },
    });

    const everything = JSON.stringify([
      await call("meetings_search", {}),
      await call("meeting_read", { meetingId: meetings.named }),
      await call("meeting_read", { meetingId: meetings.unnamed }),
    ]);
    expect(everything).not.toContain("external_user:");
    expect(everything).not.toContain(uuid(named));
  });

  test("read gives details once, speaker-named lines in parts, and stretches by time", async () => {
    if (!client) return;
    const scope = await fixture();
    const call = toolsFor(scope.grantFor(scope.owner));
    const segments = Array.from({ length: 60 }, (_, index) => ({
      at: index * 5_000,
      label: index % 10 < 5 ? "speaker_0" : "speaker_1",
      text: `Point number ${index} about the schedule, which runs long enough to fill a line.`,
    }));
    const recordingId = await scope.meeting({
      title: "Planning",
      visibility: "workspace",
      segments,
    });
    await updateRecordingSpeakers(client.db, {
      ...scope.actor,
      recordingId,
      assignments: [{ label: "speaker_0", name: "Ingrid" }],
    });

    const part = await call("meeting_read", { meetingId: recordingId, maxChars: 1_500 });
    expect(part.meeting).toMatchObject({
      title: "Planning",
      status: "ready",
      recordedBy: "Ingrid Solberg",
      recordedById: scope.owner.slice("user:".length),
      recordedByYou: true,
      speakers: [
        { label: "speaker_0", name: "Ingrid" },
        { label: "speaker_1", name: "Speaker 2" },
      ],
      link: meetingLink(recordingId),
    });
    expect(Object.keys(part.meeting).at(-1)).toBe("link");
    // The recorder's name, and whether it is the person the agent acts for:
    // a person, or someone who came in through a product.
    const colleague = toolsFor(scope.grantFor(`user:colleague-${crypto.randomUUID()}`));
    expect((await colleague("meeting_read", { meetingId: recordingId })).meeting).toMatchObject({
      recordedBy: "Ingrid Solberg",
      recordedByYou: false,
    });
    const endUser = `external_user:${crypto.randomUUID()}`;
    await rememberEndUserLabel(client.db, {
      accountId: scope.accountId,
      subjectId: endUser,
      source: "product",
      externalId: "customer-42",
      displayName: "Kari Nordmann",
    });
    const theirs = await scope.meeting({ title: "Site visit", visibility: "workspace" });
    await shared!.admin`update recordings set owner_subject_id = ${endUser} where id = ${theirs}`;
    expect(
      (await toolsFor(scope.grantFor(endUser))("meeting_read", { meetingId: theirs })).meeting,
    ).toMatchObject({ recordedBy: "Kari Nordmann", recordedByYou: true });
    expect((await call("meeting_read", { meetingId: theirs })).meeting).toMatchObject({
      recordedBy: "Kari Nordmann",
      recordedById: "product/customer-42",
      recordedByYou: false,
    });
    expect(part.transcript).toMatchObject({ version: 1, model: "scribe_v2", current: true });
    const lines = part.lines.split("\n");
    // One speaker's consecutive segments read as one line.
    expect(lines[0]).toStartWith("[0:00] Ingrid: Point number 0 about");
    expect(lines[0]).toContain("Point number 1 about");
    expect(part.nextCursor).toStartWith("t:");

    const next = await call("meeting_read", { meetingId: recordingId, cursor: part.nextCursor });
    expect(next.meeting).toBeUndefined();
    expect(next.lines.length).toBeGreaterThan(0);
    expect(next.lines).not.toContain("Point number 0 about");
    expect(next.nextCursor).toBeNull();

    // Only segments overlapping the stretch: 12 (1:00) and 13 (1:05), both Ingrid's.
    const stretch = await call("meeting_read", {
      meetingId: recordingId,
      from: "1:00",
      to: "1:10",
    });
    expect(stretch.lines).toBe(
      [
        "[1:00] Ingrid: Point number 12 about the schedule, which runs long enough to fill a line. Point number 13 about the schedule, which runs long enough to fill a line.",
      ].join("\n"),
    );
    expect(await call("meeting_read", { meetingId: recordingId, from: "noon" })).toMatchObject({
      isError: true,
      error: { code: "invalid_time" },
    });
  });

  test("images show at their moments in every part, and come with their pictures when asked", async () => {
    if (!client) return;
    const scope = await fixture();
    const segments = Array.from({ length: 60 }, (_, index) => ({
      at: index * 5_000,
      label: "speaker_0",
      text: `Point number ${index} about the release, which runs long enough to fill a line.`,
    }));
    const recordingId = await scope.meeting({
      title: "Release",
      visibility: "workspace",
      segments,
    });
    const stored = new Map<string, Uint8Array>();
    const picture = await sharp({
      create: { width: 3_000, height: 2_000, channels: 3, background: "#3366cc" },
    })
      .png()
      .toBuffer();
    async function addImage(
      positionMilliseconds: number,
      source: "screenshot" | "camera",
      context?: Record<string, unknown>,
    ) {
      const imageId = crypto.randomUUID();
      const reserved = await reserveRecordingImage(client!.db, {
        ...scope.actor,
        recordingId,
        image: {
          imageId,
          positionMilliseconds,
          source,
          mimeType: "image/png",
          byteLength: picture.byteLength,
          sha256: "b".repeat(64),
          ...(context ? { context } : {}),
        } as never,
      });
      stored.set(reserved.objectKey, new Uint8Array(picture));
      await markRecordingImageUploaded(client!.db, { ...scope.actor, recordingId, imageId });
    }
    const windowText = "Release checklist. ".repeat(400);
    await addImage(12_000, "screenshot", {
      app: "Safari",
      title: "Release checklist",
      url: "https://tracker.example.test/release/12",
      text: windowText,
    });
    await addImage(150_000, "camera");
    // After the last line (4:55): it comes at the end.
    await addImage(400_000, "camera");
    const deps = {
      objectStorage: {
        getObjectBytes: async (key: string) => {
          const bytes = stored.get(key);
          return bytes ? { bytes, contentType: "image/png" } : null;
        },
      },
    } as unknown as Partial<ApiRouteDeps>;
    const call = toolsFor(scope.grantFor(scope.owner), undefined, deps);

    // Read part by part: each image once, before the first line at its moment or later.
    const parts: string[] = [];
    let read = await call("meeting_read", { meetingId: recordingId, maxChars: 1_500 });
    expect(read.meeting.images).toBe(3);
    expect(Object.keys(read.meeting).at(-1)).toBe("link");
    parts.push(read.lines);
    while (read.nextCursor) {
      read = await call("meeting_read", {
        meetingId: recordingId,
        maxChars: 1_500,
        cursor: read.nextCursor,
      });
      expect(read.meeting).toBeUndefined();
      parts.push(read.lines);
    }
    expect(parts.length).toBeGreaterThan(3);
    const lines = parts.join("\n").split("\n");
    const imageLines = lines.filter((line) => /\] Image \d/u.test(line));
    expect(imageLines).toEqual([
      '[0:12] Image 1: screenshot of Safari, "Release checklist" (tracker.example.test)',
      "[2:30] Image 2: photo",
      "[6:40] Image 3: photo",
    ]);
    const at = (text: string) => lines.findIndex((line) => line.includes(text));
    expect(at("Image 1")).toBe(at("Point number 3 ") - 1);
    expect(lines[at("Image 1") - 1]).toContain("Point number 0 ");
    expect(at("Image 2")).toBe(at("Point number 30 ") - 1);
    expect(at("Image 3")).toBe(lines.length - 1);

    // A stretch holds only its own images; with images true, their pictures too.
    const raw = rawToolsFor(scope.grantFor(scope.owner), undefined, deps);
    const stretch = await raw("meeting_read", {
      meetingId: recordingId,
      from: "0:00",
      to: "1:00",
      images: true,
    });
    const [text, details, image, ...rest] = stretch.content;
    expect(rest).toEqual([]);
    const body = JSON.parse((text as { text: string }).text);
    expect(body.lines).toContain("Image 1");
    expect(body.lines).not.toContain("Image 2");
    const about = JSON.parse((details as { text: string }).text);
    expect(about).toMatchObject({
      image: 1,
      at: "0:12",
      source: "screenshot",
      app: "Safari",
      title: "Release checklist",
      url: "https://tracker.example.test/release/12",
      windowTextCut: true,
    });
    expect(about.windowText.length).toBe(4_000);
    expect(image).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    const sent = await sharp(Buffer.from((image as { data: string }).data, "base64")).metadata();
    expect([sent.width, sent.height]).toEqual([1_568, 1_045]);

    // Without images true, no pictures; and a picture storage lost says so.
    const plain = await raw("meeting_read", { meetingId: recordingId, from: "0:00", to: "1:00" });
    expect(plain.content).toHaveLength(1);
    stored.clear();
    const lost = await raw("meeting_read", {
      meetingId: recordingId,
      from: "2:00",
      to: "3:00",
      images: true,
    });
    expect(lost.content.slice(1).map((item) => item.type)).toEqual(["text", "text"]);
    expect((lost.content[2] as { text: string }).text).toBe("Image 2: its picture can't be read.");
  });

  test("someone else's Only me meeting is not visible, and a live one reads its preview", async () => {
    if (!client) return;
    const scope = await fixture();
    const hidden = await scope.meeting({
      title: "Private",
      visibility: "private",
      segments: [{ at: 0, label: "speaker_0", text: "Secret." }],
    });
    const outsider = toolsFor(scope.grantFor(`user:someone-${crypto.randomUUID()}`));
    expect(await outsider("meeting_read", { meetingId: hidden })).toMatchObject({ found: false });
    expect((await outsider("meetings_search", {})).meetings).toEqual([]);

    const live = await scope.meeting({ title: "Live now", visibility: "workspace" });
    await startRecordingLiveTrack(client!.db, {
      ...scope.actor,
      recordingId: live,
      trackNumber: 0,
      providerId: "elevenlabs",
      model: "scribe_v2_realtime",
    });
    await appendRecordingLiveSegments(client!.db, {
      ...scope.actor,
      recordingId: live,
      trackNumber: 0,
      streamedMilliseconds: 5_000,
      pricing: () => ({ listPriceMicros: null, charge: null }),
      segments: [
        { segmentNumber: 0, startMilliseconds: 1_000, endMilliseconds: 3_000, text: "Hello all." },
        {
          segmentNumber: 1,
          startMilliseconds: 3_500,
          endMilliseconds: 5_000,
          text: "Let's start.",
        },
      ],
    });
    const read = await toolsFor(scope.grantFor(scope.owner))("meeting_read", { meetingId: live });
    expect(read.meeting).toMatchObject({ title: "Live now", status: "recording" });
    expect(read.transcript).toStartWith("live preview");
    expect(read.lines).toBe("[0:01] Microphone: Hello all. Let's start.");

    // A stretch past a whole page of live lines still continues to it.
    const later = Array.from({ length: 1_100 }, (_, index) => ({
      segmentNumber: 2 + index,
      startMilliseconds: 6_000 + index * 1_000,
      endMilliseconds: 6_900 + index * 1_000,
      text: `Line ${index}.`,
    }));
    await appendRecordingLiveSegments(client!.db, {
      ...scope.actor,
      recordingId: live,
      trackNumber: 0,
      streamedMilliseconds: 1_200_000,
      pricing: () => ({ listPriceMicros: null, charge: null }),
      segments: later,
    });
    const tools = toolsFor(scope.grantFor(scope.owner));
    const stretch = await tools("meeting_read", { meetingId: live, from: "18:20", to: "18:23" });
    expect(stretch.lines).toBe("");
    expect(stretch.nextCursor).toStartWith("live:");
    const rest = await tools("meeting_read", {
      meetingId: live,
      from: "18:20",
      to: "18:23",
      cursor: stretch.nextCursor,
    });
    expect(rest.lines).toBe("[18:20] Microphone: Line 1094. Line 1095. Line 1096.");
    expect(rest.nextCursor).toBeNull();
  });

  test("read shows the notepad and notes; saving notes checks the revision and keeps the notepad", async () => {
    if (!client) return;
    const scope = await fixture();
    const recordingId = await scope.meeting({
      title: "Budget",
      visibility: "workspace",
      segments: [{ at: 0, label: "speaker_0", text: "We approve the budget." }],
    });
    const sessionId = crypto.randomUUID();
    const tools = toolsFor(scope.grantFor(scope.owner), sessionId);

    const before = await tools("meeting_read", { meetingId: recordingId });
    expect(before.meeting.notes).toEqual({ revision: 0, text: null });
    expect(before.meeting.notepad).toBeUndefined();

    await saveRecordingNote(client.db, {
      ...scope.actor,
      recordingId,
      kind: "notepad",
      body: "- budget?",
    });
    const saved = await tools("meeting_notes_save", {
      meetingId: recordingId,
      notes: "## Decisions\n\n- The budget is approved.",
      expectedRevision: 0,
    });
    expect(saved).toEqual({ saved: true, revision: 1, isError: false });

    const after = await tools("meeting_read", { meetingId: recordingId });
    expect(after.meeting.notepad).toBe("- budget?");
    expect(after.meeting.notes).toEqual({
      revision: 1,
      text: "## Decisions\n\n- The budget is approved.",
    });
    const [row] = await shared!.admin<
      { updated_by_session_id: string; updated_by_subject_id: string }[]
    >`
      select updated_by_session_id, updated_by_subject_id from recording_notes
      where recording_id = ${recordingId} and kind = 'notes'`;
    expect(row).toEqual({ updated_by_session_id: sessionId, updated_by_subject_id: scope.owner });

    // A save against an older revision is refused with the current one.
    const stale = await tools("meeting_notes_save", {
      meetingId: recordingId,
      notes: "Something else.",
      expectedRevision: 0,
    });
    expect(stale).toMatchObject({ isError: true, error: { code: "notes_changed" } });
    expect(stale.error.message).toContain("revision 1");

    // A meeting the person can't see is not found, and its notes stay untouched.
    const hidden = await scope.meeting({ title: "Private", visibility: "private" });
    const outsider = toolsFor(scope.grantFor(`user:someone-${crypto.randomUUID()}`));
    expect(
      await outsider("meeting_notes_save", { meetingId: hidden, notes: "x", expectedRevision: 0 }),
    ).toMatchObject({ found: false });
  });

  test("edits change only part of long notes: the end nobody read survives, and a newer save still wins", async () => {
    if (!client) return;
    const scope = await fixture();
    const recordingId = await scope.meeting({ title: "Minutes", visibility: "workspace" });
    const filler = Array.from(
      { length: 500 },
      (_, index) => `- Item ${index + 1}: discussed and noted for the record.`,
    ).join("\n");
    const amendment = "## Amendment\n\n- Kari: the budget figure is NOK 40,000, not 4,000.";
    const minutes = `## Decisions\n\n- Ship in March.\n\n## Discussion\n\n${filler}\n\n${amendment}`;
    expect(minutes.length).toBeGreaterThan(20_000);
    await saveRecordingNote(client.db, {
      ...scope.actor,
      recordingId,
      kind: "notes",
      body: minutes,
    });
    await saveRecordingNote(client.db, {
      ...scope.actor,
      recordingId,
      kind: "notepad",
      body: "- budget?",
    });
    const tools = toolsFor(scope.grantFor(scope.owner), crypto.randomUUID());

    // The first read is cut and says how to read on; reading on reaches the end.
    const read = await tools("meeting_read", { meetingId: recordingId });
    expect(read.meeting.notes.revision).toBe(1);
    expect(read.meeting.notes.text).not.toContain("Amendment");
    expect(read.meeting.notes.text).toMatch(
      /more characters not shown; pass notesFrom 20000 to read on\]$/,
    );
    const rest = await tools("meeting_read", { meetingId: recordingId, notesFrom: 20_000 });
    expect(rest).toEqual({
      notes: { revision: 1, text: minutes.slice(20_000) },
      isError: false,
    });
    expect(read.meeting.notes.text.slice(0, 20_000) + rest.notes.text).toBe(minutes);
    expect(await tools("meeting_read", { meetingId: recordingId, notepadFrom: 2 })).toEqual({
      notepad: "budget?",
      isError: false,
    });

    // One decision is added near the top without ever reading the end: the
    // colleague's amendment at the end is kept as it was.
    const added = await tools("meeting_notes_save", {
      meetingId: recordingId,
      edits: [
        { oldText: "- Ship in March.", newText: "- Ship in March.\n- Hire a second installer." },
      ],
      expectedRevision: 1,
    });
    expect(added).toEqual({ saved: true, revision: 2, isError: false });
    const notes = async () =>
      (await listRecordingNotes(client!.db, { ...scope.actor, recordingId })).find(
        (note) => note.kind === "notes",
      )!;
    expect((await notes()).body).toBe(
      minutes.replace("- Ship in March.", "- Ship in March.\n- Hire a second installer."),
    );
    expect((await notes()).body.endsWith(amendment)).toBe(true);

    // A last-line addition works the same way.
    const appended = await tools("meeting_notes_save", {
      meetingId: recordingId,
      edits: [{ oldText: "not 4,000.", newText: "not 4,000.\n- Agreed by everyone." }],
      expectedRevision: 2,
    });
    expect(appended).toMatchObject({ saved: true, revision: 3 });
    expect((await notes()).body.endsWith(`${amendment}\n- Agreed by everyone.`)).toBe(true);

    // Someone else's save in between still wins: an edit against an older
    // revision is refused and changes nothing.
    await saveRecordingNote(client.db, {
      ...scope.actor,
      recordingId,
      kind: "notes",
      body: `${(await notes()).body}\n- Late addition by Ola.`,
      expectedRevision: 3,
    });
    const late = await tools("meeting_notes_save", {
      meetingId: recordingId,
      edits: [{ oldText: "- Ship in March.", newText: "- Ship in April." }],
      expectedRevision: 3,
    });
    expect(late).toMatchObject({ isError: true, error: { code: "notes_changed" } });
    expect(late.error.message).toContain("revision 4");
    expect((await notes()).body).toContain("- Ship in March.");
    expect((await notes()).body.endsWith("- Late addition by Ola.")).toBe(true);

    // Text that isn't there, or occurs more than once, saves nothing, not
    // even the edits before it.
    const missing = await tools("meeting_notes_save", {
      meetingId: recordingId,
      edits: [
        { oldText: "- Ship in March.", newText: "- Ship in April." },
        { oldText: "- Ship in May.", newText: "x" },
      ],
      expectedRevision: 4,
    });
    expect(missing).toMatchObject({ isError: true, error: { code: "edit_not_found" } });
    expect(missing.error.message).toStartWith("Edit 2:");
    const ambiguous = await tools("meeting_notes_save", {
      meetingId: recordingId,
      edits: [{ oldText: "discussed and noted", newText: "noted" }],
      expectedRevision: 4,
    });
    expect(ambiguous).toMatchObject({ isError: true, error: { code: "edit_ambiguous" } });
    expect((await notes()).revision).toBe(4);
    expect((await notes()).body).toContain("- Ship in March.");

    // Notes or edits, not both or neither; the notepad is never changed.
    expect(
      await tools("meeting_notes_save", {
        meetingId: recordingId,
        notes: "x",
        edits: [{ oldText: "a", newText: "b" }],
        expectedRevision: 4,
      }),
    ).toMatchObject({ isError: true, error: { code: "notes_or_edits" } });
    expect(
      await tools("meeting_notes_save", { meetingId: recordingId, expectedRevision: 4 }),
    ).toMatchObject({ isError: true, error: { code: "notes_or_edits" } });
    const notepad = (await listRecordingNotes(client.db, { ...scope.actor, recordingId })).find(
      (note) => note.kind === "notepad",
    )!;
    expect(notepad).toMatchObject({ body: "- budget?", revision: 1 });

    // Editing notes nobody wrote has nothing to change.
    const empty = await scope.meeting({ visibility: "workspace" });
    expect(
      await tools("meeting_notes_save", {
        meetingId: empty,
        edits: [{ oldText: "a", newText: "b" }],
        expectedRevision: 0,
      }),
    ).toMatchObject({ isError: true, error: { code: "edit_not_found" } });
  });

  test("saving notes with a name names a meeting nobody named, never one a person named", async () => {
    if (!client) return;
    const scope = await fixture();
    const tools = toolsFor(scope.grantFor(scope.owner), crypto.randomUUID());
    const titleOf = async (recordingId: string) =>
      await getRecording(client!.db, { ...scope.actor, recordingId });

    const unnamed = await scope.meeting({ visibility: "workspace" });
    expect((await titleOf(unnamed)).titleSource).toBe("default");
    expect(
      await tools("meeting_notes_save", {
        meetingId: unnamed,
        notes: "## Decisions\n\n- Ship it.",
        expectedRevision: 0,
        title: "Launch go/no-go",
      }),
    ).toEqual({ saved: true, revision: 1, titleUsed: true, isError: false });
    expect(await titleOf(unnamed)).toMatchObject({
      title: "Launch go/no-go",
      titleSource: "conversation",
    });

    const named = await scope.meeting({ title: "Budget", visibility: "workspace" });
    expect(
      await tools("meeting_notes_save", {
        meetingId: named,
        notes: "Notes.",
        expectedRevision: 0,
        title: "Something generated",
      }),
    ).toEqual({ saved: true, revision: 1, titleUsed: false, isError: false });
    expect(await titleOf(named)).toMatchObject({ title: "Budget", titleSource: "person" });

    // A refused save names nothing.
    const stale = await scope.meeting({ visibility: "workspace" });
    await tools("meeting_notes_save", { meetingId: stale, notes: "a", expectedRevision: 0 });
    expect(
      await tools("meeting_notes_save", {
        meetingId: stale,
        notes: "b",
        expectedRevision: 0,
        title: "Too late",
      }),
    ).toMatchObject({ isError: true, error: { code: "notes_changed" } });
    expect((await titleOf(stale)).titleSource).toBe("default");

    // A name that can't be used never costs the notes: blank is ignored and
    // a long one is shortened.
    const blank = await scope.meeting({ visibility: "workspace" });
    expect(
      await tools("meeting_notes_save", {
        meetingId: blank,
        notes: "Notes.",
        expectedRevision: 0,
        title: "   ",
      }),
    ).toEqual({ saved: true, revision: 1, titleUsed: false, isError: false });
    const long = await scope.meeting({ visibility: "workspace" });
    expect(
      await tools("meeting_notes_save", {
        meetingId: long,
        notes: "Notes.",
        expectedRevision: 0,
        title: "Roadmap ".repeat(60),
      }),
    ).toMatchObject({ saved: true, titleUsed: true });
    expect((await titleOf(long)).title.length).toBeLessThanOrEqual(300);
  });

  test("search and read say whether a person or a calendar event named a meeting, recorded or imported", async () => {
    if (!client) return;
    const scope = await fixture();
    const tools = toolsFor(scope.grantFor(scope.owner));
    const recorded = await scope.meeting({ visibility: "workspace" });
    // A transcript imported without a title is named after when it started,
    // as a recorded meeting nobody named is.
    const imported = crypto.randomUUID();
    await importRecordingTranscript(client.db, {
      ...scope.actor,
      accountId: scope.accountId,
      recordingId: imported,
      versionId: crypto.randomUUID(),
      startedAt: new Date("2026-11-29T09:15:00Z"),
      visibility: "workspace",
      segments: [{ startMilliseconds: 0, endMilliseconds: 4_000, speaker: "Kari", text: "Hi." }],
    });
    expect(await getRecording(client.db, { ...scope.actor, recordingId: imported })).toMatchObject({
      title: "Recording 2026-11-29 09:15 UTC",
      titleSource: "default",
    });
    const budget = await scope.meeting({ title: "Budget", visibility: "workspace" });
    // An app's title and the conversation's are guesses, as the default is.
    const created = async (title: string, titleSource: "app" | "calendar") => {
      const recordingId = crypto.randomUUID();
      await createRecording(client!.db, {
        ...scope.actor,
        accountId: scope.accountId,
        recordingId,
        title,
        titleSource,
        visibility: "workspace",
        tracks: [{ trackNumber: 0, source: "microphone", mimeType: "audio/webm" }],
      });
      return recordingId;
    };
    const fromApp = await created("Call with +47 400 00 000", "app");
    const fromCalendar = await created("Site walk", "calendar");
    const talk = await scope.meeting({ visibility: "workspace" });
    await tools("meeting_notes_save", {
      meetingId: talk,
      notes: "- Pour the deck on Friday.",
      expectedRevision: 0,
      title: "Preparing the deck pour",
    });
    expect(await getRecording(client.db, { ...scope.actor, recordingId: talk })).toMatchObject({
      title: "Preparing the deck pour",
      titleSource: "conversation",
    });

    const found = await tools("meetings_search", {});
    const namedIn = (id: string) =>
      found.meetings.find((meeting: { id: string }) => meeting.id === id);
    expect(namedIn(recorded)).toMatchObject({ named: false });
    expect(namedIn(imported)).toMatchObject({
      title: "Recording 2026-11-29 09:15 UTC",
      named: false,
    });
    expect(namedIn(fromApp)).toMatchObject({ title: "Call with +47 400 00 000", named: false });
    expect(namedIn(talk)).toMatchObject({ title: "Preparing the deck pour", named: false });
    expect(namedIn(budget)).toMatchObject({ title: "Budget", named: true });
    expect(namedIn(fromCalendar)).toMatchObject({ title: "Site walk", named: true });
    // It comes right after the title.
    expect(Object.keys(namedIn(budget)).slice(0, 3)).toEqual(["id", "title", "named"]);
    const read = (await tools("meeting_read", { meetingId: talk })).meeting;
    expect(read).toMatchObject({ named: false });
    expect(Object.keys(read).slice(0, 3)).toEqual(["id", "title", "named"]);
    for (const [meetingId, named] of [
      [imported, false],
      [fromApp, false],
      [budget, true],
      [fromCalendar, true],
    ] as const) {
      expect((await tools("meeting_read", { meetingId })).meeting.named).toBe(named);
    }

    expect(await tools("meeting_update", { meetingId: talk, title: "Crane day" })).toMatchObject({
      updated: true,
      title: "Crane day",
    });
    expect((await tools("meeting_read", { meetingId: talk })).meeting).toMatchObject({
      title: "Crane day",
      named: true,
    });
    expect(
      (await tools("meetings_search", { query: "Crane" })).meetings.map(
        (meeting: { id: string; named: boolean }) => [meeting.id, meeting.named],
      ),
    ).toEqual([[talk, true]]);
  });

  test("the person's own Only me meetings from their other workspaces of the organization, never another organization's", async () => {
    if (!client) return;
    const scope = await fixture();
    const colleague = `user:colleague-${crypto.randomUUID()}`;
    const sales = await scope.workspace("Sales", {
      accountId: scope.accountId,
      members: [colleague],
    });
    const lines = [{ at: 0, label: "speaker_0", text: "The pipeline doubled." }];
    const own = await scope.meeting({
      title: "Pipeline review",
      visibility: "private",
      segments: lines,
      in: sales,
    });
    const allHands = await scope.meeting({
      title: "All hands",
      visibility: "workspace",
      in: sales,
    });
    const tools = toolsFor(scope.grantFor(scope.owner));

    // A new one works only where it was recorded, and in their Personal
    // workspace, until they turn it on here too.
    expect((await tools("meetings_search", { query: "pipeline" })).meetings).toEqual([]);
    expect(await tools("meeting_read", { meetingId: own })).toMatchObject({ found: false });
    await updateRecording(client.db, {
      workspaceId: sales.workspaceId,
      subjectId: scope.owner,
      recordingId: own,
      reachWorkspaceIds: [scope.workspaceId],
    });

    const found = await tools("meetings_search", { query: "pipeline" });
    expect(found.meetings).toMatchObject([
      { id: own, title: "Pipeline review", visibility: "only_me", recordedIn: "Sales" },
    ]);
    const read = await tools("meeting_read", { meetingId: own });
    expect(read.meeting).toMatchObject({ title: "Pipeline review", recordedIn: "Sales" });
    expect(read.lines).toContain("The pipeline doubled.");
    expect(
      await tools("meeting_notes_save", {
        meetingId: own,
        notes: "- Doubled.",
        expectedRevision: 0,
      }),
    ).toMatchObject({ saved: true, revision: 1 });
    // Shared with Sales, it stays in Sales.
    expect(await tools("meeting_read", { meetingId: allHands })).toMatchObject({ found: false });
    expect((await tools("meetings_search", {})).meetings.map((m: { id: string }) => m.id)).toEqual([
      own,
    ]);

    // A colleague in both workspaces never sees it.
    const theirs = toolsFor({ ...scope.grantFor(colleague) });
    expect(await theirs("meeting_read", { meetingId: own })).toMatchObject({ found: false });
    expect((await theirs("meetings_search", {})).meetings).toEqual([]);

    // Another organization the same person belongs to: nothing crosses, either way.
    const elsewhere = await scope.workspace("Other organization");
    const foreign = await scope.meeting({
      title: "Their board meeting",
      visibility: "private",
      segments: [{ at: 0, label: "speaker_0", text: "Board only." }],
      in: elsewhere,
    });
    const there = toolsFor({ ...scope.grantFor(scope.owner), ...elsewhere });
    expect(await there("meeting_read", { meetingId: own })).toMatchObject({ found: false });
    expect(
      await there("meeting_notes_save", { meetingId: own, notes: "x", expectedRevision: 1 }),
    ).toMatchObject({ found: false });
    expect((await there("meetings_search", {})).meetings.map((m: { id: string }) => m.id)).toEqual([
      foreign,
    ]);
    expect(await tools("meeting_read", { meetingId: foreign })).toMatchObject({ found: false });
    expect(JSON.stringify(await tools("meetings_search", {}))).not.toContain("board");

    // Only allowed to read in Finance: the agent can read it there, never
    // write. From before meetings had a list, it works in all their workspaces.
    const finance = await scope.workspace("Finance", {
      accountId: scope.accountId,
      permissions: ["sessions:read"],
    });
    const budget = await scope.meeting({
      title: "Budget review",
      visibility: "private",
      segments: [{ at: 0, label: "speaker_0", text: "Budget holds." }],
      in: finance,
    });
    await shared!.admin`update recordings set reach_workspace_ids = null where id = ${budget}`;
    expect((await tools("meeting_read", { meetingId: budget })).lines).toContain("Budget holds.");
    expect(
      await tools("meeting_notes_save", { meetingId: budget, notes: "x", expectedRevision: 0 }),
    ).toMatchObject({ found: false });

    // Leaving Sales takes its meetings with it.
    await scope.leave(sales.workspaceId);
    expect(await tools("meeting_read", { meetingId: own })).toMatchObject({ found: false });
    expect((await tools("meetings_search", {})).meetings.map((m: { id: string }) => m.id)).toEqual([
      budget,
    ]);

    // Turned off here again, it leaves this workspace.
    const quarterly = await scope.meeting({
      title: "Quarterly",
      visibility: "private",
      segments: [{ at: 0, label: "speaker_0", text: "Quarter closes." }],
      in: finance,
    });
    await shared!.admin`update recordings set reach_workspace_ids = ${[scope.workspaceId]}::uuid[]
      where id = ${quarterly}`;
    expect((await tools("meeting_read", { meetingId: quarterly })).lines).toContain(
      "Quarter closes.",
    );
    await shared!.admin`update recordings set reach_workspace_ids = '{}' where id = ${quarterly}`;
    expect(await tools("meeting_read", { meetingId: quarterly })).toMatchObject({ found: false });
  });

  test("a Personal workspace meeting shared with a team workspace is read there, never changed", async () => {
    if (!client) return;
    const scope = await fixture();
    const colleague = `user:colleague-${crypto.randomUUID()}`;
    const team = await scope.workspace("Team", {
      accountId: scope.accountId,
      members: [colleague],
    });
    const customer = await scope.meeting({
      title: "Customer call",
      visibility: "private",
      segments: [{ at: 0, label: "speaker_0", text: "Acme renews in March." }],
    });
    const inTeam = toolsFor({ ...scope.grantFor(colleague), workspaceId: team.workspaceId });
    expect(await inTeam("meeting_read", { meetingId: customer })).toMatchObject({ found: false });

    await updateRecording(client.db, {
      ...scope.actor,
      recordingId: customer,
      visibility: "workspace",
      sharedWorkspaceId: team.workspaceId,
    });
    const found = await inTeam("meetings_search", { query: "renews" });
    expect(found.meetings).toMatchObject([
      { id: customer, title: "Customer call", visibility: "workspace" },
    ]);
    expect(found.meetings[0].recordedIn).toBeUndefined();
    expect((await inTeam("meeting_read", { meetingId: customer })).lines).toContain(
      "Acme renews in March.",
    );
    expect(
      await inTeam("meeting_notes_save", { meetingId: customer, notes: "x", expectedRevision: 0 }),
    ).toMatchObject({ error: { code: "read_only" } });

    // Unshared, it is gone from Team.
    await updateRecording(client.db, {
      ...scope.actor,
      recordingId: customer,
      visibility: "private",
    });
    expect(await inTeam("meeting_read", { meetingId: customer })).toMatchObject({ found: false });
    expect((await inTeam("meetings_search", {})).meetings).toEqual([]);
  });

  test("a meeting-summary chat reaches only its own meeting", async () => {
    if (!client) return;
    const scope = await fixture();
    const segments = [{ at: 0, label: "speaker_0", text: "Tomas orders the tiles." }];
    const own = await scope.meeting({ title: "Roof planning", visibility: "private", segments });
    const otherPrivate = await scope.meeting({ title: "1:1", visibility: "private", segments });
    const allHands = await scope.meeting({ title: "All hands", visibility: "workspace", segments });
    const otherShared = await scope.meeting({ title: "Retro", visibility: "workspace", segments });
    // The owner's own Only me meeting in another workspace of the organization.
    const sales = await scope.workspace("Sales", { accountId: scope.accountId });
    const ownInSales = await scope.meeting({
      title: "Pipeline",
      visibility: "private",
      segments,
      in: sales,
    });

    /** The summary chat for one meeting, as the worker creates it, and its live attempt's tools. */
    async function summaryTools(
      recordingId: string,
      visibility: "user_private" | "workspace_shared",
    ) {
      const { session } = await createAndStartSessionWithOutcome({
        db: client!.db,
        bus: new MemoryEventBus(),
        workflowClient: { wakeSessionWorkflow: async () => undefined },
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        visibility,
        meetingSummary: { recordingId, ownerSubjectId: scope.owner },
        initialMessage: "Write the notes.",
        resources: [],
        tools: [{ kind: "mcp", id: "opengeni" }],
        toolPolicy: { mode: "explicit", inheritedFromSessionId: null },
        metadata: { meetingSummaryRecordingId: recordingId },
        createdBy: {
          kind: "service",
          subjectId: "meeting-summary",
          label: "Opengeni meeting notes",
        },
        model: testSettings().openaiModel,
        reasoningEffort: "medium",
        sandboxBackend: "none",
        turnExecutionPolicy: resolveTurnExecutionPolicyV1(testSettings(), {
          modelId: testSettings().openaiModel,
          requestedModelId: null,
          modelSource: "deployment",
          reasoningEffort: "medium",
          reasoningSource: "deployment",
          latencyMode: "standard",
          latencyModeSource: "deployment",
        }),
        policyRole: "meeting_summary",
        firstPartyMcpPermissions: ["sessions:read"],
        firstPartyMcpTools: ["meeting_read", "meeting_notes_save"],
        createIdempotencyKey: `meeting-summary:${crypto.randomUUID()}`,
        subjectId: "meeting-summary",
      });
      const attemptId = crypto.randomUUID();
      const claimed = await claimSessionWorkForAttempt(client!.db, scope.workspaceId, {
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: `dispatch-${crypto.randomUUID()}`,
        trigger: { kind: "next" },
      });
      if (claimed.action !== "claimed") throw new Error(`not claimed: ${JSON.stringify(claimed)}`);
      const grant: AccessGrant = {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        subjectId: "meeting-summary",
        principalKind: "agent_attempt",
        permissions: ["sessions:read"],
        metadata: {
          sessionId: session.id,
          turnId: claimed.turn.id,
          attemptId,
          executionGeneration: claimed.turn.executionGeneration,
        },
      };
      return { session, call: toolsFor(grant, session.id) };
    }

    for (const [meeting, other, otherOfOwner, visibility] of [
      [own, allHands, otherPrivate, "user_private"],
      [allHands, otherShared, otherPrivate, "workspace_shared"],
    ] as const) {
      const { session, call } = await summaryTools(meeting, visibility);
      expect(await call("meetings_search", { query: "tiles" })).toMatchObject({
        isError: true,
        error: { code: "not_allowed" },
      });
      // It writes the notes; it never renames, shares or names the speakers.
      for (const change of [
        { title: "Renamed" },
        { visibility: "workspace" },
        { speakers: [{ label: "speaker_0", name: "Tomas" }] },
      ]) {
        expect(await call("meeting_update", { meetingId: meeting, ...change })).toMatchObject({
          isError: true,
          error: { code: "not_allowed" },
        });
      }
      expect(await getRecording(client.db, { ...scope.actor, recordingId: meeting })).toMatchObject(
        { title: meeting === own ? "Roof planning" : "All hands" },
      );
      for (const elsewhere of [other, otherOfOwner, ownInSales]) {
        expect(await call("meeting_read", { meetingId: elsewhere })).toMatchObject({
          found: false,
        });
        expect(
          await call("meeting_notes_save", {
            meetingId: elsewhere,
            notes: "Not mine.",
            expectedRevision: 0,
          }),
        ).toMatchObject({ found: false });
      }
      const read = await call("meeting_read", { meetingId: meeting });
      expect(read.meeting).toMatchObject({ id: meeting, notes: { revision: 0 } });
      expect(
        await call("meeting_notes_save", {
          meetingId: meeting,
          notes: "Tomas orders the tiles.",
          expectedRevision: 0,
        }),
      ).toMatchObject({ saved: true, revision: 1 });
      const notes = await listRecordingNotes(client.db, { ...scope.actor, recordingId: meeting });
      expect(notes.find((note) => note.kind === "notes")).toMatchObject({
        body: "Tomas orders the tiles.",
        updatedBy: { sessionId: session.id },
      });
      // It may revise its own notes, but never replace a person's, even when
      // it passes their current revision.
      expect(
        await call("meeting_notes_save", {
          meetingId: meeting,
          notes: "Tomas orders the tiles by Friday.",
          expectedRevision: 1,
        }),
      ).toMatchObject({ saved: true, revision: 2 });
      await saveRecordingNote(client.db, {
        ...scope.actor,
        recordingId: meeting,
        kind: "notes",
        body: "Written by Ingrid.",
        expectedRevision: 2,
      });
      expect(
        await call("meeting_notes_save", {
          meetingId: meeting,
          notes: "Overwritten.",
          expectedRevision: 3,
        }),
      ).toMatchObject({ isError: true, error: { code: "notes_changed" } });
      expect(
        (await listRecordingNotes(client.db, { ...scope.actor, recordingId: meeting })).find(
          (note) => note.kind === "notes",
        ),
      ).toMatchObject({ body: "Written by Ingrid.", revision: 3 });
    }
    for (const untouched of [otherPrivate, otherShared]) {
      expect(
        await listRecordingNotes(client.db, { ...scope.actor, recordingId: untouched }),
      ).toEqual([]);
    }
  });

  test("meeting_update takes a name or a person for each speaker, and workspace or only_me", async () => {
    const schemas = new Map<string, Record<string, unknown>>();
    registerMeetingTools({
      server: {
        registerTool: (name: string, config: { inputSchema: Record<string, unknown> }) =>
          void schemas.set(name, config.inputSchema),
      } as never,
      deps: {} as ApiRouteDeps,
      grant: {} as AccessGrant,
      sessionId: crypto.randomUUID(),
      authorize: async () => undefined,
      json: (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] }),
    });
    const { z } = await import("zod/v4");
    const input = z.object(schemas.get("meeting_update") as never);
    const meetingId = crypto.randomUUID();
    const personId = crypto.randomUUID();
    expect(
      input.parse({
        meetingId,
        speakers: [
          { label: "speaker_0", name: "Kari" },
          { label: "speaker_1", personId },
        ],
      }),
    ).toEqual({
      meetingId,
      speakers: [
        { label: "speaker_0", name: "Kari" },
        { label: "speaker_1", personId },
      ],
    });
    expect(input.safeParse({ meetingId, visibility: "only_me" }).success).toBe(true);
    expect(input.safeParse({ meetingId, visibility: "private" }).success).toBe(false);
    expect(input.safeParse({ meetingId, speakers: [{ label: "speaker_0" }] }).success).toBe(false);
    expect(input.safeParse({ meetingId, speakers: [] }).success).toBe(false);
    expect(meetingLink(meetingId)).toBe(`meeting:${meetingId}`);
  });

  test("meeting_update renames, shares and names speakers as the meeting page does", async () => {
    if (!client) return;
    const scope = await fixture();
    const colleague = `user:colleague-${crypto.randomUUID()}`;
    const team = await scope.workspace("Team", {
      accountId: scope.accountId,
      members: [colleague],
    });
    const inTeam = { workspaceId: team.workspaceId, subjectId: scope.owner };
    const call = toolsFor({ ...scope.grantFor(scope.owner), workspaceId: team.workspaceId });
    const theirs = toolsFor({ ...scope.grantFor(colleague), workspaceId: team.workspaceId });
    const meetingId = await scope.meeting({
      visibility: "private",
      segments: [
        { at: 0, label: "speaker_0", text: "Tomas orders the tiles." },
        { at: 10_000, label: "speaker_1", text: "Kari checks the budget." },
        { at: 20_000, label: "speaker_2", text: "Ingrid books the crane." },
      ],
      in: team,
    });
    // Tomas is in the people directory and his voice suggested him for speaker_0.
    const tomas = crypto.randomUUID();
    await createRecordingPerson(client.db, {
      ...inTeam,
      accountId: team.accountId,
      personId: tomas,
      displayName: "Tomas Eriksen",
    });
    const ingrid = crypto.randomUUID();
    await createRecordingPerson(client.db, {
      ...inTeam,
      accountId: team.accountId,
      personId: ingrid,
      displayName: "Ingrid Solberg",
    });
    await shared!.admin`
      insert into recording_speaker_assignments
        (account_id, workspace_id, recording_id, version_id, speaker_label, person_id, source, confidence)
      select account_id, workspace_id, recording_id, id, 'speaker_0', ${tomas}, 'suggested', 0.91
      from recording_transcript_versions where recording_id = ${meetingId} and is_current`;
    expect((await call("meeting_read", { meetingId })).meeting.speakers[0]).toEqual({
      label: "speaker_0",
      name: "Tomas Eriksen",
      personId: tomas,
      suggested: true,
    });

    // Nobody else sees it yet.
    expect(await theirs("meeting_read", { meetingId })).toMatchObject({ found: false });
    expect(await theirs("meeting_update", { meetingId, title: "Mine now" })).toMatchObject({
      found: false,
    });

    expect(
      await call("meeting_update", {
        meetingId,
        title: "  Roof   planning ",
        visibility: "workspace",
        speakers: [
          { label: "speaker_0", name: "tomas eriksen" },
          { label: "speaker_1", name: "Kari Nordmann" },
          { label: "speaker_2", personId: ingrid },
        ],
      }),
    ).toEqual({
      updated: true,
      title: "Roof planning",
      visibility: "workspace",
      speakers: [
        { label: "speaker_0", name: "Tomas Eriksen", personId: tomas },
        { label: "speaker_1", name: "Kari Nordmann" },
        { label: "speaker_2", name: "Ingrid Solberg", personId: ingrid },
      ],
      link: `meeting:${meetingId}`,
      isError: false,
    });
    // A person's name: the conversation never names it over it.
    expect(await getRecording(client.db, { ...inTeam, recordingId: meetingId })).toMatchObject({
      title: "Roof planning",
      titleSource: "person",
      visibility: "workspace",
    });
    expect(
      await call("meeting_notes_save", {
        meetingId,
        notes: "- Tiles.",
        expectedRevision: 0,
        title: "Tile order",
      }),
    ).toMatchObject({ saved: true, titleUsed: false });
    // Shared: the colleague reads it with its speakers named, Tomas's suggestion confirmed.
    const read = await theirs("meeting_read", { meetingId });
    expect(read.meeting).toMatchObject({
      title: "Roof planning",
      visibility: "workspace",
      speakers: [
        { label: "speaker_0", name: "Tomas Eriksen", personId: tomas },
        { label: "speaker_1", name: "Kari Nordmann" },
        { label: "speaker_2", name: "Ingrid Solberg", personId: ingrid },
      ],
    });
    expect(read.meeting.speakers[0].suggested).toBeUndefined();
    expect(read.lines).toContain("Kari Nordmann: Kari checks the budget.");

    // Anyone who can see it may rename it and name its speakers; only its
    // owner shares it or makes it Only me.
    expect(await theirs("meeting_update", { meetingId, title: "Crane day" })).toMatchObject({
      updated: true,
      title: "Crane day",
      link: `meeting:${meetingId}`,
    });
    // Only its recorder passes visibility, even the one it already has.
    expect(await theirs("meeting_update", { meetingId, visibility: "workspace" })).toMatchObject({
      isError: true,
      error: { code: "not_owner" },
    });
    // Already so: nothing changed, and it says so.
    expect(
      await call("meeting_update", {
        meetingId,
        title: "Crane day",
        visibility: "workspace",
        speakers: [{ label: "speaker_1", name: "Kari Nordmann" }],
      }),
    ).toEqual({
      updated: false,
      title: "Crane day",
      visibility: "workspace",
      speakers: [{ label: "speaker_1", name: "Kari Nordmann" }],
      link: `meeting:${meetingId}`,
      isError: false,
    });
    // A name that is exactly one person in the directory links that person;
    // namesakes keep the plain name.
    for (const id of [crypto.randomUUID(), crypto.randomUUID()]) {
      await createRecordingPerson(client.db, {
        ...inTeam,
        accountId: team.accountId,
        personId: id,
        displayName: "Ola Hansen",
      });
    }
    expect(
      await theirs("meeting_update", {
        meetingId,
        speakers: [
          { label: "speaker_1", name: " ingrid  SOLBERG " },
          { label: "speaker_2", name: "Ola Hansen" },
        ],
      }),
    ).toEqual({
      updated: true,
      speakers: [
        { label: "speaker_1", name: "Ingrid Solberg", personId: ingrid },
        { label: "speaker_2", name: "Ola Hansen" },
      ],
      link: `meeting:${meetingId}`,
      isError: false,
    });
    await theirs("meeting_update", {
      meetingId,
      speakers: [
        { label: "speaker_1", name: "Kari Nordmann" },
        { label: "speaker_2", personId: ingrid },
      ],
    });
    // The exact name, found among many that only contain it.
    await shared!.admin`
      insert into recording_people (id, account_id, workspace_id, display_name, created_by_subject_id)
      select gen_random_uuid(), ${team.accountId}, ${team.workspaceId}, 'Per Lie ' || g, ${scope.owner}
      from generate_series(1, 520) g`;
    const per = crypto.randomUUID();
    await createRecordingPerson(client.db, {
      ...inTeam,
      accountId: team.accountId,
      personId: per,
      displayName: "Per  Lie",
    });
    expect(
      await call("meeting_update", {
        meetingId,
        speakers: [{ label: "speaker_0", name: "per lie" }],
      }),
    ).toMatchObject({ updated: true, speakers: [{ label: "speaker_0", personId: per }] });
    // Named as it already is: nothing is written, so who named it and when stay.
    const assignment = () => shared!.admin`
      select a.assigned_by_subject_id, a.assigned_at::text as at
      from recording_speaker_assignments a
      join recording_transcript_versions v on v.id = a.version_id and v.is_current
      where a.recording_id = ${meetingId} and a.speaker_label in ('speaker_0', 'speaker_1')
      order by a.speaker_label`;
    const assigned = await assignment();
    const stored = await getRecording(client.db, { ...inTeam, recordingId: meetingId });
    expect(
      await theirs("meeting_update", {
        meetingId,
        title: "Crane day",
        speakers: [
          { label: "speaker_0", personId: per },
          { label: "speaker_1", name: "Kari Nordmann" },
        ],
      }),
    ).toEqual({
      updated: false,
      title: "Crane day",
      speakers: [
        { label: "speaker_0", name: "Per  Lie", personId: per },
        { label: "speaker_1", name: "Kari Nordmann" },
      ],
      link: `meeting:${meetingId}`,
      isError: false,
    });
    expect(await assignment()).toEqual(assigned);
    expect((await getRecording(client.db, { ...inTeam, recordingId: meetingId })).updatedAt).toBe(
      stored.updatedAt,
    );
    await theirs("meeting_update", {
      meetingId,
      speakers: [{ label: "speaker_0", personId: tomas }],
    });
    expect(await theirs("meeting_update", { meetingId, visibility: "only_me" })).toMatchObject({
      isError: true,
      error: { code: "not_owner" },
    });
    expect(await call("meeting_update", { meetingId, visibility: "only_me" })).toEqual({
      updated: true,
      visibility: "only_me",
      link: `meeting:${meetingId}`,
      isError: false,
    });
    expect(await theirs("meeting_read", { meetingId })).toMatchObject({ found: false });

    // Labels come from meeting_read; a person must be in the meeting's directory.
    expect(
      await call("meeting_update", { meetingId, speakers: [{ label: "speaker_9", name: "X" }] }),
    ).toMatchObject({ isError: true, error: { code: "unknown_speaker" } });
    expect(
      await call("meeting_update", {
        meetingId,
        speakers: [{ label: "speaker_1", personId: crypto.randomUUID() }],
      }),
    ).toMatchObject({ isError: true, error: { code: "person_not_found" } });
    // All or nothing: a refused speaker leaves the name and sharing as they were.
    expect(
      await call("meeting_update", {
        meetingId,
        title: "Half saved",
        visibility: "workspace",
        speakers: [
          { label: "speaker_0", name: "Someone else" },
          { label: "speaker_1", personId: crypto.randomUUID() },
        ],
      }),
    ).toMatchObject({ isError: true, error: { code: "person_not_found" } });
    expect(await getRecording(client.db, { ...inTeam, recordingId: meetingId })).toMatchObject({
      title: "Crane day",
      visibility: "private",
    });
    expect((await call("meeting_read", { meetingId })).meeting.speakers[0]).toMatchObject({
      name: "Tomas Eriksen",
      personId: tomas,
    });
    expect(await call("meeting_update", { meetingId })).toMatchObject({
      isError: true,
      error: { code: "nothing_to_change" },
    });
    expect(await call("meeting_update", { meetingId, title: "   " })).toMatchObject({
      isError: true,
      error: { code: "invalid_title" },
    });
    // Before its transcript is finished, its speakers can't be named yet.
    const recordingNow = await scope.meeting({
      title: "Recording now",
      visibility: "private",
      in: team,
    });
    expect(
      await call("meeting_update", {
        meetingId: recordingNow,
        speakers: [{ label: "speaker_0", name: "Kari" }],
      }),
    ).toMatchObject({ isError: true, error: { code: "transcript_not_ready" } });
    // Someone else's Only me meeting is not visible, and stays unchanged.
    expect(await theirs("meeting_update", { meetingId, title: "Hidden" })).toMatchObject({
      found: false,
    });
    expect(await getRecording(client.db, { ...inTeam, recordingId: meetingId })).toMatchObject({
      title: "Crane day",
    });
  });

  test("meeting_update shares a Personal workspace meeting with the team workspace the chat is in, and refuses what the page can't do", async () => {
    if (!client) return;
    const scope = await fixture();
    const colleague = `user:colleague-${crypto.randomUUID()}`;
    const team = await scope.workspace("Team", {
      accountId: scope.accountId,
      members: [colleague],
    });
    const call = toolsFor({ ...scope.grantFor(scope.owner), workspaceId: team.workspaceId });
    const theirs = toolsFor({ ...scope.grantFor(colleague), workspaceId: team.workspaceId });
    const inPersonal = toolsFor(scope.grantFor(scope.owner));
    // The fixture's workspace is the owner's Personal workspace in their organization.
    await shared!.admin`
      insert into organization_memberships (account_id, subject_id, role, status, personal_workspace_id)
      values (${scope.accountId}, ${scope.owner}, 'owner', 'active', ${scope.workspaceId})
      on conflict (account_id, subject_id) do update
        set status = 'active', personal_workspace_id = excluded.personal_workspace_id`;
    const customer = await scope.meeting({
      title: "Customer call",
      visibility: "private",
      segments: [{ at: 0, label: "speaker_0", text: "Acme renews in March." }],
    });

    // In the Personal workspace nobody else would see it.
    expect(
      await inPersonal("meeting_update", { meetingId: customer, visibility: "workspace" }),
    ).toMatchObject({ isError: true, error: { code: "not_shareable" } });

    // Working in Team too, the owner shares it from a chat there, with Team.
    await updateRecording(client.db, {
      ...scope.actor,
      recordingId: customer,
      reachWorkspaceIds: [team.workspaceId],
    });
    expect(await call("meeting_update", { meetingId: customer, visibility: "workspace" })).toEqual({
      updated: true,
      visibility: "workspace",
      link: `meeting:${customer}`,
      isError: false,
    });
    expect(await getRecording(client.db, { ...scope.actor, recordingId: customer })).toMatchObject({
      visibility: "workspace",
      sharedWorkspaceId: team.workspaceId,
    });
    expect((await theirs("meeting_read", { meetingId: customer })).lines).toContain(
      "Acme renews in March.",
    );
    // Shared to read: only its owner changes it.
    expect(await theirs("meeting_update", { meetingId: customer, title: "Ours" })).toMatchObject({
      isError: true,
      error: { code: "read_only" },
    });

    // Only me again from Team, it keeps working in Team, where the owner looks from.
    await updateRecording(client.db, {
      ...scope.actor,
      recordingId: customer,
      reachWorkspaceIds: [],
    });
    expect(await call("meeting_update", { meetingId: customer, visibility: "only_me" })).toEqual({
      updated: true,
      visibility: "only_me",
      link: `meeting:${customer}`,
      isError: false,
    });
    expect(await getRecording(client.db, { ...scope.actor, recordingId: customer })).toMatchObject({
      visibility: "private",
      reachWorkspaceIds: [team.workspaceId],
    });
    expect(await theirs("meeting_read", { meetingId: customer })).toMatchObject({ found: false });
    expect((await call("meeting_read", { meetingId: customer })).meeting).toMatchObject({
      title: "Customer call",
      recordedIn: expect.any(String),
      link: `meeting:${customer}`,
    });

    // A meeting a team workspace stores is shared only there, never from another one.
    const sales = await scope.workspace("Sales", { accountId: scope.accountId });
    const pipeline = await scope.meeting({ title: "Pipeline", visibility: "private", in: team });
    await updateRecording(client.db, {
      workspaceId: team.workspaceId,
      subjectId: scope.owner,
      recordingId: pipeline,
      reachWorkspaceIds: [sales.workspaceId],
    });
    const inSales = toolsFor({ ...scope.grantFor(scope.owner), workspaceId: sales.workspaceId });
    expect(
      await inSales("meeting_update", { meetingId: pipeline, visibility: "workspace" }),
    ).toMatchObject({
      isError: true,
      error: {
        code: "not_shareable",
        message: "This meeting belongs to Team, so it can be shared only there.",
      },
    });
    // Renaming it from there is fine.
    expect(await inSales("meeting_update", { meetingId: pipeline, title: "Q3 pipeline" })).toEqual({
      updated: true,
      title: "Q3 pipeline",
      link: `meeting:${pipeline}`,
      isError: false,
    });
  });
  test("meeting_update corrects misheard words in one line, exactly once, and only those", async () => {
    if (!client) return;
    const scope = await fixture();
    const tools = toolsFor(scope.grantFor(scope.owner));
    const meetingId = await scope.meeting({
      title: "Site walk",
      visibility: "workspace",
      segments: [
        { at: 0, label: "speaker_0", text: "We met Ingred at the site." },
        { at: 5_000, label: "speaker_0", text: "Ingred said the crane comes Monday." },
        { at: 12_000, label: "speaker_1", text: "Thanks." },
        { at: 20_200, label: "speaker_0", text: "Kari will confirm." },
        { at: 20_700, label: "speaker_1", text: "Kari agrees." },
      ],
    });
    const read = await tools("meeting_read", { meetingId });
    expect(read.transcript.version).toBe(1);
    const [first, second] = ["speaker_0", "speaker_1"].map(
      (label) =>
        read.meeting.speakers.find((speaker: { label: string }) => speaker.label === label).name,
    );
    const edits = async () =>
      await shared!.admin`
        select segment_index, speaker_label, text from recording_segment_edits
        where recording_id = ${meetingId} order by segment_index`;
    const correct = async (
      corrections: Array<{ at: string; words: string; correction: string }>,
      transcriptVersion: number | null = 1,
    ) =>
      await tools("meeting_update", {
        meetingId,
        corrections,
        ...(transcriptVersion === null ? {} : { transcriptVersion }),
      });

    // The version read is required, and a different one refuses.
    expect(
      await correct([{ at: "0:00", words: "met Ingred", correction: "met Ingrid" }], null),
    ).toMatchObject({ isError: true, error: { code: "version_required" } });
    expect(
      await correct([{ at: "0:00", words: "met Ingred", correction: "met Ingrid" }], 2),
    ).toMatchObject({
      isError: true,
      error: {
        code: "version_changed",
        message:
          "The transcript is now version 1, not 2. Read the lines again with meeting_read and correct them there. Nothing was saved.",
      },
    });

    // Words in the line twice name no place; the line comes back as it reads.
    const line = `[0:00] ${first}: We met Ingred at the site. Ingred said the crane comes Monday.`;
    expect(await correct([{ at: "0:00", words: "Ingred", correction: "Ingrid" }])).toEqual({
      error: {
        code: "words_ambiguous",
        message:
          '"Ingred" is in the line at 0:00 more than once. Include enough of the words around it that it occurs once. Nothing was saved.',
      },
      lines: [line],
      isError: true,
    });
    // A stamp no line starts at points to the lines near it.
    expect(await correct([{ at: "0:03", words: "Ingred", correction: "Ingrid" }])).toMatchObject({
      isError: true,
      error: { code: "line_not_found" },
      lines: [
        line,
        `[0:12] ${second}: Thanks.`,
        `[0:20] ${first}: Kari will confirm.`,
        `[0:20] ${second}: Kari agrees.`,
      ],
    });
    // Words across the two stored parts of a line are corrected part by part.
    expect(
      await correct([{ at: "0:00", words: "site. Ingred", correction: "site. Ingrid" }]),
    ).toMatchObject({
      isError: true,
      error: { code: "words_span_segments" },
      parts: ["We met Ingred at the site.", "Ingred said the crane comes Monday."],
    });
    // All or nothing: the second can't be placed, so the first isn't saved.
    expect(
      await correct([
        { at: "0:00", words: "met Ingred", correction: "met Ingrid" },
        { at: "0:12", words: "Thank you", correction: "Thanks" },
      ]),
    ).toMatchObject({
      isError: true,
      error: {
        code: "words_not_found",
        message: expect.stringContaining("Correction 2 of 2: "),
      },
      lines: [`[0:12] ${second}: Thanks.`],
    });
    expect(await edits()).toEqual([]);

    // Placed once, only those words change, in that one segment.
    expect(await correct([{ at: "0:00", words: "met Ingred", correction: "met Ingrid" }])).toEqual({
      updated: true,
      transcriptVersion: 1,
      corrected: [
        `[0:00] ${first}: We met Ingrid at the site. Ingred said the crane comes Monday.`,
      ],
      link: `meeting:${meetingId}`,
      isError: false,
    });
    expect(await edits()).toEqual([
      { segment_index: 0, speaker_label: null, text: "We met Ingrid at the site." },
    ]);
    // Two lines starting in one second: the words pick the line.
    expect(await correct([{ at: "0:20", words: "Kari", correction: "Carrie" }])).toMatchObject({
      isError: true,
      error: { code: "words_ambiguous" },
      lines: [`[0:20] ${first}: Kari will confirm.`, `[0:20] ${second}: Kari agrees.`],
    });
    expect(
      (await correct([{ at: "0:20", words: "Kari agrees", correction: "Carrie agrees" }]))
        .corrected,
    ).toEqual([`[0:20] ${second}: Carrie agrees.`]);

    // A colleague's correction since wins: the stale words are not found, and
    // a correction of other words in that segment keeps theirs.
    await updateRecordingSegments(client.db, {
      ...scope.actor,
      recordingId: meetingId,
      edits: [{ segmentIndex: 1, text: "Ingrid said the crane comes Monday." }],
    });
    expect(
      await correct([{ at: "0:00", words: "Ingred said", correction: "Ingrid said" }]),
    ).toMatchObject({
      isError: true,
      error: { code: "words_not_found" },
      lines: [`[0:00] ${first}: We met Ingrid at the site. Ingrid said the crane comes Monday.`],
    });
    expect(
      (await correct([{ at: "0:05", words: "comes Monday", correction: "comes on Tuesday" }]))
        .corrected,
    ).toEqual([`[0:05] ${first}: Ingrid said the crane comes on Tuesday.`]);

    // Read and search see the corrections; the speakers and notes are as they were.
    const after = await tools("meeting_read", { meetingId });
    expect(after.lines).toContain(
      `[0:00] ${first}: We met Ingrid at the site. Ingrid said the crane comes on Tuesday.`,
    );
    expect(after.meeting.speakers.map((speaker: { name: string }) => speaker.name)).toEqual([
      first,
      second,
    ]);
    expect(await listRecordingNotes(client.db, { ...scope.actor, recordingId: meetingId })).toEqual(
      [],
    );
    expect(
      (await tools("meetings_search", { query: "Tuesday" })).meetings.map(
        (meeting: { id: string }) => meeting.id,
      ),
    ).toEqual([meetingId]);

    // Correcting words back restores what was transcribed: no correction is left.
    await correct([{ at: "0:00", words: "met Ingrid", correction: "met Ingred" }]);
    await correct([{ at: "0:20", words: "Carrie", correction: "Kari" }]);
    expect((await edits()).map((edit) => edit.segment_index)).toEqual([1]);
    // Words corrected to themselves change nothing.
    expect(await correct([{ at: "0:12", words: "Thanks", correction: "Thanks" }])).toMatchObject({
      updated: false,
      corrected: [`[0:12] ${second}: Thanks.`],
    });
    // Words taken out leave one space, and a part is never left empty.
    expect((await correct([{ at: "0:05", words: "the crane", correction: "" }])).corrected).toEqual(
      [`[0:05] ${first}: Ingrid said comes on Tuesday.`],
    );
    expect(await correct([{ at: "0:12", words: "Thanks.", correction: " " }])).toMatchObject({
      isError: true,
      error: { code: "segment_emptied" },
    });

    // No finished transcript yet: nothing to correct.
    const unheard = await scope.meeting({ visibility: "workspace" });
    expect(
      await tools("meeting_update", {
        meetingId: unheard,
        corrections: [{ at: "0:00", words: "a", correction: "b" }],
        transcriptVersion: 1,
      }),
    ).toMatchObject({ isError: true, error: { code: "transcript_not_ready" } });
  });
});
