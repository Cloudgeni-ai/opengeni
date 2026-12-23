import { createHash } from "node:crypto";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type {
  SessionMessageSearchRequest,
  SessionMessageSearchMatch,
  SessionMessageSearchResponse,
} from "@opengeni/contracts";
import type { Database } from "./database";
import * as schema from "./schema";
import { excludeUnclaimedHumanPromptEventFilter } from "./session-prompt-visibility";
import { readSessionMessageSliceInScope } from "./session-event-slices";
import { fromPostgresLosslessJson, LOSSLESS_JSON_STRING_PREFIX } from "./lossless-json";

/** Where a scan stands inside one message: the next scalar offset, the first
 * offset a new occurrence may start at, and whether the message is finished. */
const MessageAt = z
  .object({
    sequence: z.number().int().min(1).max(2_147_483_647),
    offset: z.number().int().min(0).max(2_147_483_647),
    utf16Offset: z.number().int().min(0).max(4_294_967_294),
    minimumMatchOffset: z.number().int().min(0).max(4_294_967_294),
    matched: z.boolean(),
    done: z.boolean(),
  })
  .strict();
type MessageAt = z.infer<typeof MessageAt>;
// Version 1: in-session Find, and workspace traversals started before the
// recency traversal existed (session id order). Kept so a continuation that
// spans a rolling deploy still finishes.
const Position = MessageAt.extend({
  sessionId: z.string().uuid(),
  skipSession: z.boolean().optional(),
}).strict();
const Cursor = z
  .object({
    version: z.literal(1),
    binding: z.string().regex(/^[a-f0-9]{64}$/),
    position: Position,
    scanned: z.number().int().nonnegative().safe(),
    matched: z.number().int().nonnegative().safe(),
    occurrences: z.number().int().nonnegative().safe(),
  })
  .strict();
type Position = z.infer<typeof Position>;
// Version 2: workspace-wide traversal by chat recency. `key` is the chat's
// sort time when the traversal reached it; `message` is the position inside
// that chat, or null once the chat is finished (or grouped and skipped). A
// position may also be a window boundary between chats (no chat has its id).
const RecentKeySchema = z
  .object({
    key: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/)
      .refine(validKey)
      .nullable(),
    sessionId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
  })
  .strict();
const RecentPosition = RecentKeySchema.extend({ message: MessageAt.nullable() }).strict();
type RecentPosition = z.infer<typeof RecentPosition>;
const RecentCursor = z
  .object({
    version: z.literal(2),
    binding: z.string().regex(/^[a-f0-9]{64}$/),
    /** Null only at the start of the changed pass. */
    position: RecentPosition.nullable(),
    scanned: z.number().int().nonnegative().safe(),
    matched: z.number().int().nonnegative().safe(),
    occurrences: z.number().int().nonnegative().safe(),
    /** `walk` once the literal proved common (or has no trigram), `rank` while
     * its index candidates fit one ranking, `undecided` before the probe. */
    strategy: z.enum(["undecided", "walk", "rank"]),
    /** Newest first: the database snapshot the search started from, and
     * whether it is in the main pass or the pass over chats changed since. */
    since: z.string().max(1_100).refine(validSnapshot).nullable(),
    phase: z.enum(["main", "changed"]),
    /** The learned window range (microseconds, or session id values), so a
     * page goes on where the last one's sizing left off; null: unbounded. */
    window: z
      .string()
      .regex(/^[1-9]\d{0,38}$/)
      .nullable(),
    /** With `recentSessions`: the last of those sessions when the search
     * started (null when the workspace had no more). */
    edge: RecentKeySchema.nullable(),
    /** The changed pass has returned a hit, which may repeat a chat the main
     * pass returned, so the counts are no longer exact. */
    revisited: z.boolean(),
  })
  .strict();
type RecentCursor = z.infer<typeof RecentCursor>;

/** A cursor key is a real UTC time (JavaScript keeps milliseconds) that
 * PostgreSQL's timestamptz holds: it has no year 0000. */
function validKey(key: string): boolean {
  const millis = Date.parse(`${key.slice(0, 23)}Z`);
  return (
    key >= "0001" &&
    Number.isFinite(millis) &&
    new Date(millis).toISOString() === `${key.slice(0, 23)}Z`
  );
}

/** `xmin:xmax:xip,…` as PostgreSQL's pg_snapshot text accepts it. */
function validSnapshot(text: string): boolean {
  const match = /^(\d{1,19}):(\d{1,19}):((?:\d{1,19})(?:,\d{1,19})*)?$/.exec(text);
  if (!match) return false;
  const xmin = BigInt(match[1]!);
  const xmax = BigInt(match[2]!);
  const limit = (1n << 63n) - 1n;
  if (xmin < 1n || xmin > xmax || xmax > limit) return false;
  let previous = 0n;
  for (const xip of match[3]?.split(",") ?? []) {
    const xid = BigInt(xip);
    if (xid < xmin || xid >= xmax || xid <= previous) return false;
    previous = xid;
  }
  return true;
}
type Identity = {
  sessionId: string;
  eventId: string;
  sequence: number;
  turnId: string | null;
  type: "user.message" | "agent.message.completed";
  sessionTitle: string | null;
  messageId: unknown;
  codec: number | null;
  smallText: unknown;
};
type CandidateRow = {
  visited: number;
  lastSessionId: string | null;
  lastSequence: number | null;
  rank: number | null;
  sessionId: string | null;
  eventId: string | null;
  sequence: number | null;
  turnId: string | null;
  type: "user.message" | "agent.message.completed" | null;
  sessionTitle: string | null;
  messageId: unknown;
  codec: number | null;
  smallText: unknown;
};

/** Eligible messages one search statement reads, in key order. Small enough
 * that a cold window stays far below the request's statement timeout. */
export const SESSION_MESSAGE_SEARCH_WINDOW = 2_000;

export class SessionMessageSearchCursorError extends Error {
  constructor() {
    super("Invalid session message search cursor or changed search scope");
  }
}

/** ECMAScript Unicode simple case folding, not locale-sensitive lowercasing.
 * Escaping every regexp metacharacter makes %, _, backslash, etc. literal too.
 * RegExp indices refer to original UTF-16 text (no lowercased-offset drift).
 */
export function sessionMessageLiteralPattern(query: string): RegExp {
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
}

// Highest code point with a Unicode case mapping (Adlam ends at U+1E943).
const LAST_CASED_CODE_POINT = 0x1ffff;
let caseClasses: ReadonlyMap<number, readonly number[]> | undefined;

/** Every code point that `sessionMessageLiteralPattern` treats as the same
 * character, keyed by each member. Characters absent from the map only match
 * themselves. Built once from the runtime's own case mappings and verified
 * against its `iu` matching, so the database filter agrees with the exact
 * JavaScript matcher (including K/k/U+212A, s/S/U+017F and the Greek sigmas).
 */
export function sessionMessageCaseClasses(): ReadonlyMap<number, readonly number[]> {
  if (caseClasses) return caseClasses;
  const edges = new Map<number, Set<number>>();
  const link = (a: number, b: number) => {
    let set = edges.get(a);
    if (!set) edges.set(a, (set = new Set()));
    set.add(b);
  };
  for (let cp = 0; cp <= LAST_CASED_CODE_POINT; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const char = String.fromCodePoint(cp);
    for (const mapped of [char.toLowerCase(), char.toUpperCase()]) {
      if (mapped === char) continue;
      const target = mapped.codePointAt(0)!;
      if (String.fromCodePoint(target) !== mapped) continue;
      if (!sessionMessageLiteralPattern(char).test(mapped)) continue;
      link(cp, target);
      link(target, cp);
    }
  }
  const classes = new Map<number, readonly number[]>();
  for (const start of edges.keys()) {
    if (classes.has(start)) continue;
    const members = new Set([start]);
    for (const member of members) for (const next of edges.get(member) ?? []) members.add(next);
    const sorted = [...members].sort((a, b) => a - b);
    for (const member of sorted) classes.set(member, sorted);
  }
  return (caseClasses = classes);
}

/** A PostgreSQL advanced regular expression matching exactly the strings that
 * contain `query` under `sessionMessageLiteralPattern`. Every character is a
 * \u/\U escape, so no character is special and the database collation plays
 * no part. Null when the query holds a character PostgreSQL text cannot store
 * (NUL or a lone surrogate): only losslessly encoded text can contain it.
 */
export function sessionMessagePostgresPattern(query: string): string | null {
  const escape = (cp: number) =>
    cp <= 0xffff
      ? `\\u${cp.toString(16).padStart(4, "0")}`
      : `\\U${cp.toString(16).padStart(8, "0")}`;
  let pattern = "";
  for (const char of query) {
    const cp = char.codePointAt(0)!;
    if (cp === 0 || (cp >= 0xd800 && cp <= 0xdfff)) return null;
    const members = sessionMessageCaseClasses().get(cp);
    pattern += members ? `[${members.map(escape).join("")}]` : escape(cp);
  }
  return pattern;
}

/** Database tests over stored message text: `matched` is exact for ordinary
 * text; `encoded` marks losslessly encoded strings, which only the decoding
 * reader can inspect and so always remain candidates. */
export function sessionMessageTextMatchSql(
  query: string,
  text: SQL,
): { matched: SQL; encoded: SQL } {
  const pattern = sessionMessagePostgresPattern(query);
  return {
    matched: pattern === null ? sql`false` : sql`(${text} ~ ${pattern})`,
    encoded: sql`(left(${text}, ${LOSSLESS_JSON_STRING_PREFIX.length}) = ${LOSSLESS_JSON_STRING_PREFIX})`,
  };
}

export function sessionMessageSearchSnippet(text: string, start: number, length: number) {
  let left = Math.max(0, start - 120);
  let right = Math.min(text.length, start + length + 120);
  if (left > 0 && /[\uDC00-\uDFFF]/.test(text[left]!)) left--;
  if (right < text.length && /[\uDC00-\uDFFF]/.test(text[right]!)) right++;
  return {
    text: text.slice(left, right),
    matchStart: start - left,
    matchEnd: start + length - left,
  };
}

/** Internal executor: caller holds subject RLS, session-tenancy and membership
 * fences and supplies the ordinary session list filters. Never call as auth.
 * Work/transfer is bounded by 32 scalar windows per request. No history cutoff:
 * an unfinished scan ALWAYS returns an advancing cursor, even with zero hits.
 *
 * Workspace-wide searches walk chats in bounded windows (see
 * scanRecentWorkspace); Find inside one chat, and workspace cursors issued
 * before that traversal existed, keep the session-id key order.
 *
 * `firstHitPerMessage` (Find inside one chat only) returns each matching
 * message once, at its first occurrence, so `limit` counts messages.
 */
export async function scanSessionMessages(
  db: Database,
  workspaceId: string,
  request: SessionMessageSearchRequest,
  filters: SQL[],
  authorityIdentity: unknown,
  signal?: AbortSignal,
  options: { firstHitPerMessage?: boolean } = {},
): Promise<SessionMessageSearchResponse> {
  signal?.throwIfAborted();
  const version = cursorVersion(request.cursor);
  // Servers that issued v1 cursors had no recentSessions: such a cursor is
  // from a different search.
  if (version === 1 && request.recentSessions !== undefined)
    throw new SessionMessageSearchCursorError();
  if (!request.sessionId && version !== 1)
    return scanRecentWorkspace(db, workspaceId, request, filters, authorityIdentity, signal);
  return scanInKeyOrder(db, workspaceId, request, filters, authorityIdentity, signal, options);
}

/** Version of an opaque cursor; null without one. Undecodable cursors report
 * 1 so the key-order parser rejects them with the ordinary cursor error. */
function cursorVersion(cursor: string | undefined): number | null {
  if (!cursor) return null;
  try {
    const version = (
      JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
        version?: unknown;
      }
    )?.version;
    return version === 2 ? 2 : 1;
  } catch {
    return 1;
  }
}

/** Wall-clock budget per request, checked between bounded statements and reads. */
const SEARCH_BUDGET_MS = 1_500;

// Candidates come from session_message_search_texts. Under row-level security
// PostgreSQL only uses an index for a leakproof qualifier or one that belongs
// to the row-security policy, and no text pattern operator is leakproof, so
// the pattern is that table's restrictive policy: set here, transaction-
// locally, it makes the table show exactly the messages whose text can contain
// the literal (plus losslessly encoded text, which only the decoding reader can
// test), and lets the trigram index serve it. A query PostgreSQL text cannot
// hold (NUL or a lone surrogate) leaves the pattern empty: only encoded text.
//
// Every search statement except the workspace-wide index lookup reads by an
// ordered key: one chat's messages, one turn's completions. The planner prices
// those reads at a few rows, so a bitmap scan looks as cheap, but it collects
// its whole index range first: every match in the workspace for a search
// inside one chat, or every event of a long chat for each hit's copy check.
// So bitmap scans are ruled out for the search transaction, unless
// `workspaceIndex` says the statements need the trigram index (GIN has no
// other scan).
async function setSearchPattern(db: Database, query: string, workspaceIndex: boolean) {
  await db.execute(
    sql`select pg_catalog.set_config('opengeni.session_message_search_pattern', ${
      sessionMessagePostgresPattern(query) ?? ""
    }, true)${
      workspaceIndex ? sql`` : sql`, pg_catalog.set_config('enable_bitmapscan', 'off', true)`
    }`,
  );
}

async function scanInKeyOrder(
  db: Database,
  workspaceId: string,
  request: SessionMessageSearchRequest,
  filters: SQL[],
  authorityIdentity: unknown,
  signal?: AbortSignal,
  options: { firstHitPerMessage?: boolean } = {},
): Promise<SessionMessageSearchResponse> {
  const binding = createHash("sha256")
    .update(
      JSON.stringify([
        workspaceId,
        authorityIdentity,
        request.query,
        request.sessionId ?? null,
        request.archiveStatus ?? "active",
        ...(request.groupBy ? [{ groupBy: request.groupBy }] : []),
        // Older cursors carry no order; only the newest-first traversal binds one.
        ...(request.order === "newest" ? [{ order: "newest" }] : []),
        ...(options.firstHitPerMessage ? [{ firstHitPerMessage: true }] : []),
      ]),
    )
    .digest("hex");
  let position: Position | null = null;
  let scanned = 0;
  let matched = 0;
  let occurrences = 0;
  if (request.cursor) {
    try {
      const cursor = Cursor.parse(
        JSON.parse(Buffer.from(request.cursor, "base64url").toString("utf8")),
      );
      if (
        cursor.binding !== binding ||
        cursor.matched > cursor.scanned ||
        cursor.matched > cursor.occurrences ||
        (cursor.position.skipSession &&
          (request.groupBy !== "session" || !cursor.position.done || !cursor.position.matched))
      )
        throw new Error();
      position = cursor.position;
      scanned = cursor.scanned;
      matched = cursor.matched;
      occurrences = cursor.occurrences;
    } catch {
      throw new SessionMessageSearchCursorError();
    }
  }
  // Newest-first walks the same key backwards: messages arrive newest first,
  // while the occurrences inside one message keep their text order.
  const newest = request.order === "newest";
  const direction = newest ? sql.raw("desc") : sql.raw("asc");
  const reverse = newest ? sql.raw("asc") : sql.raw("desc");
  let exhausted = false;
  const e = schema.sessionEvents;
  const c = schema.sessionMessageSearchTexts;
  // A workspace cursor from before the recency traversal has no chat to read.
  await setSearchPattern(db, request.query, !request.sessionId);
  // Bounded candidate windows in key order. Each statement reads at most
  // SESSION_MESSAGE_SEARCH_WINDOW eligible candidates, each joined to its
  // canonical event under that table's own policies and the list filters;
  // later windows run while the request budget lasts. Large scalar
  // continuations alone use the lossless slice reader.
  const limit = request.limit ?? 20;
  const state = scanState(db, workspaceId, request, matched, occurrences);
  state.firstHitPerMessage = options.firstHitPerMessage === true;
  const matches = state.matches;
  const budgetStarted = performance.now();
  for (;;) {
    signal?.throwIfAborted();
    const boundary = position
      ? position.skipSession
        ? sql`${c.sessionId} > ${position.sessionId}::uuid`
        : sql`(${c.sessionId}, ${c.sequence}) ${sql.raw(
            (newest ? "<" : ">") + (position.done ? "" : "="),
          )} (${position.sessionId}::uuid, ${position.sequence}::int)`
      : sql`true`;
    // One statement checks the next window's text in PostgreSQL and returns
    // only the first candidates that contain the literal. The cheap
    // list/visibility predicates and the text test run once per message; the
    // correlated canonical-copy and unclaimed-prompt checks run only for
    // candidates, lazily in key order, until the batch is full.
    //
    // Correlate the exact durable message identity, not turn status or latest
    // model context. The latest full completion for a provider message wins,
    // so an earlier shorter completion cannot hide later retained text. Same-
    // text distinct provider messages remain distinct; the id-less final
    // settlement copy is suppressed against its earlier complete text.
    // Suppression requires the competing copy to retain searchable string text
    // itself: a later text-less completion (failed/empty retry sharing the
    // provider message id) must never hide the earlier complete text.
    const textMatch = sessionMessageTextMatchSql(request.query, sql`${e.payload}->>'text'`);
    const rows: CandidateRow[] = await db.execute<CandidateRow>(sql`
      with eligible as materialized (
        select ${e.id} as id, ${e.sessionId} as session_id, ${e.sequence} as sequence,
          ${textMatch.matched} as matched, ${textMatch.encoded} as encoded
        from ${c}
        inner join ${e} on ${e.workspaceId} = ${c.workspaceId}
          and ${e.sessionId} = ${c.sessionId} and ${e.sequence} = ${c.sequence}
        inner join ${schema.sessions}
          on ${schema.sessions.workspaceId} = ${e.workspaceId} and ${schema.sessions.id} = ${e.sessionId}
        where ${and(
          eq(c.workspaceId, workspaceId),
          eq(e.workspaceId, workspaceId),
          ...filters,
          boundary,
          request.sessionId ? eq(c.sessionId, request.sessionId) : sql`true`,
          sql`${e.type} in ('user.message', 'agent.message.completed')`,
          sql`(${e.turnAssociation} is null or ${e.turnAssociation} = 'current')`,
          sql`${e.duplicateOfEventId} is null`,
          sql`jsonb_typeof(${e.payload}->'text') = 'string'`,
        )}
        order by ${c.sessionId} ${direction}, ${c.sequence} ${direction}
        limit ${sql.raw(String(SESSION_MESSAGE_SEARCH_WINDOW))}
      ), visited as (
        select count(*)::int as visited from eligible
      ), last_visited as (
        select eligible.session_id as "lastSessionId", eligible.sequence as "lastSequence"
        from eligible
        order by eligible.session_id ${reverse}, eligible.sequence ${reverse}
        limit 1
      )
      select visited.visited, last_visited.*, candidate.*
      from visited
      left join last_visited on true
      left join lateral (
        select * from (
          select valid.*${
            request.groupBy === "session"
              ? sql`, (count(*) filter (where valid.definite) over (partition by valid."sessionId"
                  order by valid.sequence rows between unbounded preceding and 1 preceding))::int as earlier`
              : sql``
          }
          from (
        select ranked.rank, ranked.session_id as "sessionId", ${e.id} as "eventId",
          ranked.sequence as sequence, ${e.turnId} as "turnId", ${e.type} as type,
          ranked.matched and not ranked.encoded as definite,
          case when octet_length(${schema.sessions.title}) <= 2048 then ${schema.sessions.title} else null end as "sessionTitle",
          case when octet_length((${e.payload}->'messageId')::text) <= 2048 then ${e.payload}->'messageId' else null end as "messageId",
          ${e.payloadCodecVersion} as codec,
          case when octet_length(${e.payload}->>'text') <= 8192 then ${e.payload}->'text' else null end as "smallText"
        from (
          select eligible.id, eligible.session_id, eligible.sequence, eligible.matched, eligible.encoded,
            (row_number() over (order by eligible.session_id ${direction}, eligible.sequence ${direction}))::int as rank
          from eligible
          order by eligible.session_id ${direction}, eligible.sequence ${direction}
          offset 0
        ) ranked
        inner join ${e} on ${e.workspaceId} = ${workspaceId} and ${e.id} = ranked.id
        inner join ${schema.sessions}
          on ${schema.sessions.workspaceId} = ${e.workspaceId} and ${schema.sessions.id} = ${e.sessionId}
        where (ranked.matched or ranked.encoded)
          and ${excludeUnclaimedHumanPromptEventFilter(workspaceId)}
          and (${e.type} <> 'agent.message.completed' or not exists (
        select 1 from ${schema.sessionEvents} other_message
        where other_message.workspace_id = ${workspaceId} and other_message.session_id = ${e.sessionId}
          and other_message.turn_id = ${e.turnId}
          and other_message.type = 'agent.message.completed' and other_message.duplicate_of_event_id is null
          and (other_message.turn_association is null or other_message.turn_association = 'current')
          and jsonb_typeof(other_message.payload->'text') = 'string'
          and ((jsonb_typeof(${e.payload}->'messageId') = 'string'
              and other_message.sequence > ${e.sequence}
              and other_message.payload->'messageId' = ${e.payload}->'messageId'
              and (other_message.payload_codec_version is not distinct from ${e.payloadCodecVersion}
                or left(${e.payload}->>'messageId', ${LOSSLESS_JSON_STRING_PREFIX.length}) <> ${LOSSLESS_JSON_STRING_PREFIX}))
            or (coalesce(${e.payload}->>'messageId', '') = ''
              and other_message.sequence < ${e.sequence}
              and other_message.payload->'text' = ${e.payload}->'text'
              and (other_message.payload_codec_version is not distinct from ${e.payloadCodecVersion}
                or left(${e.payload}->>'text', ${LOSSLESS_JSON_STRING_PREFIX.length}) <> ${LOSSLESS_JSON_STRING_PREFIX})))))
        order by ranked.session_id ${direction}, ranked.sequence ${direction}
        offset 0
          ) valid
        ) grouped
        -- Grouping needs only each session's first certain hit. Encoded text
        -- stays a candidate because only the decoding reader can confirm it.
        where ${request.groupBy === "session" ? sql`grouped.earlier = 0` : sql`true`}
        order by grouped."sessionId" ${direction}, grouped.sequence ${direction}
        limit 33
      ) candidate on true
      order by candidate.rank
    `);
    const visited = rows[0]?.visited ?? 0;
    const lastSessionId = rows[0]?.lastSessionId ?? null;
    const lastSequence = rows[0]?.lastSequence ?? null;
    const identities = rows.flatMap((row: CandidateRow) =>
      row.rank === null ||
      row.sessionId === null ||
      row.eventId === null ||
      row.sequence === null ||
      row.type === null
        ? []
        : [
            {
              ...row,
              rank: row.rank,
              sessionId: row.sessionId,
              eventId: row.eventId,
              sequence: row.sequence,
              type: row.type,
            },
          ],
    );
    // The cursor's message being resumed mid-text is the first visited row
    // again; it was already counted by the request that started it.
    const visitedBefore = scanned - (position && !position.done ? 1 : 0);
    let identityIndex = 0;
    let interrupted = false;
    while (matches.length < limit) {
      signal?.throwIfAborted();
      if (
        state.slots >= 32 ||
        (state.slots > 0 && performance.now() - budgetStarted >= SEARCH_BUDGET_MS)
      ) {
        interrupted = true;
        break;
      }
      const identity = identities[identityIndex];
      if (!identity) break;
      const continuing =
        position &&
        !position.done &&
        position.sessionId === identity.sessionId &&
        position.sequence === identity.sequence;
      if (!continuing) {
        scanned = visitedBefore + identity.rank;
        position = { sessionId: identity.sessionId, ...freshMessage(identity.sequence) };
      }
      const { skipSession: _, sessionId: __, ...at } = position!;
      const step = await scanCandidateWindow(state, identity, at);
      position = { sessionId: identity.sessionId, ...step.at };
      if (step.outcome === "grouped") {
        position = { ...position, skipSession: true };
        // Skip both buffered messages and all unbuffered history of this
        // matching session. The next cursor carries a strict session boundary,
        // so a prolific message cannot flood the workspace picker with pages.
        do {
          identityIndex++;
        } while (identities[identityIndex]?.sessionId === identity.sessionId);
        continue;
      }
      if (step.outcome === "full") {
        if (step.at.done) identityIndex++;
        break;
      }
      if (step.outcome === "next") identityIndex++;
    }
    // Every candidate of a short final window is done: the search is complete.
    const drained = identityIndex >= identities.length && identities.length < 33;
    if (drained && (visited < SESSION_MESSAGE_SEARCH_WINDOW || lastSessionId === null)) {
      scanned = visitedBefore + visited;
      exhausted = true;
      break;
    }
    if (matches.length >= limit || interrupted) break;
    // The buffered candidates are done. A full candidate batch may leave later
    // candidates in this window: the next statement resumes after the last.
    if (drained && lastSessionId !== null && lastSequence !== null) {
      scanned = visitedBefore + visited;
      // Nothing else in this window contains the literal: resume after it.
      // A session that already gave its grouped hit stays skipped.
      if (!(position?.skipSession && position.sessionId === lastSessionId))
        position = {
          sessionId: lastSessionId,
          sequence: lastSequence,
          offset: 0,
          utf16Offset: 0,
          minimumMatchOffset: 0,
          matched: false,
          done: true,
        };
    }
    if (performance.now() - budgetStarted >= SEARCH_BUDGET_MS) break;
  }
  signal?.throwIfAborted();
  return {
    matches,
    hasMore: !exhausted,
    countIsExact: exhausted,
    scannedMessages: scanned,
    matchedMessageCount: state.matched,
    matchedOccurrenceCount: state.occurrences,
    nextCursor:
      exhausted || !position
        ? null
        : Buffer.from(
            JSON.stringify({
              version: 1,
              binding,
              position,
              scanned,
              matched: state.matched,
              occurrences: state.occurrences,
            }),
          ).toString("base64url"),
  };
}

type ScanState = {
  db: Database;
  workspaceId: string;
  query: string;
  grouped: boolean;
  /** Each message gives only its first occurrence (Find inside one chat). */
  firstHitPerMessage?: boolean;
  limit: number;
  pattern: RegExp;
  matches: SessionMessageSearchMatch[];
  /** Cumulative matched messages and occurrences of the traversal. */
  matched: number;
  occurrences: number;
  /** Message/scalar windows read by this request (at most 32). */
  slots: number;
};

/** A literal with at most this many index candidates in the workspace is
 * ranked exactly from them in one statement. Each candidate costs a row-
 * security check, so this stays small; more common literals walk chats. */
const SPARSE_CANDIDATE_LIMIT = 400;
/** Safety net for the probe; at SPARSE_CANDIDATE_LIMIT rows it needs far less. */
const PROBE_TIMEOUT_MS = 250;
/** An undecided traversal walks chats this long before probing the index:
 * common literals fill the page first and never pay for the probe. */
const WALK_BEFORE_PROBE_MS = 60;
/** Target time of one chunk statement; chunks are sized from measured time. */
const CHUNK_TARGET_MS = 100;
/** Target time of one chat-window statement. Row security checks every chat
 * a window reads, visible or not, so windows are key ranges sized from
 * measured time, never "the next N visible chats". */
const WINDOW_TARGET_MS = 40;
/** A window statement slower than this is cancelled and retried over a
 * sixteenth of its range (a sudden run of dense, hidden chats). */
const WINDOW_TIMEOUT_MS = 250;
/** The first window reads the rest of the workspace, cancelled after this:
 * one statement for a small or mostly visible workspace, and little time lost
 * where the searcher sees few chats. */
const FIRST_WINDOW_TIMEOUT_MS = 50;
/** After a cancelled first window: one hour of activity, or 1/4096 of the
 * session ids, growing at most fourfold per statement. */
const FIRST_TIME_SPAN = 3_600_000_000n;
const UUID_MAX = (1n << 128n) - 1n;
const FIRST_ID_SPAN = (UUID_MAX + 1n) / 4_096n;
/** No chat is active before this; a window reaching it reads the rest. */
const FLOOR_MICROS = BigInt(Date.parse("2000-01-01T00:00:00.000Z")) * 1_000n;
/** Window boundaries: the newest-first walk starts timed windows below this
 * key, and a boundary at a time covers every chat at that time. */
const TOP_KEY = "9999-12-31T23:59:59.999999Z";
const MAX_UUID = "ffffffff-ffff-ffff-ffff-ffffffffffff";
/** Longer start snapshots keep only their xmin (a superset of the changes). */
const SNAPSHOT_TEXT_LIMIT = 1_024;
const MESSAGE_TYPES = sql`('user.message', 'agent.message.completed')`;

function keyMicros(key: string): bigint {
  return BigInt(Date.parse(`${key.slice(0, 23)}Z`)) * 1_000n + BigInt(key.slice(23, 26));
}

function microsKey(micros: bigint): string {
  const time = new Date(Number(micros / 1_000n)).toISOString().slice(0, 23);
  return `${time}${String(micros % 1_000n).padStart(3, "0")}Z`;
}

const uuidValue = (id: string) => BigInt(`0x${id.replaceAll("-", "")}`);

function valueUuid(value: bigint): string {
  const hex = value.toString(16).padStart(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const maxBig = (a: bigint, b: bigint) => (a > b ? a : b);
const minBig = (a: bigint, b: bigint) => (a < b ? a : b);

type RecentKey = { key: string | null; sessionId: string };
type RecentHit = Identity & { definite: boolean };
/** The unexamined sequence range of a chat. `hi` (newest first) or `lo`
 * (oldest first) at the chat's open end is unbounded: the event count is only
 * a cost estimate, so a lagging count can never hide a message. */
type QueuedSession = RecentKey & { lo: number; hi: number; last: number };
const OPEN_END = 2_147_483_647;
type Candidates = { sessionIds: string[]; sequences: number[]; encoded: boolean[] };

/** Whether the trigram index can narrow this literal's pattern. pg_trgm needs
 * three consecutive letters or digits it can enumerate, and PostgreSQL's
 * regex engine enumerates only characters up to U+07FF for it: a position
 * whose case class has a higher member (the Kelvin sign in k, the Angstrom
 * sign in å, CJK) matches any character as far as the index knows. Without
 * such a run the index would return (nearly) every message. */
export function sessionMessageTrigramIndexable(query: string): boolean {
  if (sessionMessagePostgresPattern(query) === null) return false;
  let run = 0;
  for (const char of query) {
    const point = char.codePointAt(0)!;
    const members = sessionMessageCaseClasses().get(point) ?? [point];
    run = /[\p{L}\p{N}]/u.test(char) && members.every((member) => member <= 0x7ff) ? run + 1 : 0;
    if (run >= 3) return true;
  }
  return false;
}

/** Exact workspace search in chat order.
 *
 * Grouped `newest`, and `newest` with `recentSessions`, visit the most
 * recently active chats first and each chat's messages newest first. Other
 * requests keep their documented session id order, each occurrence once:
 * `oldest` ascending with messages oldest first, ungrouped `newest`
 * descending with messages newest first.
 *
 * A chat that becomes active while an activity-ordered search pages moves
 * ahead of the cursor. So the first page records its database snapshot, and
 * after the main pass a second pass visits, in session id order, every chat whose
 * activity changed since that snapshot (`activity_xid` is stamped with every
 * activity change). Every message that existed when the search started is
 * reached; a chat that changed mid-search may be visited twice, so once that
 * pass returns a hit the counts are no longer reported exact.
 *
 * Chats are read in windows: key ranges (activity time, or session id when
 * oldest first) sized from measured statement time, so a statement reads a
 * bounded part of the workspace however few of its chats the searcher may
 * see, and the cursor advances past windows that held none.
 *
 * Two exact strategies share one position, so a page can switch between them:
 * - walk: bounded chunks of chats in traversal order, read by primary-key
 *   range (at most one candidate per chat when grouped), sized from measured
 *   statement time. Cost follows the chats read, not how many messages match,
 *   so a common literal fills its page from the most recent chats at once.
 * - rank: when the trigram index holds at most SPARSE_CANDIDATE_LIMIT
 *   candidates in the workspace, one statement ranks them all by recency.
 * An undecided traversal walks first and probes the index only if the page is
 * still open after WALK_BEFORE_PROBE_MS; the cursor keeps the decision.
 */
async function scanRecentWorkspace(
  db: Database,
  workspaceId: string,
  request: SessionMessageSearchRequest,
  filters: SQL[],
  authorityIdentity: unknown,
  signal?: AbortSignal,
): Promise<SessionMessageSearchResponse> {
  const grouped = request.groupBy === "session";
  const newest = request.order === "newest";
  const recentLimit = newest ? (request.recentSessions ?? null) : null;
  // Ungrouped newest keeps its documented session id order (descending),
  // which never moves: no snapshot and no changed pass.
  const byActivity = newest && (grouped || recentLimit !== null);
  const binding = createHash("sha256")
    .update(
      JSON.stringify([
        "recent",
        workspaceId,
        authorityIdentity,
        request.query,
        request.archiveStatus ?? "active",
        grouped,
        newest ? "newest" : "oldest",
        recentLimit,
      ]),
    )
    .digest("hex");
  const indexable = sessionMessageTrigramIndexable(request.query);
  let start: RecentPosition | null = null;
  let scanned = 0;
  // With recentSessions the walk is bounded by those sessions, while the
  // index probe would read candidates from the whole workspace.
  const probes = indexable && recentLimit === null;
  let strategy: RecentCursor["strategy"] = probes ? "undecided" : "walk";
  let matchedBefore = 0;
  let occurrencesBefore = 0;
  let since: string | null = null;
  let phase: RecentCursor["phase"] = "main";
  let delta: bigint | null = null;
  let edge: RecentKey | null = null;
  let revisited = false;
  if (request.cursor) {
    try {
      const cursor = RecentCursor.parse(
        JSON.parse(Buffer.from(request.cursor, "base64url").toString("utf8")),
      );
      if (
        cursor.binding !== binding ||
        cursor.matched > cursor.scanned ||
        cursor.matched > cursor.occurrences ||
        (cursor.since === null) === byActivity ||
        (cursor.phase === "changed" && !byActivity) ||
        (cursor.edge !== null && recentLimit === null) ||
        (cursor.position === null && cursor.phase === "main") ||
        (cursor.position?.key != null && cursor.phase === "changed") ||
        (cursor.revisited && cursor.phase !== "changed")
      )
        throw new Error();
      start = cursor.position;
      scanned = cursor.scanned;
      matchedBefore = cursor.matched;
      occurrencesBefore = cursor.occurrences;
      since = cursor.since;
      phase = cursor.phase;
      delta = cursor.window === null ? null : BigInt(cursor.window);
      edge = cursor.edge;
      revisited = cursor.revisited;
      if (probes) strategy = cursor.strategy;
    } catch {
      throw new SessionMessageSearchCursorError();
    }
    if (!byActivity && start?.key != null) throw new SessionMessageSearchCursorError();
  } else if (byActivity) {
    const [snapshot] = await db.execute<{ text: string; xmin: string }>(sql`
      select pg_catalog.pg_current_snapshot()::text as text,
        pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot())::text as xmin`);
    since =
      snapshot!.text.length <= SNAPSHOT_TEXT_LIMIT
        ? snapshot!.text
        : `${snapshot!.xmin}:${snapshot!.xmin}:`;
  }
  const state = scanState(db, workspaceId, request, matchedBefore, occurrencesBefore);
  const started = performance.now();
  const elapsed = () => performance.now() - started;
  const startPhase = phase;
  // Hits counted before the changed pass began, while this request is in it.
  let changedFrom: number | null = phase === "changed" ? matchedBefore : null;
  let order = recencyOrder(newest, byActivity, phase === "changed" ? since : null);
  let position: RecentPosition | null = start;
  let exhausted = false;
  await setSearchPattern(db, request.query, false);

  /** Scans one candidate message from the current position. `next`: go on
   * with the chat's following candidate. `session`: the grouped hit, skip the
   * rest of the chat. `stop`: the page is full or the budget is spent. */
  const scanHit = async (hit: Identity, key: string | null) => {
    const current = position?.sessionId === hit.sessionId ? position.message : null;
    // A message resumed mid-text was counted by the request that started it.
    let fresh = !(current && !current.done && current.sequence === hit.sequence);
    let at = fresh ? freshMessage(hit.sequence) : current!;
    for (;;) {
      signal?.throwIfAborted();
      if (state.slots >= 32 || (state.slots > 0 && elapsed() >= SEARCH_BUDGET_MS))
        return "stop" as const;
      if (fresh) {
        scanned++;
        fresh = false;
      }
      const step = await scanCandidateWindow(state, hit, at);
      position = { key, sessionId: hit.sessionId, message: step.at };
      if (step.outcome === "grouped") {
        position = { key, sessionId: hit.sessionId, message: null };
        return "session" as const;
      }
      if (step.outcome === "full") return "stop" as const;
      if (step.outcome === "next") return "next" as const;
      at = step.at;
    }
  };

  let candidates: Candidates | null = null;
  // The walk's queue of chats, started lazily from the position it reaches.
  let queue: QueuedSession[] | null = null;
  let windowFrom: RecentKey | null = null;
  let walkDone = false;
  let resumedSession: string | undefined;
  const perHit = grouped ? 1 : 33;
  let span = grouped ? 4_096 : 1_024;
  /** Ends the current pass: a newest-first search goes on with the chats
   * changed since it started; otherwise the traversal is exhausted. */
  const finishPass = () => {
    if (byActivity && phase === "main") {
      phase = "changed";
      changedFrom = state.matched;
      order = recencyOrder(newest, byActivity, since);
      position = null;
      queue = null;
      windowFrom = null;
      walkDone = false;
      resumedSession = undefined;
      delta = null;
      return false;
    }
    exhausted = true;
    return true;
  };
  /** The visible chats of the next window after `from`, and where the
   * following window starts (null: none follows). */
  const chatWindow = async (from: RecentKey | null, limit: number) => {
    const k = schema.sessionEventCursors;
    // With recentSessions, nothing past the edge. A recent chat that changed
    // since the search started is now at least as recent as it was, so the
    // changed pass keeps the chats at or above the edge's time.
    const within = !edge
      ? sql`true`
      : phase === "main"
        ? sql`not ${afterSql(order, edge)}`
        : edge.key === null
          ? sql`true`
          : sql`${k.activityAt} >= ${edge.key}::timestamptz`;
    const read = (tx: Database, bound?: SQL) =>
      recentSessions(tx, workspaceId, filters, order, {
        after: from,
        exclude: resumedSession,
        bound: bound ? sql`${bound} and ${within}` : within,
        limit,
      });
    const next = (rows: Awaited<ReturnType<typeof read>>) => {
      const tail = rows.at(-1)!;
      return { key: tail.key, sessionId: tail.sessionId };
    };
    // Chats without an activity time (none since migration 1878) have no
    // range to bound.
    if (order.mode === "newest" && from?.key == null) {
      const rows = await read(db, sql`${k.activityAt} is null`);
      if (rows.length >= limit) return { rows, next: next(rows) };
      return {
        rows,
        next: edge?.key !== null ? { key: TOP_KEY, sessionId: MAX_UUID } : null,
      };
    }
    // Activity time descending (newest), or session id descending (the
    // changed pass, whose set can be large when a cursor resumes long after
    // the search started, or ungrouped newest) or ascending (oldest).
    const byTime = order.mode === "newest";
    const descending = order.mode !== "oldest";
    const top = byTime
      ? minBig(keyMicros(from!.key!), BigInt(Date.now()) * 1_000n)
      : from
        ? uuidValue(from.sessionId)
        : descending
          ? UUID_MAX + 1n
          : -1n;
    for (;;) {
      signal?.throwIfAborted();
      // No range yet (null) reads the rest of the workspace, as does a range
      // past the first or last possible key.
      const range = delta;
      const far = range === null ? null : descending ? top - range : top + range;
      const bounded =
        far !== null && (byTime ? far > FLOOR_MICROS : descending ? far > 0n : far < UUID_MAX);
      const bound = !bounded
        ? undefined
        : byTime
          ? sql`${k.activityAt} > ${microsKey(far!)}::timestamptz`
          : descending
            ? sql`${k.sessionId} >= ${valueUuid(far!)}::uuid`
            : sql`chat.id <= ${valueUuid(far!)}::uuid`;
      const statementStarted = performance.now();
      const rows =
        range !== null && range <= 1n
          ? await read(db, bound)
          : await withStatementTimeout(
              db,
              range === null
                ? FIRST_WINDOW_TIMEOUT_MS
                : Math.max(50, Math.min(WINDOW_TIMEOUT_MS, SEARCH_BUDGET_MS - elapsed())),
              (tx) => read(tx, bound),
            );
      if (!rows) {
        delta =
          range === null ? (byTime ? FIRST_TIME_SPAN : FIRST_ID_SPAN) : maxBig(1n, range / 16n);
        continue;
      }
      const full = rows.length >= limit;
      if (!bounded && !full) return { rows, next: null };
      const took = Math.max(1, performance.now() - statementStarted);
      const covered = !full
        ? range!
        : byTime
          ? top - keyMicros(rows.at(-1)!.key!)
          : descending
            ? top - uuidValue(rows.at(-1)!.sessionId)
            : uuidValue(rows.at(-1)!.sessionId) - top;
      const factor = Math.min(4, Math.max(0.125, WINDOW_TARGET_MS / took));
      delta = maxBig(1n, (maxBig(1n, covered) * BigInt(Math.round(factor * 1_024))) / 1_024n);
      if (full) return { rows, next: next(rows) };
      // The range reached the edge: nothing after it is searched.
      if (byTime && edge?.key != null && far! < keyMicros(edge.key)) return { rows, next: null };
      return {
        rows,
        next: byTime
          ? { key: microsKey(far!), sessionId: MAX_UUID }
          : { key: null, sessionId: valueUuid(far!) },
      };
    }
  };

  search: for (;;) {
    if (recentLimit !== null && phase === "main" && !request.cursor && !queue) {
      // The first page fixes which sessions are recent: the walk queues them
      // all, and ranking stops at the last one (the edge). Where the searcher
      // sees few of the workspace's chats, finding them all could take long:
      // past half the budget the set ends at the chats found so far.
      const rows: Awaited<ReturnType<typeof recentSessions>> = [];
      let from: RecentKey | null = null;
      let reached: RecentKey | null = null;
      for (;;) {
        const window = await chatWindow(from, Math.min(4_096, recentLimit - rows.length));
        rows.push(...window.rows);
        if (rows.length >= recentLimit || !window.next) break;
        if (elapsed() >= SEARCH_BUDGET_MS / 2) {
          reached = window.next;
          break;
        }
        from = window.next;
      }
      const last = rows.length >= recentLimit ? rows[recentLimit - 1]! : null;
      edge = last ? { key: last.key, sessionId: last.sessionId } : reached;
      queue = rows.map((row) => ({
        key: row.key,
        sessionId: row.sessionId,
        lo: 1,
        hi: OPEN_END,
        last: row.last,
      }));
      walkDone = true;
    }
    signal?.throwIfAborted();
    // Every page advances: the budget ends a request only after progress.
    if (
      state.matches.length >= state.limit ||
      ((position !== start || phase !== startPhase) && elapsed() >= SEARCH_BUDGET_MS)
    )
      break;
    if (strategy === "rank" || (strategy === "undecided" && elapsed() >= WALK_BEFORE_PROBE_MS)) {
      if (!candidates) {
        candidates = await probeCandidates(db, workspaceId);
        if (!candidates) {
          strategy = "walk";
          continue;
        }
        strategy = "rank";
      }
      // Rank: every candidate is known; take them by recency, 33 at a time.
      const hits = await rankCandidates(db, workspaceId, filters, {
        candidates,
        position,
        newest,
        grouped,
        order,
        edge,
      });
      let skip: string | null = null;
      for (const hit of hits) {
        if (hit.sessionId === skip) continue;
        const outcome = await scanHit(hit, hit.key);
        if (outcome === "stop") break search;
        if (outcome === "session") skip = hit.sessionId;
      }
      if (hits.length < 33) {
        if (finishPass()) break;
        continue;
      }
      continue;
    }
    // Walk.
    if (!queue) {
      queue = [];
      windowFrom = position && { key: position.key, sessionId: position.sessionId };
      if (position?.message) {
        resumedSession = position.sessionId;
        const [resumed] = await recentSessions(db, workspaceId, filters, order, {
          only: position.sessionId,
          limit: 1,
        });
        if (resumed) {
          const through =
            position.message.sequence + (position.message.done ? (newest ? -1 : 1) : 0);
          queue.push({
            key: position.key,
            sessionId: position.sessionId,
            lo: newest ? 1 : through,
            hi: newest ? through : OPEN_END,
            last: resumed.last,
          });
        } else position = { ...position, message: null };
      }
    }
    if (queue.length === 0) {
      if (walkDone) {
        if (finishPass()) break;
        continue;
      }
      const window = await chatWindow(
        windowFrom,
        Math.min(4_096, Math.max(64, Math.ceil(span / 8))),
      );
      for (const row of window.rows)
        queue.push({ key: row.key, sessionId: row.sessionId, lo: 1, hi: OPEN_END, last: row.last });
      windowFrom = window.next;
      walkDone = window.next === null;
      // A window without visible chats still moves the position past it.
      if (window.rows.length === 0 && window.next) position = { ...window.next, message: null };
      continue;
    }
    // The next chunk: whole chats in order until the span, the last one
    // possibly cut (the rest follows in the next chunk).
    const ranges: QueuedSession[] = [];
    let room = span;
    for (const item of queue) {
      if (ranges.length >= 4_096 || room <= 0) break;
      const top = item.hi === OPEN_END ? Math.max(item.last, item.lo) : item.hi;
      const size = Math.max(1, top - item.lo + 1);
      if (size <= room) {
        ranges.push({ ...item });
        room -= size;
        continue;
      }
      ranges.push(newest ? { ...item, lo: top - room + 1 } : { ...item, hi: item.lo + room - 1 });
      break;
    }
    const used = span - Math.max(0, room);
    const statementStarted = performance.now();
    const rows = await walkChunk(db, workspaceId, { ranges, newest, perHit });
    const took = Math.max(1, performance.now() - statementStarted);
    // Size the next chunk for the target time (or what is left of the
    // budget), growing at most fourfold per step.
    const target = Math.max(
      10,
      Math.min(
        CHUNK_TARGET_MS,
        SEARCH_BUDGET_MS - elapsed(),
        strategy === "undecided" ? WALK_BEFORE_PROBE_MS : CHUNK_TARGET_MS,
      ),
    );
    span = Math.round(Math.min(65_536, Math.max(256, Math.min(used * 4, (used * target) / took))));
    const cut = rows.length >= 33 ? rows.at(-1)!.ord : Number.POSITIVE_INFINITY;
    for (const [index, range] of ranges.entries()) {
      const ord = index + 1;
      if (ord > cut) break;
      const item = queue[0]!;
      const hits = rows.filter((row) => row.ord === ord);
      let sessionDone = false;
      for (const hit of hits) {
        const outcome = await scanHit(hit, item.key);
        if (outcome === "stop") break search;
        if (outcome === "session") {
          sessionDone = true;
          break;
        }
      }
      if (sessionDone) {
        queue.shift();
        continue;
      }
      if (hits.length >= perHit || ord === cut) {
        // Later candidates of this range were not read: resume after the
        // last one in the next chunk.
        const last = hits.at(-1)!.sequence;
        if (newest) item.hi = last - 1;
        else item.lo = last + 1;
        if (item.hi < item.lo) {
          queue.shift();
          position = { key: item.key, sessionId: item.sessionId, message: null };
        }
        break;
      }
      // Every message of the range was checked.
      if (newest) item.hi = range.lo - 1;
      else item.lo = range.hi + 1;
      if (item.hi < item.lo) {
        queue.shift();
        position = { key: item.key, sessionId: item.sessionId, message: null };
      } else
        position = {
          key: item.key,
          sessionId: item.sessionId,
          message: { ...freshMessage(newest ? range.lo : range.hi), done: true },
        };
    }
  }
  signal?.throwIfAborted();
  revisited ||= changedFrom !== null && state.matched > changedFrom;
  return {
    matches: state.matches,
    hasMore: !exhausted,
    countIsExact: exhausted && !revisited,
    scannedMessages: scanned,
    matchedMessageCount: state.matched,
    matchedOccurrenceCount: state.occurrences,
    nextCursor: exhausted
      ? null
      : Buffer.from(
          JSON.stringify({
            version: 2,
            binding,
            position,
            scanned,
            matched: state.matched,
            occurrences: state.occurrences,
            strategy,
            since,
            phase,
            window: delta === null ? null : delta.toString(),
            edge,
            revisited,
          } satisfies RecentCursor),
        ).toString("base64url"),
  };
}

type RecencyOrder = {
  /** `newest`: activity time; `descending`: session id descending (every
   * chat, or the chats changed since the search started); `oldest`: session
   * id ascending. */
  mode: "newest" | "descending" | "oldest";
  newest: boolean;
  /** The chat's sort time as cursor text (UTC, microseconds); null when
   * chats are ordered by session id alone. */
  keyText: SQL;
  key: SQL;
  sessionOrder: SQL;
  /** Which chats the pass visits (the changed set, or all). */
  scope: SQL;
};

export function recencyOrder(
  newest: boolean,
  byActivity: boolean,
  changedSince: string | null,
): RecencyOrder {
  const k = schema.sessionEventCursors;
  const s = schema.sessions;
  if (!newest)
    // The documented stable order: session id ascending
    // (sessions_workspace_id_idx).
    return {
      mode: "oldest",
      newest,
      key: sql`null::timestamptz`,
      keyText: sql`null::text`,
      sessionOrder: sql`${s.id} asc`,
      scope: sql`true`,
    };
  if (changedSince !== null || !byActivity)
    // Every chat (session_event_cursors_workspace_session_idx), or the
    // changed pass: membership only grows (xids increase) and a chat's place
    // never moves, so it reaches every chat that changed before it got there.
    return {
      mode: "descending",
      newest,
      key: sql`null::timestamptz`,
      keyText: sql`null::text`,
      sessionOrder: sql`${k.sessionId} desc`,
      scope:
        changedSince === null
          ? sql`true`
          : sql`${k.activityXid} >= pg_catalog.pg_snapshot_xmin(${changedSince}::pg_snapshot)
        and not pg_catalog.pg_visible_in_snapshot(${k.activityXid}, ${changedSince}::pg_snapshot)`,
    };
  const key = sql`${k.activityAt}`;
  return {
    mode: "newest",
    newest,
    key,
    keyText: sql`to_char(${key} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    // Matches session_event_cursors_workspace_activity_at_idx.
    sessionOrder: sql`${k.activityAt} desc nulls first, ${k.sessionId} desc`,
    scope: sql`true`,
  };
}

/** Chats strictly after `from` in traversal order (never null). */
function afterSql(order: RecencyOrder, from: RecentKey): SQL {
  const k = schema.sessionEventCursors;
  const s = schema.sessions;
  if (order.mode === "oldest") return sql`${s.id} > ${from.sessionId}::uuid`;
  if (order.mode === "descending") return sql`${k.sessionId} < ${from.sessionId}::uuid`;
  // Newest first puts chats without an activity time first.
  // The redundant `<=` is the index bound: the OR alone is only a filter, so
  // each window would read the workspace from its newest chat down.
  return from.key === null
    ? sql`(${k.activityAt} is not null or ${k.sessionId} < ${from.sessionId}::uuid)`
    : sql`(${k.activityAt} is not null and ${k.activityAt} <= ${from.key}::timestamptz
        and (${k.activityAt} < ${from.key}::timestamptz
        or (${k.activityAt} = ${from.key}::timestamptz and ${k.sessionId} < ${from.sessionId}::uuid)))`;
}

/** The chat `id` as one `sessions` row when it passes the list filters. Inside
 * a one-row lookup each filter (archived root, Slack privacy, scope) is an
 * index probe for this chat: in the outer query the planner may turn one into
 * a scan of every session in the workspace. */
function filteredSession(workspaceId: string, id: SQL, filters: SQL[]): SQL {
  return sql`lateral (select * from ${schema.sessions}
    where ${and(eq(schema.sessions.workspaceId, workspaceId), sql`${schema.sessions.id} = ${id}`, ...filters)}
    limit 1) as ${schema.sessions}`;
}

/** Visible chats in traversal order with their event count. `bound` limits
 * the key range the statement may read. */
async function recentSessions(
  db: Database,
  workspaceId: string,
  filters: SQL[],
  order: RecencyOrder,
  options: {
    after?: RecentKey | null;
    exclude?: string | undefined;
    only?: string;
    bound?: SQL | undefined;
    limit: number;
  },
) {
  const k = schema.sessionEventCursors;
  // Drive from the ordered index and qualify each chat against the live
  // session (list filters included) through a one-row lateral lookup, as the
  // session list does: an ordinary join lets the planner read and sort the
  // whole workspace, even when it needs only the next few hundred chats.
  const session = filteredSession(workspaceId, sql`chat.id`, filters);
  const rows =
    order.mode !== "oldest"
      ? await db.execute<{ sessionId: string; key: string | null; last: number }>(sql`
      select ${k.sessionId} as "sessionId", ${order.keyText} as key, ${k.lastSequence} as last
      from ${k}
      cross join lateral (select ${k.sessionId} as id) chat
      cross join ${session}
      where ${and(
        eq(k.workspaceId, workspaceId),
        order.scope,
        options.after ? afterSql(order, options.after) : sql`true`,
        options.bound ?? sql`true`,
        options.exclude ? sql`${k.sessionId} <> ${options.exclude}::uuid` : sql`true`,
        options.only ? sql`${k.sessionId} = ${options.only}::uuid` : sql`true`,
      )}
      order by ${order.sessionOrder}
      limit ${options.limit}
    `)
      : await db.execute<{ sessionId: string; key: string | null; last: number }>(sql`
      select chat.id as "sessionId", null::text as key,
        coalesce((select ${k.lastSequence} from ${k}
          where ${k.workspaceId} = ${workspaceId} and ${k.sessionId} = chat.id), 0) as last
      from ${schema.sessions} chat
      cross join ${session}
      where ${and(
        sql`chat.workspace_id = ${workspaceId}`,
        options.after ? sql`chat.id > ${options.after.sessionId}::uuid` : sql`true`,
        options.bound ?? sql`true`,
        options.exclude ? sql`chat.id <> ${options.exclude}::uuid` : sql`true`,
        options.only ? sql`chat.id = ${options.only}::uuid` : sql`true`,
      )}
      order by chat.id asc
      limit ${options.limit}
    `);
  return [...rows];
}

/** Message rows that count as candidates: canonical, current text messages.
 * References the unaliased session_events row. */
function validMessageSql(workspaceId: string): SQL {
  const e = schema.sessionEvents;
  // Correlate the exact durable message identity, not turn status or latest
  // model context (see scanInKeyOrder): the latest full completion for a
  // provider message wins, and the id-less final settlement copy is
  // suppressed against its earlier complete text.
  return sql`${e.type} in ${MESSAGE_TYPES}
    and (${e.turnAssociation} is null or ${e.turnAssociation} = 'current')
    and ${e.duplicateOfEventId} is null
    and jsonb_typeof(${e.payload}->'text') = 'string'
    and ${excludeUnclaimedHumanPromptEventFilter(workspaceId)}
    and (${e.type} <> 'agent.message.completed' or not exists (
      select 1 from ${schema.sessionEvents} other_message
      where other_message.workspace_id = ${workspaceId} and other_message.session_id = ${e.sessionId}
        and other_message.turn_id = ${e.turnId}
        and other_message.type = 'agent.message.completed' and other_message.duplicate_of_event_id is null
        and (other_message.turn_association is null or other_message.turn_association = 'current')
        and jsonb_typeof(other_message.payload->'text') = 'string'
        and ((jsonb_typeof(${e.payload}->'messageId') = 'string'
            and other_message.sequence > ${e.sequence}
            and other_message.payload->'messageId' = ${e.payload}->'messageId'
            and (other_message.payload_codec_version is not distinct from ${e.payloadCodecVersion}
              or left(${e.payload}->>'messageId', ${LOSSLESS_JSON_STRING_PREFIX.length}) <> ${LOSSLESS_JSON_STRING_PREFIX}))
          or (coalesce(${e.payload}->>'messageId', '') = ''
            and other_message.sequence < ${e.sequence}
            and other_message.payload->'text' = ${e.payload}->'text'
            and (other_message.payload_codec_version is not distinct from ${e.payloadCodecVersion}
              or left(${e.payload}->>'text', ${LOSSLESS_JSON_STRING_PREFIX.length}) <> ${LOSSLESS_JSON_STRING_PREFIX})))))`;
}

/** The display columns of a chosen hit, read only for the final rows. */
const HIT_COLUMNS = sql`hit_event.turn_id as "turnId", hit_event.type as type,
  case when octet_length(hit_session.title) <= 2048 then hit_session.title else null end as "sessionTitle",
  case when octet_length((hit_event.payload->'messageId')::text) <= 2048 then hit_event.payload->'messageId' else null end as "messageId",
  hit_event.payload_codec_version as codec,
  case when octet_length(hit_event.payload->>'text') <= 8192 then hit_event.payload->'text' else null end as "smallText"`;

/** All of the workspace's index candidates for the transaction's literal
 * (text the trigram index cannot rule out, plus encoded text), or null when
 * there are more than one ranking reads or the index cannot answer quickly. */
async function probeCandidates(db: Database, workspaceId: string): Promise<Candidates | null> {
  const c = schema.sessionMessageSearchTexts;
  const list = await withStatementTimeout(db, PROBE_TIMEOUT_MS, async (tx) => {
    // The one statement that needs the trigram index (see setSearchPattern).
    // A timed-out probe rolls this back with its savepoint.
    await tx.execute(sql`select pg_catalog.set_config('enable_bitmapscan', 'on', true)`);
    const rows = await tx.execute<{ sessionId: string; sequence: number; encoded: boolean }>(sql`
      select ${c.sessionId} as "sessionId", ${c.sequence} as sequence, ${c.encoded} as encoded
      from ${c}
      where ${c.workspaceId} = ${workspaceId}
      limit ${SPARSE_CANDIDATE_LIMIT + 1}
    `);
    await tx.execute(sql`select pg_catalog.set_config('enable_bitmapscan', 'off', true)`);
    return [...rows];
  });
  if (!list || list.length > SPARSE_CANDIDATE_LIMIT) return null;
  return {
    sessionIds: list.map((row) => row.sessionId),
    sequences: list.map((row) => row.sequence),
    encoded: list.map((row) => row.encoded),
  };
}

/** Runs `run` under a shorter statement timeout; null when it timed out. */
async function withStatementTimeout<T>(
  db: Database,
  timeoutMs: number,
  run: (tx: Database) => Promise<T>,
): Promise<T | null> {
  try {
    return await db.transaction(async (tx) => {
      // A savepoint: a timed-out statement rolls back to it (and so restores
      // the request's timeout); a finished one restores it explicitly,
      // because a released savepoint keeps transaction-local settings.
      const [previous] = await tx.execute<{ timeout: string }>(sql`
        select pg_catalog.current_setting('statement_timeout') as timeout,
          pg_catalog.set_config('statement_timeout', ${String(Math.round(timeoutMs))}, true)`);
      const result = await run(tx as unknown as Database);
      await tx.execute(
        sql`select pg_catalog.set_config('statement_timeout', ${previous!.timeout}, true)`,
      );
      return result;
    });
  } catch (error) {
    if (isStatementTimeout(error)) return null;
    throw error;
  }
}

function isStatementTimeout(error: unknown): boolean {
  for (let cause = error; cause && typeof cause === "object";) {
    if ((cause as { code?: unknown }).code === "57014") return true;
    cause = (cause as { cause?: unknown }).cause;
  }
  return false;
}

/** The next (at most 33) known candidates after `position` in traversal
 * order. Grouped, each chat contributes candidates only up to its first
 * certain hit. The chat in progress keeps the time the cursor recorded. */
async function rankCandidates(
  db: Database,
  workspaceId: string,
  filters: SQL[],
  input: RankCandidatesInput,
): Promise<Array<RecentHit & { key: string | null }>> {
  if (input.candidates.sessionIds.length === 0) return [];
  return [
    ...(await db.execute<RecentHit & { key: string | null }>(
      rankCandidatesSql(workspaceId, filters, input),
    )),
  ];
}

export type RankCandidatesInput = {
  candidates: Candidates;
  position: RecentPosition | null;
  newest: boolean;
  grouped: boolean;
  order: RecencyOrder;
  /** With recentSessions: nothing after this session. */
  edge: RecentKey | null;
};

/** rankCandidates' statement; exported for its plan test. */
export function rankCandidatesSql(
  workspaceId: string,
  filters: SQL[],
  input: RankCandidatesInput,
): SQL {
  const { position, newest, grouped, order, edge } = input;
  const k = schema.sessionEventCursors;
  const s = schema.sessions;
  const e = schema.sessionEvents;
  const direction = sql.raw(newest ? "desc" : "asc");
  const inProgress = position?.message ? position : null;
  const keyText = inProgress
    ? sql`case when candidate.session_id = ${inProgress.sessionId}::uuid then ${inProgress.key}::text else ${order.keyText} end`
    : order.keyText;
  const sortKey = inProgress
    ? sql`case when candidate.session_id = ${inProgress.sessionId}::uuid then ${inProgress.key}::timestamptz else ${order.key} end`
    : order.key;
  const nulls = sql.raw(newest ? "nulls first" : "nulls last");
  const boundary = !position
    ? sql`true`
    : inProgress
      ? sql`(candidate.session_id = ${inProgress.sessionId}::uuid and candidate.sequence ${sql.raw(
          (newest ? "<" : ">") + (inProgress.message!.done ? "" : "="),
        )} ${inProgress.message!.sequence}::int
          or candidate.session_id <> ${inProgress.sessionId}::uuid and ${afterSql(order, position)})`
      : afterSql(order, position);
  // The display joins below read only the chosen rows. A materialized CTE
  // chooses them once: as a plain subquery under its one-row estimate the
  // planner may drive a nested loop from the display tables and rescan it
  // once per event or chat of the workspace.
  return sql`
    with ranked as materialized (
      select ordered.* from (
        select candidate.session_id as "sessionId", candidate.sequence as sequence,
          ${e.id} as "eventId", not candidate.encoded as definite,
          ${keyText} as key, ${sortKey} as sort_key${
            grouped
              ? sql`, (count(*) filter (where not candidate.encoded) over (partition by candidate.session_id
                  order by candidate.sequence ${direction} rows between unbounded preceding and 1 preceding))::int as earlier`
              : sql``
          }
        from unnest(${`{${input.candidates.sessionIds.join(",")}}`}::uuid[],
          ${`{${input.candidates.sequences.join(",")}}`}::int[],
          ${`{${input.candidates.encoded.map((value) => (value ? "t" : "f")).join(",")}}`}::boolean[])
          as candidate(session_id, sequence, encoded)
        -- Each lookup is a one-row lateral the candidate list drives. As
        -- plain joins a generic plan could read every event (and cursor) of
        -- the workspace and rescan the candidates for each.
        cross join lateral (select * from ${k}
          where ${k.workspaceId} = ${workspaceId} and ${k.sessionId} = candidate.session_id
          limit 1) as ${k}
        cross join ${filteredSession(workspaceId, sql`candidate.session_id`, filters)}
        cross join lateral (select * from ${e}
          where ${e.workspaceId} = ${workspaceId}
            and ${e.sessionId} = candidate.session_id and ${e.sequence} = candidate.sequence
            and ${validMessageSql(workspaceId)}
          limit 1) as ${e}
        where ${and(order.scope, boundary, edge ? sql`not ${afterSql(order, edge)}` : sql`true`)}
      ) ordered
      where ${grouped ? sql`ordered.earlier = 0` : sql`true`}
      order by ordered.sort_key ${direction} ${nulls}, ordered."sessionId" ${direction}, ordered.sequence ${direction}
      limit 33
    )
    select ranked.*, ${HIT_COLUMNS}
    from ranked
    inner join ${e} hit_event on hit_event.workspace_id = ${workspaceId} and hit_event.id = ranked."eventId"
    inner join ${s} hit_session on hit_session.workspace_id = ${workspaceId} and hit_session.id = ranked."sessionId"
    order by ranked.sort_key ${direction} ${nulls}, ranked."sessionId" ${direction}, ranked.sequence ${direction}
  `;
}

/** For each range in order, its first `perHit` candidates in traversal
 * order (primary-key range scans of the search texts), at most 33 in all.
 * Every range's chat passed the list filters in this request (its window or
 * the resume lookup); row security still applies to every row read. */
async function walkChunk(
  db: Database,
  workspaceId: string,
  input: WalkChunkInput,
): Promise<Array<RecentHit & { ord: number }>> {
  return [...(await db.execute<RecentHit & { ord: number }>(walkChunkSql(workspaceId, input)))];
}

export type WalkChunkInput = {
  ranges: Pick<QueuedSession, "sessionId" | "lo" | "hi">[];
  newest: boolean;
  perHit: number;
};

/** walkChunk's statement; exported for its plan test. */
export function walkChunkSql(workspaceId: string, input: WalkChunkInput): SQL {
  const { ranges, newest, perHit } = input;
  const c = schema.sessionMessageSearchTexts;
  const e = schema.sessionEvents;
  const direction = sql.raw(newest ? "desc" : "asc");
  // Chosen once, then joined to its display rows (see rankCandidates). As a
  // plain subquery a generic plan rescanned it once per event of the
  // workspace, detoasting and pattern-testing each long text that many times.
  return sql`
    with chosen as materialized (
      select chunk.ord::int as ord, hit.*
      from unnest(${`{${ranges.map((range) => range.sessionId).join(",")}}`}::uuid[],
        ${`{${ranges.map((range) => range.lo).join(",")}}`}::int[],
        ${`{${ranges.map((range) => range.hi).join(",")}}`}::int[])
        with ordinality as chunk(session_id, lo, hi, ord)
      cross join lateral (
        select ${c.sessionId} as "sessionId", ${c.sequence} as sequence,
          ${e.id} as "eventId", not ${c.encoded} as definite
        from ${c}
        inner join ${e} on ${e.workspaceId} = ${c.workspaceId}
          and ${e.sessionId} = ${c.sessionId} and ${e.sequence} = ${c.sequence}
        where ${c.workspaceId} = ${workspaceId} and ${c.sessionId} = chunk.session_id
          and ${c.sequence} between chunk.lo and chunk.hi
          and ${e.workspaceId} = ${workspaceId}
          and ${validMessageSql(workspaceId)}
        order by ${c.sequence} ${direction}
        limit ${perHit}
      ) hit
      order by chunk.ord, hit.sequence ${direction}
      limit 33
    )
    select chosen.*, ${HIT_COLUMNS}
    from chosen
    inner join ${e} hit_event on hit_event.workspace_id = ${workspaceId} and hit_event.id = chosen."eventId"
    inner join ${schema.sessions} hit_session on hit_session.workspace_id = ${workspaceId} and hit_session.id = chosen."sessionId"
    order by chosen.ord, chosen.sequence ${direction}
  `;
}

function scanState(
  db: Database,
  workspaceId: string,
  request: SessionMessageSearchRequest,
  matched: number,
  occurrences: number,
): ScanState {
  return {
    db,
    workspaceId,
    query: request.query,
    grouped: request.groupBy === "session",
    limit: request.limit ?? 20,
    pattern: new RegExp(sessionMessageLiteralPattern(request.query), "giu"),
    matches: [],
    matched,
    occurrences,
    slots: 0,
  };
}

function freshMessage(sequence: number): MessageAt {
  return {
    sequence,
    offset: 0,
    utf16Offset: 0,
    minimumMatchOffset: 0,
    matched: false,
    done: false,
  };
}

/** Reads one bounded window of a candidate message from `at` and records its
 * occurrences. `next`: the message is finished. `again`: more of it remains.
 * `full`: the page filled (`at.done` says whether the message also ended).
 * `grouped`: a grouped search found the session's hit. */
async function scanCandidateWindow(
  state: ScanState,
  identity: Identity,
  at: MessageAt,
): Promise<{ at: MessageAt; outcome: "next" | "again" | "full" | "grouped" }> {
  const offset = at.offset;
  const utf16Offset = at.utf16Offset;
  const smallText = fromPostgresLosslessJson(identity.smallText, identity.codec);
  // Amortize full-source detoasting/codec validation over adjacent windows,
  // not a larger request budget. A four-window read consumes four of the
  // original 32 slots, even if a match/short source ends it early.
  const scalarWindows = typeof smallText === "string" ? 1 : Math.min(4, 32 - state.slots);
  const slice =
    typeof smallText === "string"
      ? {
          offset: 0,
          total: smallText.length,
          unit: "utf16" as const,
          text: smallText,
          omitted: false,
        }
      : await readSessionMessageSliceInScope(
          state.db,
          state.workspaceId,
          identity.sessionId,
          {
            id: identity.eventId,
            sequence: identity.sequence,
            type: identity.type,
            turnId: identity.turnId,
            turnAssociation: null,
            duplicateOfEventId: null,
          },
          offset,
          scalarWindows,
        );
  state.slots += scalarWindows;
  // Deletion/visibility changes never turn into a fabricated message.
  if (!slice || slice.omitted) return { at: { ...at, done: true }, outcome: "next" };
  const { pattern, matches } = state;
  pattern.lastIndex = Math.max(0, at.minimumMatchOffset - utf16Offset);
  let found: RegExpExecArray | null;
  const messageId = fromPostgresLosslessJson(identity.messageId, identity.codec);
  while (matches.length < state.limit && (found = pattern.exec(slice.text))) {
    matches.push({
      sessionId: identity.sessionId,
      sessionTitle: identity.sessionTitle,
      eventId: identity.eventId,
      sequence: identity.sequence,
      turnId: identity.turnId,
      role: identity.type === "user.message" ? "user" : "assistant",
      messageId: typeof messageId === "string" ? messageId : null,
      messageMatchOffset: utf16Offset + found.index,
      snippet: sessionMessageSearchSnippet(slice.text, found.index, found[0].length),
    });
    if (!at.matched) state.matched++;
    state.occurrences++;
    at = {
      ...at,
      matched: true,
      minimumMatchOffset: utf16Offset + found.index + found[0].length,
    };
    if (state.grouped) return { at: { ...at, done: true }, outcome: "grouped" };
    if (state.firstHitPerMessage)
      return {
        at: { ...at, done: true },
        outcome: matches.length >= state.limit ? "full" : "next",
      };
  }
  const units = slice.unit === "utf16" ? slice.text.length : Array.from(slice.text).length;
  if (matches.length >= state.limit) {
    if (offset + units >= slice.total && at.minimumMatchOffset >= utf16Offset + slice.text.length)
      at = { ...at, done: true };
    return { at, outcome: "full" };
  }
  if (offset + units >= slice.total) return { at: { ...at, done: true }, outcome: "next" };
  // Overlap enough complete scalars for every literal crossing a window.
  // Retain additional preceding snippet context; resume offset is absolute
  // UTF-16 so supplementary characters and lossless code units cannot drift.
  const overlap = state.query.length * 2 + 122;
  let advance = Math.max(1, units - overlap);
  let prefix =
    slice.unit === "utf16"
      ? slice.text.slice(0, advance)
      : Array.from(slice.text).slice(0, advance).join("");
  if (slice.unit === "utf16" && /[\uD800-\uDBFF]/.test(prefix.at(-1)!)) {
    advance--;
    prefix = prefix.slice(0, -1);
  }
  return {
    at: {
      ...at,
      offset: offset + advance,
      utf16Offset: utf16Offset + prefix.length,
      minimumMatchOffset: Math.max(at.minimumMatchOffset, utf16Offset + prefix.length),
      done: false,
    },
    outcome: "again",
  };
}
