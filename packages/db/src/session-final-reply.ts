import { and, desc, eq, sql } from "drizzle-orm";
import { type Database, withWorkspaceRls, withWorkspaceSessionActivityRls } from "./database";
import * as schema from "./schema";

/** Accepted goal authority plus causal turn facts, never the mutable goal head. */
export async function sessionTurnFinalReplyFacts(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<{ toolsExecuted: boolean; completedGoal: boolean }> {
  return withWorkspaceSessionActivityRls(db, workspaceId, async (scoped) => {
    const eventExists = (eventType: string) => sql<boolean>`exists (
      select 1 from ${schema.sessionEvents}
      where ${schema.sessionEvents.workspaceId} = ${workspaceId}
        and ${schema.sessionEvents.sessionId} = ${sessionId}
        and ${schema.sessionEvents.turnId} = ${turnId}
        and ${schema.sessionEvents.type} = ${eventType}
        and ${schema.sessionEvents.turnAssociation} = 'current'
        and ${schema.sessionEvents.duplicateOfEventId} is null
    )`;
    const rows = await scoped
      .select({
        toolsExecuted: sql<boolean>`exists (
          select 1 from ${schema.sessionHistoryItems}
          where ${schema.sessionHistoryItems.workspaceId} = ${workspaceId}
            and ${schema.sessionHistoryItems.sessionId} = ${sessionId}
            and ${schema.sessionHistoryItems.turnId} = ${turnId}
            and (
              ${schema.sessionHistoryItems.item}->>'type' in
                ('function_call_result', 'shell_call_output', 'computer_call_result')
              or (
                ${schema.sessionHistoryItems.item}->>'type' in
                  ('hosted_tool_call', 'web_search_call', 'file_search_call',
                   'code_interpreter_call', 'image_generation_call')
                and ${schema.sessionHistoryItems.item}->>'status' = 'completed'
              )
            )
        )`,
        completedGoal: sql<boolean>`coalesce(${schema.sessionTurns.goalSnapshot}->>'state' = 'completed', false) or ${eventExists("goal.completed")}`,
      })
      .from(schema.sessionTurns)
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, workspaceId),
          eq(schema.sessionTurns.sessionId, sessionId),
          eq(schema.sessionTurns.id, turnId),
        ),
      )
      .limit(1);
    return rows[0] ?? { toolsExecuted: false, completedGoal: false };
  });
}

/** A bounded same-turn probe, including inactive rows after compaction. */
export async function sessionTurnHasFinalReplyNudge(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
  markerText: string,
): Promise<boolean> {
  return withWorkspaceRls(db, workspaceId, async (scoped) => {
    const rows = await scoped
      .select({ id: schema.sessionHistoryItems.id })
      .from(schema.sessionHistoryItems)
      .where(
        and(
          eq(schema.sessionHistoryItems.workspaceId, workspaceId),
          eq(schema.sessionHistoryItems.sessionId, sessionId),
          eq(schema.sessionHistoryItems.turnId, turnId),
          sql`${schema.sessionHistoryItems.item}->>'role' = 'developer'`,
          sql`${schema.sessionHistoryItems.item}->'content'->0->>'text' = ${markerText}`,
        ),
      )
      .limit(1);
    return rows.length > 0;
  });
}

/** Where a runtime appends a duty note to a tool result: after a blank line. */
function appendedNoteNeedle(marker: string): string {
  // Item JSON text escapes the newline, so the stored form is a literal \n.
  return `\\n\\n${marker}`;
}

type DutyAnswer = { text: string; unpublished: boolean };

/** The answer an item holds: assistant text, or a goal completion's reply. */
function dutyAnswerOf(item: Record<string, unknown>): DutyAnswer | null {
  if (item.type === "message" && item.role === "assistant" && Array.isArray(item.content)) {
    const text = item.content
      .map((part) =>
        part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .join("")
      .trim();
    return text ? { text, unpublished: false } : null;
  }
  if (
    item.type === "function_call" &&
    typeof item.name === "string" &&
    /(^|__)goal_complete$/u.test(item.name) &&
    typeof item.arguments === "string"
  ) {
    try {
      const reply = (JSON.parse(item.arguments) as { reply?: unknown }).reply;
      return typeof reply === "string" && reply.trim() ? { text: reply, unpublished: true } : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Package-duty facts for one turn from its retained history, including
 * inactive rows after compaction, so a replacement attempt neither repeats a
 * note nor forgets work an earlier attempt did: whether the start note
 * already follows a tool result, whether the finish note was already given
 * (as the runtime message or after a goal completion's result), the answer
 * given before it, and whether the turn changed something (a patch, a commit
 * or push, a pull request).
 */
export async function sessionTurnPackageDutyFacts(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    turnId: string;
    startMarker: string;
    finishMarker: string;
  },
): Promise<{
  startDelivered: boolean;
  finishDelivered: boolean;
  changed: boolean;
  answerBeforeFinish: DutyAnswer | null;
}> {
  return withWorkspaceRls(db, input.workspaceId, async (scoped) => {
    const item = schema.sessionHistoryItems.item;
    const position = schema.sessionHistoryItems.position;
    const startNeedle = appendedNoteNeedle(input.startMarker);
    const finishNeedle = appendedNoteNeedle(input.finishMarker);
    const finishPrefix = `${input.finishMarker.replace(/[\\%_]/g, "\\$&")}%`;
    const turnRows = and(
      eq(schema.sessionHistoryItems.workspaceId, input.workspaceId),
      eq(schema.sessionHistoryItems.sessionId, input.sessionId),
      eq(schema.sessionHistoryItems.turnId, input.turnId),
    );
    const rows = await scoped
      .select({
        startDelivered: sql<boolean>`coalesce(bool_or(
          ${item}->>'type' in ('function_call_result', 'apply_patch_call_output')
          and strpos(${item}::text, ${startNeedle}) > 0), false)`,
        finishAt: sql<number | null>`min(${position}) filter (where
          (${item}->>'role' = 'developer'
            and ${item}->'content'->0->>'text' like ${finishPrefix})
          or (${item}->>'type' = 'function_call_result'
            and strpos(${item}::text, ${finishNeedle}) > 0))`,
        changed: sql<boolean>`coalesce(bool_or(
          ${item}->>'type' = 'apply_patch_call'
          or (${item}->>'type' = 'function_call' and (
            ${item}->>'name' = 'apply_patch'
            or ${item}->>'name' ~ '(^|__)(create_pull_request|merge_pull_request|push_files|create_or_update_file)$'
            or (${item}->>'name' = 'exec_command'
              and ${item}->>'arguments' ~ '\\ygit\\s+(-C\\s+\\S+\\s+)?(commit|push)\\y|\\ygh\\s+pr\\s+(create|merge)\\y')))), false)`,
      })
      .from(schema.sessionHistoryItems)
      .where(turnRows);
    const row = rows[0];
    const finishAt =
      row?.finishAt === null || row?.finishAt === undefined ? null : Number(row.finishAt);
    let answerBeforeFinish: DutyAnswer | null = null;
    if (finishAt !== null) {
      const before = await scoped
        .select({ item })
        .from(schema.sessionHistoryItems)
        .where(and(turnRows, sql`${position} < ${finishAt}`))
        .orderBy(desc(position))
        .limit(30);
      for (const candidate of before) {
        answerBeforeFinish = dutyAnswerOf(candidate.item);
        if (answerBeforeFinish) break;
      }
    }
    return {
      startDelivered: row?.startDelivered ?? false,
      finishDelivered: finishAt !== null,
      changed: row?.changed ?? false,
      answerBeforeFinish,
    };
  });
}

/**
 * Whether a start note followed any tool result in the session since `since`
 * (a goal's creation): that goal's work is then already claimed.
 */
export async function sessionPackageDutyStartSince(
  db: Database,
  input: { workspaceId: string; sessionId: string; since: string; startMarker: string },
): Promise<boolean> {
  return withWorkspaceRls(db, input.workspaceId, async (scoped) => {
    const item = schema.sessionHistoryItems.item;
    const rows = await scoped
      .select({ found: sql<number>`1` })
      .from(schema.sessionHistoryItems)
      .where(
        and(
          eq(schema.sessionHistoryItems.workspaceId, input.workspaceId),
          eq(schema.sessionHistoryItems.sessionId, input.sessionId),
          sql`${schema.sessionHistoryItems.createdAt} >= ${input.since}::timestamptz`,
          sql`${item}->>'type' in ('function_call_result', 'apply_patch_call_output')`,
          sql`strpos(${item}::text, ${appendedNoteNeedle(input.startMarker)}) > 0`,
        ),
      )
      .limit(1);
    return rows.length > 0;
  });
}
