import type { Permission, Recording, RecordingPurpose } from "@opengeni/contracts";
import { and, asc, desc, eq, gte, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import { joinedWorkspaceIsNotPersonal } from "../personal-workspace-membership";
import { managedPersonalWorkspacePermissions } from "../personal-workspace-permissions";
import { namedSubjectPersonalWorkspaceId } from "../slack-routing-personal-workspace";
import { normalizeWorkspaceMembershipPermissions } from "../workspace-membership-permissions";
import { RecordingNotFoundError } from "./errors";
import { type RecordingActor, loadViews, transcriptSearchQuery } from "./rows";
import { UUID, likePattern } from "./search";

export async function getRecording(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<Recording> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
          ne(schema.recordings.state, "deleting"),
        ),
      );
    if (!row) throw new RecordingNotFoundError();
    const [recording] = await loadViews(tx, input.workspaceId, [row]);
    return recording!;
  });
}

export type ListRecordingsInput = RecordingActor & {
  /** Words to find in titles and current transcripts. */
  query?: string | undefined;
  /**
   * A speaker named in the current transcript: a people-directory id, or part
   * of a name. Names only suggested from a voice don't count.
   */
  person?: string | undefined;
  /** Only recordings started at or after this instant. */
  startedFrom?: Date | undefined;
  /** Only recordings started before this instant. */
  startedTo?: Date | undefined;
  externalRef?: string | undefined;
  /** Meetings unless asked otherwise: browser recordings stay out of meeting lists. */
  purpose?: RecordingPurpose | undefined;
  /**
   * Only the caller's own Only me recordings: what the person's list in
   * another workspace shows of this one. Never anyone else's, nor shared ones.
   */
  ownPrivateOnly?: boolean | undefined;
  /**
   * With `ownPrivateOnly`: only the Only me meetings that work in this other
   * workspace, the one the person is looking from. Such a meeting works in
   * the workspace that stores it, in its owner's Personal workspace, and in
   * the workspaces on its reach list (all of them when the list is null).
   * Null when looking from the owner's Personal workspace, where all of them
   * work.
   */
  reachingWorkspaceId?: string | null | undefined;
  /**
   * Only the meetings of this workspace shared with that other workspace
   * (`workspaceId`) by one of `sharedBy`, the owners still in it: what that
   * workspace lists of this one.
   */
  sharedWith?: { workspaceId: string; sharedBy: readonly string[] } | undefined;
  /** Only recordings started before this instant (the previous page's last `startedAt`). */
  before?: { startedAt: Date; id: string } | undefined;
  limit?: number | undefined;
};

/** Newest first. Private recordings appear only to the person who recorded them. */
export async function listRecordings(
  db: Database,
  input: ListRecordingsInput,
): Promise<{ recordings: Recording[]; nextBefore: { startedAt: string; id: string } | null }> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const conditions = [
      eq(schema.recordings.workspaceId, input.workspaceId),
      ne(schema.recordings.state, "deleting"),
      eq(schema.recordings.purpose, input.purpose ?? "meeting"),
    ];
    // A dictation taken into a chat is used: its text went into a message
    // there, so no composer offers it again.
    if (input.purpose === "dictation") conditions.push(isNull(schema.recordings.sessionId));
    if (input.externalRef) conditions.push(eq(schema.recordings.externalRef, input.externalRef));
    if (input.ownPrivateOnly) {
      conditions.push(
        eq(schema.recordings.ownerSubjectId, input.subjectId),
        eq(schema.recordings.visibility, "user_private"),
      );
      if (input.reachingWorkspaceId) conditions.push(reaches(input.reachingWorkspaceId));
    }
    if (input.sharedWith) {
      conditions.push(
        eq(schema.recordings.visibility, "workspace_shared"),
        inArray(schema.recordings.ownerSubjectId, [...input.sharedWith.sharedBy]),
        sql`EXISTS (
          SELECT 1 FROM recording_shares share
          WHERE share.recording_workspace_id = ${schema.recordings.workspaceId}
            AND share.recording_id = ${schema.recordings.id}
            AND share.workspace_id = ${input.sharedWith.workspaceId}::uuid
            AND share.shared_by_subject_id = ${schema.recordings.ownerSubjectId}
        )`,
      );
    }
    if (input.startedFrom) conditions.push(gte(schema.recordings.startedAt, input.startedFrom));
    if (input.startedTo) conditions.push(lt(schema.recordings.startedAt, input.startedTo));
    if (input.before) {
      conditions.push(
        or(
          lt(schema.recordings.startedAt, input.before.startedAt),
          and(
            eq(schema.recordings.startedAt, input.before.startedAt),
            lt(schema.recordings.id, input.before.id),
          ),
        )!,
      );
    }
    const query = input.query?.trim();
    if (query) {
      const pattern = likePattern(query);
      const words = transcriptSearchQuery(query);
      conditions.push(
        words === null
          ? sql`${schema.recordings.title} ILIKE ${pattern}`
          : or(
              sql`${schema.recordings.title} ILIKE ${pattern}`,
              // A corrected segment is found by its corrected words, not the original ones.
              sql`EXISTS (
                SELECT 1 FROM recording_transcript_segments segment
                JOIN recording_transcript_versions version
                  ON version.id = segment.version_id AND version.is_current
                LEFT JOIN recording_segment_edits edit
                  ON edit.version_id = segment.version_id
                  AND edit.segment_index = segment.segment_index
                WHERE segment.workspace_id = ${schema.recordings.workspaceId}
                  AND segment.recording_id = ${schema.recordings.id}
                  AND (
                    (edit.text IS NULL AND segment.search @@ to_tsquery('simple', ${words}))
                    OR to_tsvector('simple', coalesce(edit.text, '')) @@ to_tsquery('simple', ${words})
                  )
              )`,
            )!,
      );
    }
    const person = input.person?.trim();
    if (person) {
      const personId = UUID.test(person) ? person.toLowerCase() : null;
      conditions.push(sql`EXISTS (
        SELECT 1 FROM recording_speaker_assignments assignment
        JOIN recording_transcript_versions version
          ON version.id = assignment.version_id AND version.is_current
        LEFT JOIN recording_people person
          ON person.workspace_id = assignment.workspace_id AND person.id = assignment.person_id
        WHERE assignment.workspace_id = ${schema.recordings.workspaceId}
          AND assignment.recording_id = ${schema.recordings.id}
          AND assignment.source <> 'suggested'
          AND (
            ${personId}::uuid IS NOT NULL AND assignment.person_id = ${personId}::uuid
            OR coalesce(person.display_name, assignment.display_name) ILIKE ${likePattern(person)}
          )
      )`);
    }
    const rows = await tx
      .select()
      .from(schema.recordings)
      .where(and(...conditions))
      .orderBy(desc(schema.recordings.startedAt), desc(schema.recordings.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      recordings: await loadViews(tx, input.workspaceId, page),
      nextBefore:
        rows.length > limit && last
          ? { startedAt: last.startedAt.toISOString(), id: last.id }
          : null,
    };
  });
}

/**
 * The other workspaces of this organization that may store the person's own
 * Only me meetings: those they are a member of, with their membership's
 * permissions, and their Personal workspace. Within an organization those
 * meetings are the person's, so every workspace of it they belong to shows
 * them, until they leave the storing workspace or the organization. Only a
 * signed-in person's (a `user:` subject), never another organization's
 * workspaces. Callers still check the person's live access to each.
 */
export async function ownRecordingWorkspaces(
  db: Database,
  input: RecordingActor & { accountId: string },
): Promise<OwnRecordingWorkspace[]> {
  if (!input.subjectId.startsWith("user:") || !input.accountId) return [];
  const [memberships, personalId] = await Promise.all([
    db
      .select({
        id: schema.workspaces.id,
        name: schema.workspaces.name,
        permissions: schema.workspaceMemberships.permissions,
      })
      .from(schema.workspaceMemberships)
      .innerJoin(
        schema.workspaces,
        eq(schema.workspaceMemberships.workspaceId, schema.workspaces.id),
      )
      .where(
        and(
          eq(schema.workspaceMemberships.subjectId, input.subjectId),
          eq(schema.workspaceMemberships.accountId, input.accountId),
          eq(schema.workspaces.accountId, input.accountId),
          ne(schema.workspaces.id, input.workspaceId),
          joinedWorkspaceIsNotPersonal(),
        ),
      )
      .orderBy(asc(schema.workspaces.createdAt))
      .limit(100),
    namedSubjectPersonalWorkspaceId(db, {
      accountId: input.accountId,
      subjectId: input.subjectId,
    }),
  ]);
  const found: OwnRecordingWorkspace[] = memberships.map((row) => ({
    id: row.id,
    name: row.name,
    permissions: normalizeWorkspaceMembershipPermissions(row.permissions),
    ...(row.id === personalId ? { personal: true } : {}),
  }));
  if (
    personalId &&
    personalId !== input.workspaceId &&
    !found.some((workspace) => workspace.id === personalId)
  ) {
    const [personal] = await db
      .select({ id: schema.workspaces.id, name: schema.workspaces.name })
      .from(schema.workspaces)
      .where(
        and(eq(schema.workspaces.id, personalId), eq(schema.workspaces.accountId, input.accountId)),
      )
      .limit(1);
    if (personal) {
      found.push({ ...personal, permissions: managedPersonalWorkspacePermissions, personal: true });
    }
  }
  return found;
}

export type OwnRecordingWorkspace = {
  id: string;
  name: string;
  permissions: Permission[];
  /** The person's own Personal workspace, where all their Only me meetings work. */
  personal?: true;
};

/**
 * Which workspace the person's Only me meetings from their other workspaces
 * must reach to show in this one: this workspace, or null when it is their
 * own Personal workspace, where all of them work (docs/design/
 * ownership-and-reach.md: an Only me thing works where its owner turned it
 * on, always in their Personal workspace).
 */
export async function ownMeetingsReaching(
  db: Database,
  input: RecordingActor & { accountId: string },
): Promise<string | null> {
  if (!input.subjectId.startsWith("user:") || !input.accountId) return input.workspaceId;
  const personalId = await namedSubjectPersonalWorkspaceId(db, {
    accountId: input.accountId,
    subjectId: input.subjectId,
  });
  return personalId === input.workspaceId ? null : input.workspaceId;
}

/** An Only me meeting works in this other workspace: listed, or all of them (null). */
function reaches(workspaceId: string) {
  return or(
    isNull(schema.recordings.reachWorkspaceIds),
    sql`${workspaceId}::uuid = ANY(${schema.recordings.reachWorkspaceIds})`,
  )!;
}

/** Whether this workspace has the recording and the person may see it. */
export async function recordingVisible(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select({ id: schema.recordings.id })
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      )
      .limit(1);
    return Boolean(row);
  });
}

/**
 * Which of these workspaces stores the person's own Only me meeting with this
 * id, so it opens in place elsewhere in the organization; null when none does
 * (not theirs, shared, a dictation, being deleted, in another workspace, or
 * not turned on where they look from: `reachingWorkspaceId`, null in their
 * Personal workspace). Each workspace is read as the person, under its
 * row-level security.
 */
export async function ownRecordingHome(
  db: Database,
  input: {
    subjectId: string;
    recordingId: string;
    workspaces: readonly OwnRecordingWorkspace[];
    reachingWorkspaceId: string | null;
  },
): Promise<OwnRecordingWorkspace | null> {
  for (let start = 0; start < input.workspaces.length; start += OWN_ELSEWHERE_CONCURRENCY) {
    const found = await Promise.all(
      input.workspaces.slice(start, start + OWN_ELSEWHERE_CONCURRENCY).map(
        async (workspace) =>
          await withWorkspaceSubjectRls(db, workspace.id, input.subjectId, async (tx) => {
            const [row] = await tx
              .select({ id: schema.recordings.id })
              .from(schema.recordings)
              .where(
                and(
                  eq(schema.recordings.workspaceId, workspace.id),
                  eq(schema.recordings.id, input.recordingId),
                  eq(schema.recordings.ownerSubjectId, input.subjectId),
                  eq(schema.recordings.visibility, "user_private"),
                  eq(schema.recordings.purpose, "meeting"),
                  ne(schema.recordings.state, "deleting"),
                  ...(input.reachingWorkspaceId ? [reaches(input.reachingWorkspaceId)] : []),
                ),
              )
              .limit(1);
            return row ? workspace : null;
          }),
      ),
    );
    const home = found.find((workspace) => workspace !== null);
    if (home) return home;
  }
  return null;
}

/** How many other workspaces are read at once for one request. */
const OWN_ELSEWHERE_CONCURRENCY = 8;

/** At most this many owners' Personal workspaces are read for one workspace's shared meetings. */
const SHARED_SOURCES_MAX = 200;

/** The share is still good: whoever shared it is still a member of the workspace it is shared with. */
function sharerStillMember() {
  return sql`EXISTS (
    SELECT 1 FROM workspace_memberships membership
    WHERE membership.workspace_id = ${schema.recordingShares.workspaceId}
      AND membership.account_id = ${schema.recordingShares.accountId}
      AND membership.subject_id = ${schema.recordingShares.sharedBySubjectId}
  )`;
}

/**
 * Where the meetings shared with this workspace from other workspaces are
 * stored, and by whom: each owner's Personal workspace, with the owners still
 * members of this one. Read in this workspace, as the person.
 */
export async function meetingsSharedWith(
  db: Database,
  input: RecordingActor,
): Promise<Array<{ workspaceId: string; sharedBy: string[] }>> {
  const rows = await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) =>
    tx
      .selectDistinct({
        workspaceId: schema.recordingShares.recordingWorkspaceId,
        sharedBy: schema.recordingShares.sharedBySubjectId,
      })
      .from(schema.recordingShares)
      .where(and(eq(schema.recordingShares.workspaceId, input.workspaceId), sharerStillMember()))
      .orderBy(
        asc(schema.recordingShares.recordingWorkspaceId),
        asc(schema.recordingShares.sharedBySubjectId),
      )
      .limit(SHARED_SOURCES_MAX),
  );
  const sources = new Map<string, string[]>();
  for (const row of rows) {
    const group = sources.get(row.workspaceId);
    if (group) group.push(row.sharedBy);
    else sources.set(row.workspaceId, [row.sharedBy]);
  }
  return [...sources].map(([workspaceId, sharedBy]) => ({ workspaceId, sharedBy }));
}

/**
 * The workspace storing a meeting shared with this one, and its owner; null
 * when it isn't shared here, or its owner has left this workspace. Whether
 * it is still shared and still there is then read where it is stored.
 */
export async function sharedRecordingHome(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<{ workspaceId: string; ownerSubjectId: string } | null> {
  const [row] = await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) =>
    tx
      .select({
        workspaceId: schema.recordingShares.recordingWorkspaceId,
        ownerSubjectId: schema.recordingShares.sharedBySubjectId,
      })
      .from(schema.recordingShares)
      .where(
        and(
          eq(schema.recordingShares.recordingId, input.recordingId),
          eq(schema.recordingShares.workspaceId, input.workspaceId),
          sharerStillMember(),
        ),
      )
      .limit(1),
  );
  return row ?? null;
}

/**
 * The meetings this workspace lists for the person: its own, plus the
 * person's own Only me meetings stored in `elsewhere`, the other workspaces of
 * the same organization the caller checked they may read now, that work in
 * this one (`reachingWorkspaceId`, from `ownMeetingsReaching`), newest first
 * across them, and the meetings shared with this one from their owners'
 * Personal workspaces. `sourceWorkspaces` names the other workspaces the
 * page's own Only me meetings come from.
 */
export async function listRecordingsWithOwnElsewhere(
  db: Database,
  input: Omit<ListRecordingsInput, "reachingWorkspaceId"> & {
    elsewhere: readonly { id: string; name: string }[];
    reachingWorkspaceId: string | null;
  },
): Promise<{
  recordings: Recording[];
  nextBefore: { startedAt: string; id: string } | null;
  sourceWorkspaces: Map<string, string>;
}> {
  const { elsewhere: candidates, reachingWorkspaceId, ...request } = input;
  const limit = Math.min(Math.max(request.limit ?? 50, 1), 200);
  const meetings = (request.purpose ?? "meeting") === "meeting" && !request.ownPrivateOnly;
  // A product's reference names something of this workspace's.
  const elsewhere =
    meetings && !request.externalRef && request.subjectId.startsWith("user:") ? candidates : [];
  // Shared with this workspace: everyone who sees its shared meetings sees them.
  const shared =
    meetings && !request.externalRef
      ? await meetingsSharedWith(db, {
          workspaceId: request.workspaceId,
          subjectId: request.subjectId,
        })
      : [];
  const here = await listRecordings(db, { ...request, limit });
  if (elsewhere.length === 0 && shared.length === 0) {
    return { ...here, sourceWorkspaces: new Map() };
  }
  const pages: Awaited<ReturnType<typeof listRecordings>>[] = [];
  for (let start = 0; start < elsewhere.length; start += OWN_ELSEWHERE_CONCURRENCY) {
    pages.push(
      ...(await Promise.all(
        elsewhere.slice(start, start + OWN_ELSEWHERE_CONCURRENCY).map(
          async (workspace) =>
            await listRecordings(db, {
              ...request,
              workspaceId: workspace.id,
              ownPrivateOnly: true,
              reachingWorkspaceId,
              limit,
            }),
        ),
      )),
    );
  }
  for (let start = 0; start < shared.length; start += OWN_ELSEWHERE_CONCURRENCY) {
    pages.push(
      ...(await Promise.all(
        shared.slice(start, start + OWN_ELSEWHERE_CONCURRENCY).map(
          async (source) =>
            await listRecordings(db, {
              ...request,
              workspaceId: source.workspaceId,
              sharedWith: { workspaceId: request.workspaceId, sharedBy: source.sharedBy },
              limit,
            }),
        ),
      )),
    );
  }
  const seen = new Set<string>();
  const merged = [here, ...pages]
    .flatMap((page) => page.recordings)
    .filter((recording) => !seen.has(recording.id) && Boolean(seen.add(recording.id)))
    .sort((a, b) =>
      // The database's order: start time, then id, both newest first.
      a.startedAt === b.startedAt
        ? a.id < b.id
          ? 1
          : a.id > b.id
            ? -1
            : 0
        : Date.parse(b.startedAt) - Date.parse(a.startedAt),
    );
  const recordings = merged.slice(0, limit);
  const more =
    merged.length > limit ||
    here.nextBefore !== null ||
    pages.some((page) => page.nextBefore !== null);
  const last = recordings.at(-1);
  const names = new Map(elsewhere.map((workspace) => [workspace.id, workspace.name]));
  const sourceWorkspaces = new Map<string, string>();
  for (const recording of recordings) {
    const name = names.get(recording.workspaceId);
    if (name !== undefined) sourceWorkspaces.set(recording.workspaceId, name);
  }
  return {
    recordings,
    nextBefore: more && last ? { startedAt: last.startedAt, id: last.id } : null,
    sourceWorkspaces,
  };
}
