import { McpPersonalConnectionDelegations, ReasoningEffort } from "@opengeni/contracts";
import { NO_REPLY_SENTINEL } from "@opengeni/contracts/no-reply";
import {
  parseAcceptedMcpAccountBindings,
  parseConnectionAccountIntent,
} from "./mcp-account-bindings";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  notInArray,
  or,
  sql,
} from "drizzle-orm";

import type { Database, SessionActivityDatabase } from "./database";
import {
  readTurnAppActionGrant,
  recordTurnAppActionGrant,
  type TurnAppActionGrant,
} from "./session-admin-access";
import { fromPostgresLosslessJson, fromPostgresLosslessText } from "./lossless-json";
import * as schema from "./schema";
import { callConnectionAccounts } from "./sessions/own-messages";
import { submitHumanPromptInTransaction } from "./session-queue-commands/submit-prompt";
import { deterministicUuid } from "./deterministic-uuid";

export const SESSION_REALTIME_CONTEXT_MAX_BYTES = 65_536;
export const SESSION_REALTIME_TAIL_SOURCE = "transcript_tail_flush";
/**
 * The hand-off's own instruction, written once into the new turn's input
 * (never re-rendered, so changing it only affects later calls). The voice
 * assistant answers the person live; its replies in the tail were already
 * heard. The turn is there so nothing the voice left undone is lost and so
 * the call is part of the chat's history, not to answer again: when nothing
 * is left, the agent ends with the no-reply token and the chat shows nothing.
 */
export const SESSION_REALTIME_TAIL_INSTRUCTION = `The user just ended the realtime voice session but remains reachable by text. Ending voice changes only the communication mode; it does not stop, pause, or complete existing work. The transcript below is the end of the call that was not passed to you during it: user lines are what the user said, and assistant lines are what the voice assistant already said to the user aloud. Treat it as context. If work was already underway, continue it from the current state. Change or stop that work only if the user explicitly requested it. Never repeat, restate or answer again anything the voice assistant already answered. Handle only what the voice assistant did not finish itself, such as a request it said it would pass on or a question it left unanswered. If nothing was underway and nothing is left to handle, make your entire final response exactly ${NO_REPLY_SENTINEL}, and nothing is shown to the user. Never answer ${NO_REPLY_SENTINEL} after you did work or when the user should hear something. Reply in the language the user spoke in the transcript, not the language of this note.`;

export type SessionRealtimeContextProjection = {
  id: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  context: string | null;
  sourceModeCount: number;
  sourceEntryCount: number;
  includedEntryCount: number;
  omittedEntryCount: number;
  createdAt: string;
};

export type SessionRealtimeContextSourceEntry = {
  id: string;
  realtimeId: string;
  sequence: number;
  role: string | null;
  text: string | null;
  payload: Record<string, unknown>;
};

export type SessionRealtimeContinuityEntry = {
  realtimeId: string;
  sequence: number;
  role: "user" | "assistant";
  text: string;
  turnId: string;
  createdAt: string;
};

function escapeXmlText(input: string): string {
  return input.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

type SessionRealtimeLineSource = Pick<SessionRealtimeContextSourceEntry, "role" | "text"> & {
  payload?: Record<string, unknown> | undefined;
};

/** `[mm:ss] role: ` when the client stamped the line on the call's clock. */
function entryLinePrefix(entry: SessionRealtimeLineSource): string {
  const role = entry.role === "assistant" ? "assistant" : "user";
  const at = entry.payload?.callClockMs;
  if (typeof at !== "number" || !Number.isFinite(at) || at < 0) return `${role}: `;
  const total = Math.floor(at / 1_000);
  const hours = Math.floor(total / 3_600);
  const mmss = `${String(Math.floor((total % 3_600) / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
  return `[${hours > 0 ? `${hours}:${mmss}` : mmss}] ${role}: `;
}

function entryLine(entry: SessionRealtimeLineSource): string {
  return `${entryLinePrefix(entry)}${entry.text ?? ""}`;
}

/**
 * A call-clock stamp the caller's client put on an entry (`payload.callClockMs`,
 * milliseconds since its call recording started), or null when it put none.
 */
export function realtimeEntryCallClockMs(payload: unknown): number | null {
  if (!payload || typeof payload !== "object") return null;
  const at = (payload as Record<string, unknown>).callClockMs;
  return typeof at === "number" && Number.isFinite(at) && at >= 0 ? Math.floor(at) : null;
}

/**
 * `{ callClockMs }` for a hand-off turn's metadata: the latest of the given
 * stamps, or nothing when none was stamped. The worker reads it back to say
 * where on the call the hand-off fell.
 */
export function callClockMetadata(stamps: ReadonlyArray<number | null>): {
  callClockMs?: number;
} {
  const stamped = stamps.filter((at): at is number => at !== null);
  return stamped.length > 0 ? { callClockMs: Math.max(...stamped) } : {};
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function takeUtf8Head(value: string, maximumBytes: number): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= maximumBytes) return value;
  let end = maximumBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}

function boundedEscapedLine(entry: SessionRealtimeLineSource, maximumBytes: number): string {
  const prefix = entryLinePrefix(entry);
  const marker = "…[turn truncated]";
  const raw = entry.text ?? "";
  let low = 0;
  let high = Buffer.byteLength(raw, "utf8");
  let best = "";
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = `${prefix}${escapeXmlText(takeUtf8Head(raw, middle))}${marker}`;
    if (utf8Bytes(candidate) <= maximumBytes) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

/** Render the exact finalized tail after the latest provider delegation fence. */
export function renderSessionRealtimeTail(entries: readonly SessionRealtimeContextSourceEntry[]): {
  context: string | null;
  includedEntryCount: number;
  omittedEntryCount: number;
} {
  if (entries.length === 0) {
    return { context: null, includedEntryCount: 0, omittedEntryCount: 0 };
  }
  const prefix = [
    "<realtime_delegation>",
    `  <source>${SESSION_REALTIME_TAIL_SOURCE}</source>`,
    `  <input>${escapeXmlText(SESSION_REALTIME_TAIL_INSTRUCTION)}</input>`,
    "  <transcript_delta>",
  ].join("\n");
  const suffix = "\n  </transcript_delta>\n</realtime_delegation>";
  const available = SESSION_REALTIME_CONTEXT_MAX_BYTES - utf8Bytes(prefix) - utf8Bytes(suffix) - 2;
  const selected: string[] = [];
  let selectedBytes = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const line = escapeXmlText(entryLine(entries[index]!));
    const lineBytes = utf8Bytes(line) + (selected.length > 0 ? 1 : 0);
    if (selectedBytes + lineBytes > available) break;
    selected.unshift(line);
    selectedBytes += lineBytes;
  }
  if (selected.length === 0) {
    const truncated = boundedEscapedLine(entries.at(-1)!, available);
    if (!truncated) throw new Error("Realtime transcript tail cannot fit its durable wrapper");
    selected.push(truncated);
    selectedBytes = utf8Bytes(truncated);
  }
  let includedEntryCount = selected.length;
  while (includedEntryCount > 1) {
    const omitted = entries.length - includedEntryCount;
    const markerBytes =
      omitted > 0 ? utf8Bytes(`[${omitted} older transcript turns omitted]`) + 1 : 0;
    if (selectedBytes + markerBytes <= available) break;
    const removed = selected.shift()!;
    selectedBytes -= utf8Bytes(removed) + (selected.length > 0 ? 1 : 0);
    includedEntryCount -= 1;
  }
  const omittedEntryCount = entries.length - includedEntryCount;
  if (omittedEntryCount > 0) {
    const marker = `[${omittedEntryCount} older transcript turns omitted]`;
    const markerBytes = utf8Bytes(marker) + 1;
    if (selectedBytes + markerBytes > available) {
      const truncated = boundedEscapedLine(entries.at(-1)!, available - markerBytes);
      if (!truncated) throw new Error("Realtime transcript tail omission marker cannot fit");
      selected.splice(0, selected.length, truncated);
    }
    selected.unshift(marker);
  }
  const context = `${prefix}\n${selected.join("\n")}${suffix}`;
  if (utf8Bytes(context) > SESSION_REALTIME_CONTEXT_MAX_BYTES) {
    throw new Error("Realtime transcript tail exceeded its durable UTF-8 bound");
  }
  return { context, includedEntryCount, omittedEntryCount };
}

function mapProjection(
  row: typeof schema.sessionRealtimeContextProjections.$inferSelect,
): SessionRealtimeContextProjection {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    turnId: row.turnId,
    context: row.context,
    sourceModeCount: row.sourceModeCount,
    sourceEntryCount: row.sourceEntryCount,
    includedEntryCount: row.includedEntryCount,
    omittedEntryCount: row.omittedEntryCount,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * What the call's last accepted delegation may do through app actions. A
 * refused one has no turn, so it says nothing about the speaker's access.
 */
async function lastAcceptedDelegationGrant(
  db: Database,
  input: { workspaceId: string; realtimeId: string; subjectId: string },
): Promise<TurnAppActionGrant | null> {
  const entries = schema.sessionRealtimeEntries;
  const [accepted] = await db
    .select({ turnId: entries.turnId })
    .from(entries)
    .where(
      and(
        eq(entries.realtimeId, input.realtimeId),
        eq(entries.direction, "provider_in"),
        eq(entries.kind, "delegation_call"),
        isNotNull(entries.turnId),
      ),
    )
    .orderBy(desc(entries.sequence))
    .limit(1);
  return accepted?.turnId
    ? await readTurnAppActionGrant(db, {
        workspaceId: input.workspaceId,
        turnId: accepted.turnId,
        subjectId: input.subjectId,
      })
    : null;
}

/**
 * Codex-style end fence: route only finalized voice transcript after the last
 * delegation into the same canonical Steer-or-start path used by a human.
 */
export async function flushSessionRealtimeTranscriptTailInTransaction(
  db: SessionActivityDatabase,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    realtimeId: string;
    ownerSubjectId: string;
    /** The owner's own label (their email) when a request carries it. */
    ownerSubjectLabel?: string | null | undefined;
    /**
     * The owner's own app-action access when their request ends the call; null
     * when that request has none, which nothing earlier replaces.
     */
    appActionGrant?: TurnAppActionGrant | null | undefined;
    /** That request came from a credential limited to selected workspaces. */
    limitedCredential?: boolean | undefined;
    /**
     * Without a request (the call ran out), use what the owner's last accepted
     * delegation in this same call was accepted with.
     */
    inheritAppActionGrant?: boolean | undefined;
    now?: Date;
  },
): Promise<SessionRealtimeContextProjection | null> {
  const [mode] = await db
    .select()
    .from(schema.sessionRealtimeModes)
    .where(
      and(
        eq(schema.sessionRealtimeModes.accountId, input.accountId),
        eq(schema.sessionRealtimeModes.workspaceId, input.workspaceId),
        eq(schema.sessionRealtimeModes.sessionId, input.sessionId),
        eq(schema.sessionRealtimeModes.id, input.realtimeId),
      ),
    )
    .for("update")
    .limit(1);
  if (!mode || mode.state !== "ended") return null;
  if (mode.contextProjectionId) {
    const [existing] = await db
      .select()
      .from(schema.sessionRealtimeContextProjections)
      .where(eq(schema.sessionRealtimeContextProjections.id, mode.contextProjectionId))
      .limit(1);
    if (!existing) throw new Error(`Realtime mode ${mode.id} lost its tail projection`);
    return mapProjection(existing);
  }

  const [latestDelegation] = await db
    .select({
      sequence: schema.sessionRealtimeEntries.sequence,
      delegationItemId: schema.sessionRealtimeEntries.delegationItemId,
    })
    .from(schema.sessionRealtimeEntries)
    .where(
      and(
        eq(schema.sessionRealtimeEntries.realtimeId, mode.id),
        eq(schema.sessionRealtimeEntries.direction, "provider_in"),
        eq(schema.sessionRealtimeEntries.kind, "delegation_call"),
      ),
    )
    .orderBy(desc(schema.sessionRealtimeEntries.sequence))
    .limit(1);
  const rows = await db
    .select({
      id: schema.sessionRealtimeEntries.id,
      realtimeId: schema.sessionRealtimeEntries.realtimeId,
      sequence: schema.sessionRealtimeEntries.sequence,
      role: schema.sessionRealtimeEntries.role,
      text: schema.sessionRealtimeEntries.text,
      textCodecVersion: schema.sessionRealtimeEntries.textCodecVersion,
      payload: schema.sessionRealtimeEntries.payload,
      payloadCodecVersion: schema.sessionRealtimeEntries.payloadCodecVersion,
      modelContext: schema.sessionRealtimeEntries.modelContext,
    })
    .from(schema.sessionRealtimeEntries)
    .where(
      and(
        eq(schema.sessionRealtimeEntries.realtimeId, mode.id),
        inArray(schema.sessionRealtimeEntries.kind, ["user_transcript", "assistant_transcript"]),
        sql`jsonb_typeof(${schema.sessionRealtimeEntries.payload} -> 'turnId') = 'string'`,
        latestDelegation
          ? sql`${schema.sessionRealtimeEntries.sequence} > ${latestDelegation.sequence}`
          : undefined,
        isNull(sql`${schema.sessionRealtimeEntries.payload} ->> 'coveredByDelegationItemId'`),
      ),
    )
    .orderBy(asc(schema.sessionRealtimeEntries.sequence), asc(schema.sessionRealtimeEntries.id));
  const decodedRows = rows.map((row) => ({
    ...row,
    text: row.text === null ? null : fromPostgresLosslessText(row.text, row.textCodecVersion),
    payload: fromPostgresLosslessJson(row.payload, row.payloadCodecVersion),
  }));
  // Voice-assistant chatter alone ("Still checking.") is not a new request. Steering it into
  // the session would supersede a running turn or wake an idle one for nothing, so only a
  // tail with at least one finalized user transcript is handed off.
  if (!decodedRows.some((entry) => entry.role === "user")) return null;
  const rendered = renderSessionRealtimeTail(decodedRows);
  if (!rendered.context) return null;
  const renderedRows = decodedRows.slice(decodedRows.length - rendered.includedEntryCount);
  let foundUserTranscript = false;
  let modelContext: string | null = null;
  for (let index = renderedRows.length - 1; index >= 0; index -= 1) {
    const entry = renderedRows[index]!;
    if (entry.role === "user") {
      foundUserTranscript = true;
      modelContext = entry.modelContext;
      break;
    }
  }
  if (!foundUserTranscript) {
    modelContext = renderedRows.at(-1)?.modelContext ?? null;
  }

  const [session] = await db
    .select({ reasoningEffort: schema.sessions.reasoningEffort })
    .from(schema.sessions)
    .where(
      and(
        eq(schema.sessions.workspaceId, input.workspaceId),
        eq(schema.sessions.id, input.sessionId),
      ),
    )
    .limit(1);
  if (!session) throw new Error(`Realtime tail session ${input.sessionId} disappeared`);
  const reasoningEffort = ReasoningEffort.parse(session.reasoningEffort);
  const accounts = await callConnectionAccounts(
    {
      db,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      subjectId: input.ownerSubjectId,
      realtimeId: mode.id,
    },
    {
      personalConnectionDelegations: McpPersonalConnectionDelegations.parse(
        mode.personalConnectionDelegations,
      ),
      mcpAccountBindings: parseAcceptedMcpAccountBindings(mode.mcpAccountBindings),
      connectionAccountIntent: parseConnectionAccountIntent(mode.connectionAccountIntent),
    },
  );
  const appActionGrant =
    input.appActionGrant === undefined && input.inheritAppActionGrant
      ? await lastAcceptedDelegationGrant(db, {
          workspaceId: input.workspaceId,
          realtimeId: mode.id,
          subjectId: input.ownerSubjectId,
        })
      : (input.appActionGrant ?? null);
  const limitedCredential = mode.limitedCredential === true || input.limitedCredential === true;
  const admitted = await submitHumanPromptInTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    subjectId: input.ownerSubjectId,
    subjectLabel: input.ownerSubjectLabel?.trim() || "Realtime",
    actor: {
      type: "human",
      subjectId: input.ownerSubjectId,
      ...(limitedCredential ? { limitedCredential: true as const } : {}),
    },
    operationKey: deterministicUuid(`opengeni:session-realtime-tail-flush:${mode.id}`),
    // Hanging up only ends the call. The rest of what was said steers work
    // that is running, or starts a turn in an idle chat, but a paused chat
    // stays paused: an explicit Steer resumes, ending a call must not.
    delivery: "steer_or_send",
    text: rendered.context,
    modelContext,
    messagePresentation: {
      kind: "realtime_voice_handoff",
      text: "Voice session ended. Remaining conversation context was sent to the agent.",
      context: rendered.context,
    },
    resources: [],
    reasoningEffortFallback: reasoningEffort,
    turnMetadata: {
      realtimeTailFlush: {
        source: SESSION_REALTIME_TAIL_SOURCE,
        realtimeId: mode.id,
        lastDelegationItemId: latestDelegation?.delegationItemId ?? null,
        sourceEntryIds: decodedRows.map((entry) => entry.id),
        // The latest place on the call's clock the tail reaches, for the
        // recording reference; absent when the client stamped none.
        ...callClockMetadata(decodedRows.map((entry) => realtimeEntryCallClockMs(entry.payload))),
      },
    },
    source: "api",
    surface: "voice",
    ...accounts,
    ...(appActionGrant
      ? {
          captureTurnAuthority: (tx: Database, turnId: string) =>
            recordTurnAppActionGrant(tx, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              turnId,
              grant: appActionGrant,
            }),
        }
      : {}),
  });
  const now = input.now ?? new Date();
  const [projection] = await db
    .insert(schema.sessionRealtimeContextProjections)
    .values({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: admitted.turnId,
      context: rendered.context,
      sourceModeCount: 1,
      sourceEntryCount: rows.length,
      includedEntryCount: rendered.includedEntryCount,
      omittedEntryCount: rendered.omittedEntryCount,
      createdAt: now,
    })
    .returning();
  if (!projection) throw new Error("Failed to persist realtime transcript tail projection");
  const [marked] = await db
    .update(schema.sessionRealtimeModes)
    .set({ contextProjectionId: projection.id, contextProjectedAt: now, updatedAt: now })
    .where(
      and(
        eq(schema.sessionRealtimeModes.id, mode.id),
        eq(schema.sessionRealtimeModes.state, "ended"),
        isNull(schema.sessionRealtimeModes.contextProjectionId),
      ),
    )
    .returning({ id: schema.sessionRealtimeModes.id });
  if (!marked) throw new Error("Realtime transcript tail projection lost its mode fence");
  return mapProjection(projection);
}

/** What was said before this connection opens: earlier in the call, and in one just before it. */
export type SessionRealtimeContinuity = {
  /** The call going on now, when its connection is replaced or was lost. */
  thisCall: SessionRealtimeContinuityEntry[];
  /** Calls that ended shortly before this one, when nothing came after them in the chat. */
  earlierCall: SessionRealtimeContinuityEntry[];
};

/**
 * How long after a call its lines still start the next one. People who call
 * back about the same thing do it within a few minutes; to a later call the
 * lines are history, and the voice took them for something just said.
 */
export const SESSION_REALTIME_EARLIER_CALL_MS = 5 * 60_000;

/**
 * The finalized voice lines a connection starts from. A replaced or lost
 * connection keeps its call and continues from its own lines alone. Lines of
 * an earlier call count only before this call has any, when that call ended at most
 * {@link SESSION_REALTIME_EARLIER_CALL_MS} before this one started and no turn
 * was added to the chat since, apart from the call's own hand-off. A lost call
 * ended when it was last heard from, not when its lease was cleaned up.
 */
export async function readSessionRealtimeContinuityInTransaction(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    maximumEntries?: number;
    now?: Date;
  },
): Promise<SessionRealtimeContinuity> {
  const maximumEntries = input.maximumEntries ?? 20;
  if (!Number.isSafeInteger(maximumEntries) || maximumEntries < 1 || maximumEntries > 128) {
    throw new Error("Realtime continuity entry bound is invalid");
  }
  const modes = schema.sessionRealtimeModes;
  const entries = schema.sessionRealtimeEntries;
  const turns = schema.sessionTurns;
  const inSession = and(
    eq(modes.accountId, input.accountId),
    eq(modes.workspaceId, input.workspaceId),
    eq(modes.sessionId, input.sessionId),
  );
  const [current] = await db
    .select({ id: modes.id, startedAt: modes.startedAt })
    .from(modes)
    .where(and(inSession, eq(modes.state, "active")))
    .limit(1);
  // A connection prepared before its call exists starts from now.
  const startedAt = current?.startedAt ?? input.now ?? new Date();
  const recentlyEnded = await db
    .select({
      id: modes.id,
      endedAt: modes.endedAt,
      endReason: modes.endReason,
      lastHeartbeatAt: modes.lastHeartbeatAt,
      contextProjectionId: modes.contextProjectionId,
    })
    .from(modes)
    .where(
      and(
        inSession,
        eq(modes.state, "ended"),
        lte(modes.startedAt, startedAt),
        gte(modes.endedAt, new Date(startedAt.getTime() - SESSION_REALTIME_EARLIER_CALL_MS)),
      ),
    );
  const earlier = recentlyEnded
    .map((mode) => ({
      ...mode,
      heardUntil: mode.endReason === "lease_expired" ? mode.lastHeartbeatAt : mode.endedAt!,
    }))
    .filter(
      (mode) => startedAt.getTime() - mode.heardUntil.getTime() <= SESSION_REALTIME_EARLIER_CALL_MS,
    );
  if (earlier.length > 0) {
    const heardUntil = new Date(Math.max(...earlier.map((mode) => mode.heardUntil.getTime())));
    const projectionIds = earlier.flatMap((mode) => mode.contextProjectionId ?? []);
    const projections = schema.sessionRealtimeContextProjections;
    const [newer] = await db
      .select({ id: turns.id })
      .from(turns)
      .where(
        and(
          eq(turns.workspaceId, input.workspaceId),
          eq(turns.sessionId, input.sessionId),
          // Such a turn is unfinished or finished later still. Both are indexed;
          // created_at alone reads every turn of the chat.
          or(
            gt(turns.finishedAt, heardUntil),
            inArray(turns.status, [
              "queued",
              "running",
              "requires_action",
              "recovering",
              "waiting_capacity",
            ]),
          ),
          gt(turns.createdAt, heardUntil),
          lte(turns.createdAt, startedAt),
          projectionIds.length > 0
            ? notInArray(
                turns.id,
                db
                  .select({ turnId: projections.turnId })
                  .from(projections)
                  .where(inArray(projections.id, projectionIds)),
              )
            : undefined,
          // Work handed over during the call. A lost call was last heard from
          // up to a heartbeat before it.
          notInArray(
            turns.id,
            db
              .select({ turnId: entries.turnId })
              .from(entries)
              .where(
                and(
                  inArray(
                    entries.realtimeId,
                    earlier.map((mode) => mode.id),
                  ),
                  eq(entries.kind, "delegation_call"),
                  isNotNull(entries.turnId),
                ),
              ),
          ),
        ),
      )
      .limit(1);
    if (newer) earlier.length = 0;
  }
  const realtimeIds = [...(current ? [current.id] : []), ...earlier.map((mode) => mode.id)];
  if (realtimeIds.length === 0) return { thisCall: [], earlierCall: [] };
  const rows = await db
    .select({
      realtimeId: entries.realtimeId,
      sequence: entries.sequence,
      role: entries.role,
      text: entries.text,
      textCodecVersion: entries.textCodecVersion,
      payload: entries.payload,
      payloadCodecVersion: entries.payloadCodecVersion,
      createdAt: entries.createdAt,
    })
    .from(entries)
    .innerJoin(modes, eq(modes.id, entries.realtimeId))
    .where(
      and(
        inSession,
        inArray(entries.realtimeId, realtimeIds),
        inArray(entries.kind, ["user_transcript", "assistant_transcript"]),
        sql`jsonb_typeof(${entries.payload} -> 'turnId') = 'string'`,
      ),
    )
    .orderBy(desc(modes.startedAt), desc(entries.sequence), desc(entries.id))
    .limit(maximumEntries);
  const lines = rows.reverse().flatMap((row): SessionRealtimeContinuityEntry[] => {
    const text =
      row.text === null ? null : fromPostgresLosslessText(row.text, row.textCodecVersion);
    const payload = fromPostgresLosslessJson(row.payload, row.payloadCodecVersion);
    const turnId = payload.turnId;
    if (
      (row.role !== "user" && row.role !== "assistant") ||
      typeof text !== "string" ||
      typeof turnId !== "string"
    ) {
      return [];
    }
    return [
      {
        realtimeId: row.realtimeId,
        sequence: row.sequence,
        role: row.role,
        text: takeUtf8Head(text, 16_000),
        turnId,
        createdAt: row.createdAt.toISOString(),
      },
    ];
  });
  const thisCall = lines.filter((line) => line.realtimeId === current?.id);
  return { thisCall, earlierCall: thisCall.length > 0 ? [] : lines };
}
