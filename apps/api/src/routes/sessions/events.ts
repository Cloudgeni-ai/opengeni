import * as sessionPreviewSchema from "@opengeni/db/schema";
import {
  SESSION_EVENT_BOOKKEEPING_STEP_TYPES,
  SESSION_EVENT_CONVERSATION_FILTER_HEADER,
  SESSION_EVENT_CONVERSATION_FILTER_VERSION,
  SESSION_EVENT_RAW_DELTA_TYPES,
  SessionEventLatestClass,
  SessionEventPayloadMode,
  SessionEventReadDirection,
  SessionEventReadMode,
  SessionEventResultMode,
  SessionEventSemanticClass,
  SessionEventType,
  compactSessionEventResult,
  sessionEventLatestClassToSemanticClass,
} from "@opengeni/contracts";
import {
  SESSION_AUTHORIZATION_DEFAULT_REAUTHORIZE_MS,
  getManagedAuthRequestActorEpoch,
  requireAccessGrant,
  requireFreshAccessGrant,
  requireSessionAuthorization,
  withStoredToolCalls,
} from "@opengeni/core";
import {
  type Database,
  getLatestStartedSessionTurn,
  listSessionEventConversationBookkeeping,
  listSessionEventPage,
  listSessionTurns,
  readSessionEventStorageGapEnds,
  withDatabaseQueryCancellation,
  withWorkspaceRls,
} from "@opengeni/db";
import { listSessionEventSlices } from "@opengeni/db/session-event-slices";
import {
  boundSessionEventHttpPage,
  coalesceSessionEventDeltasWithCoverage,
} from "@opengeni/events";
import { and, eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { assertSessionExists, boundedLimit } from "../../http/common";
import { noteCreditUsageAudience } from "../../http/credit-usage-audience";
import { liveStreamSignal } from "../../http/server-drain";
import { browserSseDeliveryOptions, sseSessionStream } from "../../http/sse";
import { reauthorizeSiteSessionRequest } from "../../site-publishing/session-request-authority";
import { sessionAuthorizationHttpError } from "./http-responses";
import type { SessionRouteDeps } from "./route-context";

export function registerSessionEventReadRoutes(app: Hono, deps: SessionRouteDeps): void {
  const { db, bus } = deps;
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/events", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    noteCreditUsageAudience(c, grant);
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const rawAfter = c.req.query("after");
    const rawBefore = c.req.query("before");
    const after = eventSequence(rawAfter, 0);
    const before = optionalEventSequence(rawBefore);
    const compact = compactEvents(c.req.query("compact"));
    const explicitReplay = rawAfter !== undefined || rawBefore !== undefined || compact;
    const mode = eventEnumValue(
      c.req.query("mode"),
      SessionEventReadMode,
      "mode",
      explicitReplay ? "forensic" : "monitoring",
    );
    const latestRequested = eventEnumValue(
      c.req.query("latest"),
      SessionEventLatestClass,
      "latest",
      undefined,
    );
    const latestClass =
      latestRequested === undefined
        ? undefined
        : sessionEventLatestClassToSemanticClass(latestRequested);
    const resultMode = eventEnumValue(
      c.req.query("resultMode") ?? c.req.query("result"),
      SessionEventResultMode,
      "resultMode",
      "events",
    );
    if (resultMode === "compact" && latestClass === undefined) {
      throw new HTTPException(400, {
        message: "resultMode=compact requires latest",
      });
    }
    if (
      latestClass &&
      ["includeTypes", "excludeTypes", "includeClasses", "excludeClasses"].some(
        (name) => c.req.query(name) !== undefined,
      )
    ) {
      throw new HTTPException(400, {
        message: "latest cannot be combined with event filters",
      });
    }
    const direction = latestClass
      ? "before"
      : eventEnumValue(
          c.req.query("direction"),
          SessionEventReadDirection,
          "direction",
          before !== undefined
            ? "before"
            : rawAfter !== undefined
              ? "after"
              : mode === "monitoring"
                ? "before"
                : "after",
        );
    const payloadMode = eventEnumValue(
      c.req.query("payloadMode"),
      SessionEventPayloadMode,
      "payloadMode",
      mode === "monitoring" ? "summary" : "full",
    );
    const includeTypes = eventEnumList(
      c.req.query("includeTypes"),
      SessionEventType,
      "includeTypes",
    );
    const excludeTypes = eventEnumList(
      c.req.query("excludeTypes"),
      SessionEventType,
      "excludeTypes",
    );
    const includeClasses = eventEnumList(
      c.req.query("includeClasses"),
      SessionEventSemanticClass,
      "includeClasses",
    );
    const excludeClasses = eventEnumList(
      c.req.query("excludeClasses"),
      SessionEventSemanticClass,
      "excludeClasses",
    );
    // Conversation-first readers exclude step events but keep presented tool
    // calls (images, published files, Skill changes). Turnless step rows (PTY
    // and background command output) stay excluded; the sandbox dock reads
    // them with includeTypes when it opens. Unknown values are ignored
    // so older and newer clients degrade to the plain type filter.
    const retainPresentedToolCalls = c.req.query("presentedToolCalls") === "include";
    // Step readers ask for large tool outputs as bounded previews and read one
    // row's exact output when the reader needs it. Full payload pages only;
    // older servers ignore the option and return exact outputs.
    const toolOutputPreview =
      c.req.query("toolOutputs") === "preview" &&
      payloadMode === "full" &&
      resultMode !== "compact";
    const limit = latestClass
      ? 1
      : eventListLimit(
          c.req.query("limit"),
          compact ? 5000 : mode === "monitoring" ? 250 : 2000,
          mode === "monitoring" ? 40 : 500,
        );
    const dbPayloadMode = resultMode === "compact" ? ("full" as const) : payloadMode;
    const retainsPresented =
      retainPresentedToolCalls &&
      !latestClass &&
      !!excludeTypes?.includes("agent.toolCall.created");
    // A conversation read that also excludes turn bookkeeping keeps the rows
    // its startup phases draw and those of turns without other steps.
    const keepsBookkeeping =
      retainsPresented &&
      !includeTypes?.length &&
      !includeClasses?.length &&
      !excludeClasses?.length &&
      SESSION_EVENT_BOOKKEEPING_STEP_TYPES.every((type) => excludeTypes!.includes(type));
    const readPage = async () => {
      const dbPage = await listSessionEventPage(db, workspaceId, sessionId, {
        after,
        ...(before !== undefined ? { before } : {}),
        limit,
        direction,
        payloadMode: dbPayloadMode,
        includeTypes,
        excludeTypes,
        includeClasses: latestClass ? [latestClass] : includeClasses,
        excludeClasses,
        ...(retainPresentedToolCalls && !latestClass ? { retainPresentedToolCalls: true } : {}),
        ...(toolOutputPreview && !latestClass ? { toolOutputPreview: true } : {}),
        ...(mode === "monitoring" ? { defaultExcludeTypes: SESSION_EVENT_RAW_DELTA_TYPES } : {}),
        ...(latestClass ? { authoritativeLatest: true } : {}),
      });
      const bookkeeping = keepsBookkeeping
        ? await conversationBookkeeping(db, workspaceId, sessionId, dbPage, {
            after,
            before,
            direction,
            payloadMode: dbPayloadMode,
          })
        : [];
      const events =
        bookkeeping.length > 0 ? mergeBySequence(dbPage.events, bookkeeping) : dbPage.events;
      const compacted = compact ? coalesceSessionEventDeltasWithCoverage(events) : null;
      const compactProjection =
        compacted && keepsBookkeeping
          ? await coverStorageGaps(db, workspaceId, sessionId, compacted, {
              // Where the events the reader already holds begin.
              before: direction === "before" ? before : undefined,
            })
          : compacted;
      return { dbPage, events, compactProjection };
    };
    // Once the caller has gone, nobody reads this page: cancel its PostgreSQL
    // statements (the driver joins the protocol cancel before the connection
    // returns to the pool) and answer 499 with an empty body, as the session
    // list does for a superseded request.
    const signal = c.req.raw.signal;
    let read: Awaited<ReturnType<typeof readPage>>;
    try {
      signal.throwIfAborted();
      read = await withStoredToolCalls(
        deps,
        "events_page",
        () => withDatabaseQueryCancellation(db, signal, readPage),
        (page) => (dbPayloadMode === "full" ? page.dbPage.events : []),
        toolOutputPreview,
      );
    } catch (error) {
      if (signal.aborted) return new Response(null, { status: 499 });
      throw error;
    }
    if (signal.aborted) return new Response(null, { status: 499 });
    const { dbPage, events, compactProjection } = read;
    if (resultMode === "compact") {
      const event = events[0];
      c.header("X-OpenGeni-Event-Result-Mode", "compact");
      c.header("X-OpenGeni-Event-Result", event ? "found" : "not_found");
      c.header("X-OpenGeni-Event-Mode", mode);
      c.header("X-OpenGeni-Event-Direction", direction);
      c.header("X-OpenGeni-Payload-Mode", "full");
      c.header("X-OpenGeni-Forensic-Exact", "false");
      if (!event) return c.json(null, 200);
      const result = compactSessionEventResult(
        event,
        latestClass!,
        dbPage.coveredSequence ?? {
          first: event.sequence,
          last: event.sequence,
        },
      );
      c.header("X-OpenGeni-Covered-First", String(result.coveredSequence.first));
      c.header("X-OpenGeni-Covered-Last", String(result.coveredSequence.last));
      return c.json(result);
    }
    const projected = compactProjection?.events ?? events;
    const forensicExact =
      !compact && mode === "forensic" && payloadMode === "full" && dbPage.fullPayloadsExact;
    const page = boundSessionEventHttpPage(projected, {
      direction,
      eventProjection: payloadMode === "full" ? "exact" : "bounded",
      ...(compactProjection
        ? { coveredThroughBySequence: compactProjection.coveredThroughBySequence }
        : {}),
    });
    const hasMore = dbPage.hasMore || page.truncated;
    c.header("X-OpenGeni-Page-Bytes", String(page.bytes));
    // One oversized exact event is admitted alone; never advertise a maximum
    // smaller than the response we actually deliver.
    c.header("X-OpenGeni-Page-Max-Bytes", String(Math.max(1024 * 1024, page.bytes)));
    c.header("X-OpenGeni-Page-Truncated", String(hasMore));
    c.header("X-OpenGeni-Has-More", String(hasMore));
    c.header("X-OpenGeni-Event-Mode", mode);
    c.header("X-OpenGeni-Event-Direction", direction);
    c.header("X-OpenGeni-Payload-Mode", payloadMode);
    if (toolOutputPreview && !latestClass) c.header("X-OpenGeni-Tool-Outputs", "preview");
    c.header("X-OpenGeni-Forensic-Exact", String(forensicExact));
    // Tells a conversation-first reader this server applies presentedToolCalls
    // (an older one ignores it and drops presented tool calls).
    if (retainPresentedToolCalls && !latestClass) {
      c.header(
        SESSION_EVENT_CONVERSATION_FILTER_HEADER,
        String(SESSION_EVENT_CONVERSATION_FILTER_VERSION),
      );
    }
    const coveredFirst = page.events[0]?.sequence;
    const coveredLastEvent = page.events.at(-1);
    const coveredLast =
      coveredLastEvent === undefined
        ? undefined
        : (compactProjection?.coveredThroughBySequence.get(coveredLastEvent.sequence) ??
          coveredLastEvent.sequence);
    if (coveredFirst !== undefined) c.header("X-OpenGeni-Covered-First", String(coveredFirst));
    if (coveredLast !== undefined) c.header("X-OpenGeni-Covered-Last", String(coveredLast));
    const truncatedBy = page.truncated ? "http_bytes" : dbPage.truncatedBy;
    if (truncatedBy) c.header("X-OpenGeni-Truncated-By", truncatedBy);
    if (page.nextSequence !== null) {
      c.header(
        direction === "before" ? "X-OpenGeni-Next-Before" : "X-OpenGeni-Next-After",
        String(page.nextSequence),
      );
    }
    return c.json(page.events);
  });

  // Selected search hit only: never use the audit event projection here, even
  // in summary mode (it can contain modelContext or truncate visible text).
  app.get(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/events/:eventId/message-preview",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      await requireAccessGrant(c, deps, workspaceId, "sessions:read");
      const sessionId = c.req.param("sessionId");
      await assertSessionExists(db, workspaceId, sessionId);
      const eventId = c.req.param("eventId");
      const rawSequence = c.req.query("sequence");
      const sequence = Number(rawSequence);
      if (
        !z.string().uuid().safeParse(eventId).success ||
        rawSequence === undefined ||
        !/^\d+$/.test(rawSequence) ||
        !Number.isSafeInteger(sequence) ||
        sequence < 1 ||
        sequence > EVENT_SEQUENCE_MAX
      )
        throw new HTTPException(400, { message: "Invalid message preview reference" });

      const notFound = () => new HTTPException(404, { message: "message not found" });
      const maxUnits = 12_000;
      const eventTable = sessionPreviewSchema.sessionEvents;
      // The slice helper supports structured result views too. Check only the
      // JSON scalar *kind* before calling it; never fetch a structured text value.
      const candidates = await withWorkspaceRls(db, workspaceId, (tx) =>
        tx
          .select({ kind: sql<string | null>`jsonb_typeof(${eventTable.payload}->'text')` })
          .from(eventTable)
          .where(
            and(
              eq(eventTable.workspaceId, workspaceId),
              eq(eventTable.sessionId, sessionId),
              eq(eventTable.id, eventId),
              eq(eventTable.sequence, sequence),
              sql`${eventTable.type} in ('user.message', 'agent.message.completed')`,
            ),
          )
          .limit(1),
      );
      if (candidates[0]?.kind !== "string") throw notFound();
      const read = (offset: number) =>
        listSessionEventSlices(db, workspaceId, sessionId, {
          sourceSequence: sequence,
          sourceOffset: offset,
          after: sequence - 1,
          before: sequence + 1,
          includeTypes: ["user.message", "agent.message.completed"],
          view: "conversation",
        });
      const first = await read(0);
      const event = first.events[0];
      const slice = first.slices?.[sequence];
      // Includes the slice reader's duplicate, late and unclaimed-prompt gates.
      if (!event || event.id !== eventId || event.sequence !== sequence || !slice || slice.omitted)
        throw notFound();
      if (slice.total > maxUnits) return c.json({ status: "unavailable" as const });

      let text = slice.text;
      let offset = slice.unit === "utf16" ? slice.text.length : Array.from(slice.text).length;
      if (text.length > maxUnits) return c.json({ status: "unavailable" as const });
      while (offset < slice.total) {
        if (offset === 0) throw notFound();
        const next = await read(offset);
        const part = next.slices?.[sequence];
        if (
          next.events[0]?.id !== eventId ||
          !part ||
          part.omitted ||
          part.unit !== slice.unit ||
          part.total !== slice.total ||
          part.offset !== offset
        )
          throw notFound();
        text += part.text;
        offset += slice.unit === "utf16" ? part.text.length : Array.from(part.text).length;
        if (text.length > maxUnits) return c.json({ status: "unavailable" as const });
      }
      return c.json({ status: "available" as const, text });
    },
  );

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/events/stream", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    noteCreditUsageAudience(c, grant);
    const sessionId = c.req.param("sessionId");
    let authorization;
    try {
      authorization = await requireSessionAuthorization(deps, grant, {
        sessionId,
        operation: "session.stream.read",
        surface: "stream",
      });
    } catch (error) {
      throw sessionAuthorizationHttpError(error);
    }
    await assertSessionExists(db, workspaceId, sessionId);
    const after = streamResumeSequence(c.req.query("after"), c.req.header("Last-Event-ID"));
    return sseSessionStream(db, bus, workspaceId, sessionId, after, liveStreamSignal(c), {
      ...browserSseDeliveryOptions(c.req.query("transport")),
      observability: deps.observability,
      storedToolCalls: deps,
      actorEpoch: getManagedAuthRequestActorEpoch(c.req.raw) ?? undefined,
      reauthorizeAfterMs:
        c.req.header("x-opengeni-site-frame") === "1"
          ? 2_000
          : (authorization?.reauthorizeAfterMs ?? SESSION_AUTHORIZATION_DEFAULT_REAUTHORIZE_MS),
      reauthorize: async () => {
        await reauthorizeSiteSessionRequest(c.req.raw);
        const freshGrant = await requireFreshAccessGrant(c, deps, workspaceId, "sessions:read");
        await requireSessionAuthorization(deps, freshGrant, {
          sessionId,
          operation: "session.stream.read",
          surface: "stream",
        });
      },
    });
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/turns", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    noteCreditUsageAudience(c, grant);
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    // Exact turn that most recently emitted durable `turn.started` — the same
    // boundary goal continuations use for inherited model/effort. Queued-only
    // or preflight-rejected turns are deliberately excluded.
    if (c.req.query("latestStarted") === "1" || c.req.query("latestStarted") === "true") {
      const latest = await getLatestStartedSessionTurn(db, workspaceId, sessionId);
      return c.json(latest ? [latest] : []);
    }
    return c.json(
      await listSessionTurns(db, workspaceId, sessionId, boundedLimit(c.req.query("limit"))),
    );
  });
}

function eventListLimit(raw: string | undefined, max = 2000, fallback = 500): number {
  const limit = Number(raw ?? fallback);
  if (!Number.isFinite(limit)) {
    return fallback;
  }
  return Math.min(max, Math.max(1, Math.floor(limit)));
}

function eventEnumValue<T extends string>(
  raw: string | undefined,
  schema: { safeParse(value: unknown): { success: boolean; data?: T } },
  name: string,
  fallback: T,
): T;

function eventEnumValue<T extends string>(
  raw: string | undefined,
  schema: { safeParse(value: unknown): { success: boolean; data?: T } },
  name: string,
  fallback: undefined,
): T | undefined;

function eventEnumValue<T extends string>(
  raw: string | undefined,
  schema: { safeParse(value: unknown): { success: boolean; data?: T } },
  name: string,
  fallback: T | undefined,
): T | undefined {
  if (raw === undefined) return fallback;
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new HTTPException(400, { message: `${name} is invalid` });
  }
  return parsed.data as T;
}

function eventEnumList<T extends string>(
  raw: string | undefined,
  schema: { safeParse(value: unknown): { success: boolean; data?: T } },
  name: string,
): T[] {
  if (raw === undefined || raw.trim() === "") return [];
  const values = raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (values.length > 100) {
    throw new HTTPException(400, {
      message: `${name} accepts at most 100 values`,
    });
  }
  return values.map((value) => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new HTTPException(400, {
        message: `${name} contains an invalid value`,
      });
    }
    return parsed.data as T;
  });
}

function compactEvents(raw: string | undefined): boolean {
  return raw === "1" || raw === "true";
}

/** Event sequences are PostgreSQL integers; a cursor past them must not fail the read. */
const EVENT_SEQUENCE_MAX = 2_147_483_647;

function boundedEventSequence(sequence: number): number {
  return Math.min(EVENT_SEQUENCE_MAX, Math.max(-EVENT_SEQUENCE_MAX, Math.floor(sequence)));
}

function eventSequence(raw: string | undefined, fallback: number): number {
  const sequence = Number(raw ?? fallback);
  if (!Number.isFinite(sequence)) {
    return fallback;
  }
  return boundedEventSequence(sequence);
}

/**
 * An EventSource reconnects with its original URL plus the last id it saw, so
 * the furthest cursor wins: a fixed `?after=` must not replay what was read.
 */
function streamResumeSequence(after: string | undefined, lastEventId: string | undefined): number {
  const requested = eventSequence(after, 0);
  return lastEventId === undefined ? requested : Math.max(requested, eventSequence(lastEventId, 0));
}

type SessionEventDbPage = Awaited<ReturnType<typeof listSessionEventPage>>;

type SessionHistoryEvent = SessionEventDbPage["events"][number];

type CompactedPage = ReturnType<typeof coalesceSessionEventDeltasWithCoverage>;

/**
 * The bookkeeping rows a conversation page keeps (see
 * listSessionEventConversationBookkeeping), limited to the sequences this page
 * covers: when more rows remain, beyond the page's last row in its reading
 * direction belongs to the next page.
 */
async function conversationBookkeeping(
  db: Database,
  workspaceId: string,
  sessionId: string,
  page: SessionEventDbPage,
  options: {
    after: number;
    before: number | undefined;
    direction: "before" | "after";
    payloadMode: SessionEventPayloadMode;
  },
): Promise<SessionHistoryEvent[]> {
  const first = page.events[0];
  const last = page.events.at(-1);
  const turns = new Map<string, number | null>();
  for (const event of page.events) {
    if (!event.turnId) continue;
    const started = turns.get(event.turnId) ?? null;
    if (started === null && event.type === "turn.started") turns.set(event.turnId, event.sequence);
    else if (!turns.has(event.turnId)) turns.set(event.turnId, null);
  }
  return await listSessionEventConversationBookkeeping(db, workspaceId, sessionId, {
    turns: [...turns].map(([turnId, started]) => ({ turnId, started })),
    // An empty page covers the whole requested range (the turn running at its
    // start may still have startup rows there).
    after: first && page.hasMore && options.direction === "before" ? first.sequence : options.after,
    before: last && page.hasMore && options.direction === "after" ? last.sequence : options.before,
    payloadMode: options.payloadMode,
  });
}

/**
 * A conversation reader takes a missing sequence inside a turn for a step it
 * can load. Where storage holds nothing (old technical events that were moved
 * or archived), the event before the gap covers it instead, so no steps are
 * offered that are not there.
 */
async function coverStorageGaps(
  db: Database,
  workspaceId: string,
  sessionId: string,
  page: CompactedPage,
  options: { before: number | undefined },
): Promise<CompactedPage> {
  const through = (event: SessionHistoryEvent) =>
    page.coveredThroughBySequence.get(event.sequence) ?? event.sequence;
  const gaps = page.events.flatMap((event, index) => {
    const after = through(event);
    const next = page.events[index + 1]?.sequence ?? options.before;
    return next !== undefined && next > after + 1 ? [{ after, before: next }] : [];
  });
  const ends = await readSessionEventStorageGapEnds(db, workspaceId, sessionId, gaps);
  if (ends.size === 0) return page;
  const coveredThroughBySequence = new Map(page.coveredThroughBySequence);
  const events = page.events.map((event) => {
    const coveredThrough = ends.get(through(event));
    if (coveredThrough === undefined) return event;
    coveredThroughBySequence.set(event.sequence, coveredThrough);
    return { ...event, coveredThrough };
  });
  return { events, coveredThroughBySequence };
}

function mergeBySequence(
  events: readonly SessionHistoryEvent[],
  extra: readonly SessionHistoryEvent[],
): SessionHistoryEvent[] {
  const ids = new Set(events.map((event) => event.id));
  return [...events, ...extra.filter((event) => !ids.has(event.id))].sort(
    (left, right) => left.sequence - right.sequence,
  );
}

function optionalEventSequence(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const sequence = Number(raw);
  if (!Number.isFinite(sequence)) {
    return undefined;
  }
  return boundedEventSequence(sequence);
}
