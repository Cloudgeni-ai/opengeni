import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { boundSessionEventPayloadForWrite } from "@opengeni/contracts";
import { type Database, withWorkspaceRls } from "./database";
import { fromPostgresLosslessJson } from "./lossless-json";
import * as schema from "./schema";

/**
 * A turn's final answer, read from durable state, and the write rule that
 * keeps it from being shown twice.
 *
 * An attempt commits its reply (the model's last message, in conversation
 * history and as `agent.message.completed`) before it settles the turn. When
 * it is interrupted in between (a Pause, a lost lease, a worker death, a
 * database restart), the turn is recovered by a new attempt. That attempt
 * must not ask the model again: the person already has the answer.
 */

type MessagePayload = { text?: unknown; phase?: unknown };

function messageRecord(payload: unknown): MessagePayload | null {
  return payload !== null && typeof payload === "object" && !Array.isArray(payload)
    ? (payload as MessagePayload)
    : null;
}

/** The text the SDK returns as final output: every `output_text` part, joined. */
function assistantMessageText(item: unknown): string | null {
  const message = messageRecord(item) as {
    type?: unknown;
    role?: unknown;
    content?: unknown;
  } | null;
  if (message?.type !== "message" || message.role !== "assistant") return null;
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return null;
  let text: string | null = null;
  for (const part of message.content) {
    const record = messageRecord(part) as { type?: unknown; text?: unknown } | null;
    if (record?.type === "output_text" && typeof record.text === "string") {
      text = (text ?? "") + record.text;
    }
  }
  return text;
}

/**
 * The answer a turn already gave, when its conversation ends with it: the
 * turn's newest history item is a non-empty assistant message (no tool call,
 * tool result or new input after it, so the model's run for this turn had
 * ended), and that same text is the turn's newest current
 * `agent.message.completed`, so the person has seen it. Null otherwise,
 * including when the answer is in history but was never shown, or was shown
 * but its history did not commit: the turn then runs the model again.
 */
export async function readCommittedTurnFinalAnswer(
  db: Database,
  input: { workspaceId: string; sessionId: string; turnId: string },
): Promise<string | null> {
  return await withWorkspaceRls(db, input.workspaceId, async (scoped) => {
    // session_history_items_scope_turn_position_idx: the turn's newest row.
    const [latestItem] = await scoped
      .select({
        item: schema.sessionHistoryItems.item,
        itemCodecVersion: schema.sessionHistoryItems.itemCodecVersion,
      })
      .from(schema.sessionHistoryItems)
      .where(
        and(
          eq(schema.sessionHistoryItems.workspaceId, input.workspaceId),
          eq(schema.sessionHistoryItems.sessionId, input.sessionId),
          eq(schema.sessionHistoryItems.turnId, input.turnId),
        ),
      )
      .orderBy(desc(schema.sessionHistoryItems.position))
      .limit(1);
    if (!latestItem) return null;
    const text = assistantMessageText(
      fromPostgresLosslessJson(latestItem.item, latestItem.itemCodecVersion),
    );
    if (text === null || text.trim().length === 0) return null;
    const latestMessage = await latestCurrentTurnMessage(scoped, input);
    return latestMessage?.final && latestMessage.text === boundFinalAnswerText(text) ? text : null;
  });
}

/**
 * The turn's newest current, non-duplicate message: its text and whether it
 * is a final answer. A `user.message` (a steer read by the running turn) is
 * newer input, so a later identical answer is a new reply: it reads as
 * `{ text: "", final: false }`.
 */
async function latestCurrentTurnMessage(
  tx: Database,
  input: { workspaceId: string; sessionId: string; turnId: string },
): Promise<{ text: string; final: boolean } | null> {
  // session_events_workspace_turn_type_idx: one turn's messages.
  const [row] = await tx
    .select({
      type: schema.sessionEvents.type,
      payload: schema.sessionEvents.payload,
      payloadCodecVersion: schema.sessionEvents.payloadCodecVersion,
    })
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, input.workspaceId),
        eq(schema.sessionEvents.turnId, input.turnId),
        inArray(schema.sessionEvents.type, ["agent.message.completed", "user.message"]),
        eq(schema.sessionEvents.sessionId, input.sessionId),
        or(
          isNull(schema.sessionEvents.turnAssociation),
          eq(schema.sessionEvents.turnAssociation, "current"),
        ),
        isNull(schema.sessionEvents.duplicateOfEventId),
      ),
    )
    .orderBy(desc(schema.sessionEvents.sequence))
    .limit(1);
  if (!row) return null;
  if (row.type !== "agent.message.completed") return { text: "", final: false };
  const payload = messageRecord(fromPostgresLosslessJson(row.payload, row.payloadCodecVersion));
  if (typeof payload?.text !== "string") return null;
  return { text: payload.text, final: isFinalAnswerPayload(payload) };
}

/** A message that answers (not `commentary`, which is activity) and has text. */
function isFinalAnswerPayload(payload: MessagePayload): boolean {
  return (
    typeof payload.text === "string" &&
    payload.text.trim().length > 0 &&
    payload.phase !== "commentary"
  );
}

/** The text as stored: the same per-type bound the event insert applies. */
function boundFinalAnswerText(text: string): string {
  const bounded = messageRecord(
    boundSessionEventPayloadForWrite("agent.message.completed", { text }),
  );
  return typeof bounded?.text === "string" ? bounded.text : text;
}

function finalAnswerText(event: { type: string; payload?: unknown }): string | null {
  if (event.type !== "agent.message.completed") return null;
  const payload = messageRecord(event.payload);
  if (!payload || !isFinalAnswerPayload(payload)) return null;
  const bounded = messageRecord(boundSessionEventPayloadForWrite(event.type, event.payload));
  return typeof bounded?.text === "string" ? bounded.text : (payload.text as string);
}

/**
 * Drop a final answer that repeats the turn's latest message: an
 * `agent.message.completed` that is not commentary and has the same text as
 * the turn's newest current message, itself a final answer (or the one just
 * before it in this batch), with no `user.message` steer after it. A turn's answer is written once, whichever write
 * repeats it: a write retried after its commit acknowledgement was lost (a
 * database restart), a recovered attempt, or a settlement copy of text the
 * stream already completed.
 *
 * Runs inside the attempt write fence, which locks the session row for every
 * timeline append, so two writers cannot both miss each other. Other events,
 * commentary, and a different answer are kept; with no final answer in the
 * batch nothing is read.
 */
export async function withoutRepeatedTurnFinalAnswersTx<
  Event extends { type: string; payload?: unknown },
>(
  tx: Database,
  scope: { workspaceId: string; sessionId: string; turnId: string },
  events: readonly Event[],
): Promise<Event[]> {
  if (!events.some((event) => finalAnswerText(event) !== null)) return [...events];
  let latest = await latestCurrentTurnMessage(tx, scope);
  const kept: Event[] = [];
  for (const event of events) {
    if (event.type === "user.message") latest = { text: "", final: false };
    if (event.type !== "agent.message.completed") {
      kept.push(event);
      continue;
    }
    const text = finalAnswerText(event);
    if (text !== null && latest?.final && latest.text === text) continue;
    kept.push(event);
    const payload = messageRecord(event.payload);
    latest =
      text !== null
        ? { text, final: true }
        : { text: typeof payload?.text === "string" ? payload.text : "", final: false };
  }
  return kept;
}
