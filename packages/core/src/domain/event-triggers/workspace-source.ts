import {
  createEventSource,
  listWorkspaceActivityEventsForSource,
  listWorkspaceRecordingEventsForSource,
  recordEventSourceFeedDelivery,
  type Database,
  type EventSourceRecord,
  type WorkspaceFeedReadPosition,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { sha256Hex } from "./delivery-intake";
import type {
  EventSourceFeedAdapter,
  EventSourceFeedReadContext,
  EventSourceFeedReadOutcome,
} from "./event-source-feeds";
import { eventMatchesTrigger } from "./matching";
import { McpEventSourceUnavailableError } from "./mcp-event-source-client";
import { boundEvent } from "./normalize";
import {
  workspaceActivityEvent,
  workspaceDeliveryBody,
  workspaceRecordingEvent,
  type WorkspaceActivityFact,
  type WorkspaceRecordingFact,
} from "./workspace-events";

/**
 * "This workspace": what happens in Opengeni itself, as one person may see
 * it. Its feed reads the workspace's recording events and activity facts
 * (chats finishing, failing, waiting; usage thresholds; App data changes) from the database as
 * the source's owner while an automation listens: when a fact is written (a
 * database hint wakes the feed), and on a timer, every 5 minutes while this
 * process hears the hints and every 15 seconds while it doesn't. Facts
 * are stamped when written, not when committed, so the feed's position is
 * the oldest transaction still running at its last read (see
 * WorkspaceFeedReadPosition): the next read takes what that transaction and
 * later ones wrote and skips what the source already stored, however long a
 * writer stayed open. It never reads before the moment the feed started: the
 * first read only learns where "now" is.
 */

export const WORKSPACE_EVENT_SOURCE_NAME = "This workspace";

const POLL_MS = 15_000;
/** The timer while fact hints wake the feed; it only catches a missed hint. */
const SAFETY_POLL_MS = 5 * 60_000;
/**
 * How far before its last read a cursor of the earlier, timestamp-based
 * release looked back. Only such a cursor's first read uses it, for facts
 * written before they recorded their transaction.
 */
const LEGACY_LOOK_BACK_MS = 10 * 60_000;
/** Facts read per step from each table; a larger backlog continues in the next step at once. */
const FACTS_PER_READ = 100;

/**
 * The feed's position: when it started listening, the oldest transaction
 * whose facts it may not have read yet, and, for a cursor stored by the
 * earlier release, from when facts without a transaction are still read.
 *
 * `read` is the earlier release's own position, kept in every cursor so a
 * replica of that release reading the feed during a rolling deploy resumes
 * where it would have, instead of taking the cursor for a new feed and
 * starting again from now. It moves the way that release moved it: to the
 * read's time after a read that took everything, and not at all while a
 * backlog is read in pages.
 */
type WorkspaceFeedCursor = { from: Date; read: Date; xmin: string; legacySince: Date | null };

function validDate(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function parseWorkspaceFeedCursor(cursor: string | null): WorkspaceFeedCursor | null {
  if (cursor === null) return null;
  try {
    const value = JSON.parse(cursor) as {
      from?: unknown;
      read?: unknown;
      xmin?: unknown;
      legacySince?: unknown;
    };
    const from = validDate(value.from);
    if (!from) return null;
    const read = validDate(value.read);
    if (typeof value.xmin === "string" && /^\d{1,19}$/u.test(value.xmin)) {
      return {
        from,
        read: read ?? from,
        xmin: value.xmin,
        legacySince: validDate(value.legacySince),
      };
    }
    // The earlier release's {from, read}: every fact with a transaction was
    // written since this release's migration, so read them all once; facts
    // without one are read as that release would have.
    if (!read) return null;
    return {
      from,
      read,
      xmin: "0",
      legacySince: new Date(Math.max(from.getTime(), read.getTime() - LEGACY_LOOK_BACK_MS)),
    };
  } catch {
    return null;
  }
}

function cursorText(cursor: WorkspaceFeedCursor): string {
  return JSON.stringify({
    from: cursor.from.toISOString(),
    read: cursor.read.toISOString(),
    xmin: cursor.xmin,
    ...(cursor.legacySince ? { legacySince: cursor.legacySince.toISOString() } : {}),
  });
}

function minXact(values: string[]): string {
  return values.reduce((least, value) => (BigInt(value) < BigInt(least) ? value : least));
}

/**
 * The caller's "This workspace" source: one per person, so a second create
 * returns the first. A workspace-level caller has no view of its own.
 */
export async function createWorkspaceEventSource(input: {
  db: Database;
  accountId: string;
  workspaceId: string;
  createdBySubjectId: string;
  ownerSubjectId: string | null;
  name?: string | undefined;
}): Promise<EventSourceRecord> {
  if (!input.ownerSubjectId) {
    throw new HTTPException(422, {
      message:
        "A This workspace source shows one person what they may see. Create it as that person.",
    });
  }
  const { source } = await createEventSource(input.db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    createdBySubjectId: input.createdBySubjectId,
    kind: "workspace",
    name: input.name ?? WORKSPACE_EVENT_SOURCE_NAME,
    ownerSubjectId: input.ownerSubjectId,
    visibility: "private",
  });
  return source;
}

function appUrl(publicBaseUrl: string | undefined, workspaceId: string, appId: string | null) {
  if (!publicBaseUrl || !appId) return null;
  return `${publicBaseUrl.replace(/\/+$/u, "")}/workspaces/${workspaceId}/apps/${appId}`;
}

function chatUrl(publicBaseUrl: string | undefined, workspaceId: string, sessionId: string | null) {
  if (!publicBaseUrl || !sessionId) return null;
  return `${publicBaseUrl.replace(/\/+$/u, "")}/workspaces/${workspaceId}/sessions/${sessionId}`;
}

async function readWorkspaceFeed(
  context: EventSourceFeedReadContext,
): Promise<EventSourceFeedReadOutcome> {
  const { deps, source, feed, now } = context;
  const owner = source.ownerSubjectId;
  if (!owner) throw new McpEventSourceUnavailableError("unavailable", "This source has no owner");
  const later = new Date(now.getTime() + (deps.workspaceFactsHeard?.() ? SAFETY_POLL_MS : POLL_MS));
  const position = parseWorkspaceFeedCursor(feed.cursor);
  const readPosition: WorkspaceFeedReadPosition = position
    ? { since: position.from, afterXact: position.xmin, legacySince: position.legacySince }
    : // The first read only learns where "now" is; earlier events don't fire.
      { since: new Date(now.getTime() + 24 * 60 * 60_000), afterXact: null, legacySince: null };
  const window = {
    workspaceId: source.workspaceId,
    sourceId: source.id,
    subjectId: owner,
    position: readPosition,
    limit: FACTS_PER_READ,
  };
  const read = await listWorkspaceRecordingEventsForSource(deps.db, window);
  const activityRead = await listWorkspaceActivityEventsForSource(deps.db, window);
  const recordingsFull = read.events.length === FACTS_PER_READ;
  const activityFull = activityRead.events.length === FACTS_PER_READ;
  const full = recordingsFull || activityFull;
  // Everything this read could not see was written by a transaction at or
  // after its snapshot's oldest. A full page holds the earliest writers'
  // facts, so the rest were written by its last fact's writer or later (a
  // page that ended in facts without a writer keeps the old position); what
  // is read again is skipped as stored.
  const reached = [read.snapshotXmin, activityRead.snapshotXmin];
  for (const [isFull, lastXact] of [
    [recordingsFull, read.lastXact],
    [activityFull, activityRead.lastXact],
  ] as const) {
    if (isFull) reached.push(lastXact ?? position?.xmin ?? "0");
  }
  const readAt = read.readAt < activityRead.readAt ? read.readAt : activityRead.readAt;
  const cursor = cursorText({
    from: position?.from ?? readAt,
    read: full ? (position?.read ?? readAt) : readAt,
    xmin: minXact(reached),
    // Facts without a writer come first in a page, so a page that isn't full read them all.
    legacySince: full ? (position?.legacySince ?? null) : null,
  });
  if (position === null || read.events.length + activityRead.events.length === 0) {
    return { cursor, nextActionAt: later };
  }
  const facts: WorkspaceRecordingFact[] = read.events.map((event) => ({
    id: event.id,
    recordingId: event.recordingId,
    type: event.type,
    data: event.data,
    occurredAt: event.occurredAt.toISOString(),
    title: event.title,
    purpose: event.purpose,
    sharedWithWorkspace: event.sharedWithWorkspace,
    ...(event.limitedCredential ? { limitedCredential: true } : {}),
  }));
  const activity: WorkspaceActivityFact[] = activityRead.events.map((event) => ({
    id: event.id,
    type: event.type,
    occurredAt: event.occurredAt.toISOString(),
    sessionId: event.sessionId,
    turnId: event.turnId,
    subjectId: event.subjectId,
    automationId: event.automationId,
    automationRunId: event.automationRunId,
    chainDepth: event.chainDepth,
    ...(event.limitedCredential ? { limitedCredential: true } : {}),
    data: event.data,
    chatTitle: event.chatTitle,
    automationName: event.automationName,
    subjectLabel: event.subjectLabel,
    url: event.appId
      ? appUrl(deps.settings.publicBaseUrl, source.workspaceId, event.appId)
      : chatUrl(deps.settings.publicBaseUrl, source.workspaceId, event.sessionId),
    appId: event.appId,
    appTitle: event.appTitle,
    sharedWithWorkspace: event.sharedWithWorkspace,
  }));
  const body = workspaceDeliveryBody(facts, activity);
  const ids = [...facts.map((fact) => fact.id), ...activity.map((fact) => fact.id)];
  const recorded = await recordEventSourceFeedDelivery(deps.db, {
    workspaceId: source.workspaceId,
    sourceId: source.id,
    cursor,
    claim: context.claim,
    delivery: {
      status: "accepted",
      reason: null,
      dedupeKey: `workspace:${sha256Hex(new TextEncoder().encode(ids.join(",")))}`,
      body,
      bodyBytes: body.byteLength,
      bodySha256: sha256Hex(body),
      headers: {},
      events: [
        ...facts.map((fact) => boundEvent(workspaceRecordingEvent(fact, owner), now)),
        ...activity.map((fact) => boundEvent(workspaceActivityEvent(fact, owner), now)),
      ],
      match: eventMatchesTrigger,
    },
  });
  if (!recorded) throw new Error("The source was removed while its events were read");
  return { nextActionAt: full ? now : later };
}

export const workspaceFeed: EventSourceFeedAdapter = {
  appName: "Opengeni",
  read: readWorkspaceFeed,
  // Reading Opengeni's own database never needs a person to fix anything.
  blockedReason: () => null,
};
