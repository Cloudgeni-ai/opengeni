import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ToolGatewayInvokeResponse } from "@opengeni/contracts";
import type { Database, SessionAccessReach, WorkspaceContentFlowEnd } from "@opengeni/db";
import * as z4 from "zod/v4";

import type { OrganizationActionContext } from "../organization-mcp/caller";
import { runOrganizationAction } from "../organization-mcp/run";
import type { ElsewhereCall, SessionAdminReach } from "./session-admin-access-tools";
import { isRefusalHttpStatus, markToolRefusal } from "./tool-refusal";
import {
  otherWorkspaceContentRefusal,
  type OtherWorkspaceContentFlow,
} from "./workspace-content-flow";

/* ----------------------------------------------------------------------------
   Session tools act on this workspace's chats. Given another workspace's id, a
   session with full access reaches a chat there with the same tool, run as the
   person who gave that access through the action admin_action_call already
   runs (the workspace tool gateway's invoke), so it can do exactly what that
   person can do there right now and nothing more, and what it writes is that
   person's, as with every other action it takes for them. Without full
   access, or for a chat that person can't open, the answer never says whether
   the chat exists.
   -------------------------------------------------------------------------- */

export const OTHER_WORKSPACE_SESSION_TOOLS = [
  "sessions_list",
  "session_get",
  "session_events",
  "session_wait",
  "session_queue_message",
  "session_steer",
  "session_pause",
  "session_resume",
] as const;
export type OtherWorkspaceSessionTool = (typeof OTHER_WORKSPACE_SESSION_TOOLS)[number];
const OTHER_WORKSPACE_SESSION_TOOL_SET: ReadonlySet<string> = new Set(
  OTHER_WORKSPACE_SESSION_TOOLS,
);
/**
 * Every one of these brings the other chat's content back here; sending,
 * steering, pausing and resuming (whose reason is text) also carry this
 * session's content there.
 */
const CONTENT_FLOW: Record<OtherWorkspaceSessionTool, OtherWorkspaceContentFlow> = {
  sessions_list: "from_there",
  session_get: "from_there",
  session_events: "from_there",
  session_wait: "from_there",
  session_queue_message: "both_ways",
  session_steer: "both_ways",
  session_pause: "both_ways",
  session_resume: "both_ways",
};

/** The first-party server's identity in a workspace's tool gateway. */
const FIRST_PARTY_SERVER_ID = "opengeni";
const INVOKE_ACTION = "POST /v1/workspaces/:workspaceId/tools/invoke";
const MAX_NEXT_ACTION_DEPTH = 8;

export const workspaceIdToolInput = () =>
  z4
    .string()
    .uuid()
    .optional()
    .describe(
      "Only for a chat in another workspace: its workspace id, from its link (/workspaces/<workspaceId>/sessions/<sessionId>). Reaches it when this session has full access, as the person who gave it. Omit for this workspace.",
    );

export const listWorkspaceIdToolInput = () =>
  z4
    .string()
    .uuid()
    .optional()
    .describe(
      "Another workspace's id, from a chat link there: lists its chats. Needs full access. Omit for this workspace.",
    );

const WORKSPACE_NOT_REACHABLE =
  "There is no workspace with that id that the person who gave this session full access can use.";
const NOT_REACHABLE =
  "Session not found or access denied: there is no chat with that id in that workspace that the person who gave this session full access can open.";
/** What reaches how far without full access, as it stands inside a sentence. */
type Reaching = { reach: string; things: "chats" | "cards" };
const SESSION_TOOLS: Reaching = { reach: "session tools reach", things: "chats" };

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const noFullAccess = ({ reach, things }: Reaching) =>
  `${capitalized(reach)} only ${things} in this workspace: this session has no full access, which is what reaches ${things} in other workspaces. The person who started this session can give it full access from the session's menu in the app, if their organization allows it.`;
const ended = ({ reach, things }: Reaching) =>
  `This session no longer has full access, so ${reach} only ${things} in this workspace. The person who started it can give it again from the session's menu in the app.`;
const notThisTurn = ({ reach, things }: Reaching) =>
  `This session still has full access, but this turn can't use it, so ${reach} only ${things} in this workspace right now: this turn has no record that the person who gave that access sent it, signed in. A message they send in this chat can use it; nothing needs to be turned on.`;

/**
 * The person whose full access this turn can use for this call in another
 * workspace, or why there is none. With `worksFor`, only when it is that
 * person's.
 */
export async function personWithFullAccess(
  reach: SessionAdminReach | null,
  call: ElsewhereCall,
  what: Reaching = SESSION_TOOLS,
  worksFor?: string,
): Promise<{ person: OrganizationActionContext } | { refused: string }> {
  if (!reach) return { refused: noFullAccess(what) };
  const person = await reach.fullAccessPerson(call);
  if (person && "refused" in person) return person;
  const whose = person?.caller.kind === "person" ? person.caller.subjectId : null;
  if (person && (worksFor === undefined || whose === worksFor)) return { person };
  return { refused: ((await reach.sessionHasFullAccess()) ? notThisTurn : ended)(what) };
}

function failure(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** The call asks for what this turn or its person may not reach; not a fault. */
const refusal = (message: string): CallToolResult => markToolRefusal(failure(message));

/**
 * Explains a not-found-or-denied answer about a chat in this workspace without
 * saying whether it exists anywhere else: whose chats this turn can see (a
 * turn woken by another person's message acts for that person), and how a
 * chat in another workspace is reached, given whether this session has full
 * access.
 */
export function sessionToolDenialHint(fullAccess: SessionAccessReach | null): string {
  const visible =
    "Session tools see only chats that the person this turn acts for can open, so another person's private chat is out of reach. A turn started by a message from another person's chat acts for that person.";
  if (fullAccess === "workspace")
    return `${visible} Session tools look in this workspace unless you pass workspaceId. For a chat in another workspace, pass the workspaceId from its link (/workspaces/<workspaceId>/sessions/<sessionId>); the person is asked first.`;
  return fullAccess
    ? `${visible} Session tools look in this workspace unless you pass workspaceId. For a chat in another workspace, pass the workspaceId from its link (/workspaces/<workspaceId>/sessions/<sessionId>); this session's full access reaches it as the person who gave that access.`
    : `${visible} Session tools reach only chats in this workspace. A chat in another workspace needs this session to have full access, which the person who started it can give from the session's menu in the app, if their organization allows it; then pass that chat's workspaceId.`;
}

function isDenial(result: { content?: unknown; structuredContent?: unknown }): boolean {
  const code = (result.structuredContent as { error?: { code?: unknown } } | undefined)?.error
    ?.code;
  if (typeof code === "string" && code.endsWith("_not_found_or_denied")) return true;
  return (
    Array.isArray(result.content) &&
    result.content.some(
      (block: { type?: unknown; text?: unknown }) =>
        block?.type === "text" &&
        typeof block.text === "string" &&
        /session not found or access denied|session not found\b/i.test(block.text),
    )
  );
}

/** Follow-up hints in the result name this workspace's id, so they stay correct. */
function withWorkspaceInNextActions(value: unknown, workspaceId: string, depth = 0): unknown {
  if (depth > MAX_NEXT_ACTION_DEPTH || value === null || typeof value !== "object") return value;
  if (Array.isArray(value))
    return value.map((item) => withWorkspaceInNextActions(item, workspaceId, depth + 1));
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record))
    out[key] = withWorkspaceInNextActions(item, workspaceId, depth + 1);
  const args = out["arguments"];
  if (
    typeof out["tool"] === "string" &&
    OTHER_WORKSPACE_SESSION_TOOL_SET.has(out["tool"]) &&
    args !== null &&
    typeof args === "object" &&
    !Array.isArray(args)
  ) {
    out["arguments"] = { ...(args as Record<string, unknown>), workspaceId };
  }
  return out;
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/**
 * Run one session tool on a chat in another workspace, as the person who gave
 * this session full access. `adjust` may rewrite the tool's JSON answer (for
 * example to add this caller's own pending input to a wait).
 */
export async function reachSessionInOtherWorkspace(input: {
  reach: SessionAdminReach | null;
  db: Database;
  /** This session's workspace. */
  here: WorkspaceContentFlowEnd;
  workspaceId: string;
  toolName: OtherWorkspaceSessionTool;
  arguments: Record<string, unknown>;
  /** The tool's own input, to read a confirmed call the way this one was read. */
  toolInput: ElsewhereCall["input"];
  adjust?: (value: unknown) => Promise<unknown>;
}): Promise<CallToolResult> {
  if (!input.reach) return refusal(noFullAccess(SESSION_TOOLS));
  if (input.toolName === "session_get" && input.arguments["sessionId"] === undefined)
    return refusal("Pass sessionId with workspaceId: it names a chat in that workspace.");
  const notReachable = input.toolName === "sessions_list" ? WORKSPACE_NOT_REACHABLE : NOT_REACHABLE;
  const acting = await personWithFullAccess(input.reach, {
    toolName: input.toolName,
    arguments: { ...input.arguments, workspaceId: input.workspaceId },
    input: input.toolInput,
  });
  if ("refused" in acting) return refusal(acting.refused);
  const contentFlow = {
    here: input.here,
    thereWorkspaceId: input.workspaceId,
    flow: CONTENT_FLOW[input.toolName],
  };
  const refused = await otherWorkspaceContentRefusal(input.db, contentFlow);
  if (refused) return refused;
  const outcome = await runOrganizationAction(acting.person, {
    id: INVOKE_ACTION,
    pathParameters: { workspaceId: input.workspaceId },
    query: {},
    body: {
      target: { identity: { serverId: FIRST_PARTY_SERVER_ID, toolName: input.toolName } },
      operationId: crypto.randomUUID(),
      arguments: input.arguments,
    },
  });
  if ("refused" in outcome) return markToolRefusal(outcome.refused);
  const { response } = outcome;
  // A wait can outlast a setting change: nothing comes back once it refuses.
  const refusedAfter = await otherWorkspaceContentRefusal(input.db, contentFlow, "after");
  if (refusedAfter) {
    await response.body?.cancel().catch(() => undefined);
    return refusedAfter;
  }
  if (response.status !== 200) {
    const body = (await response.json().catch(() => null)) as {
      error?: { message?: unknown };
    } | null;
    // A workspace the person can't use and a chat they can't open read the
    // same as one that doesn't exist.
    if (response.status === 401 || response.status === 403 || response.status === 404)
      return refusal(notReachable);
    if (response.status >= 500)
      return failure("That workspace is temporarily unavailable — retry.");
    const message = typeof body?.error?.message === "string" ? body.error.message : null;
    const text = `That workspace refused the request (${response.status})${message ? `: ${message}` : "."}`;
    return isRefusalHttpStatus(response.status) ? refusal(text) : failure(text);
  }
  const parsed = ToolGatewayInvokeResponse.safeParse(await response.json().catch(() => null));
  if (!parsed.success) return failure("That workspace is temporarily unavailable — retry.");
  const result = parsed.data.result;
  if (result.isError && isDenial(result)) return refusal(notReachable);
  const content: CallToolResult["content"] = [];
  for (const block of result.content) {
    if (block.type !== "text") {
      content.push(block as CallToolResult["content"][number]);
      continue;
    }
    const json = parseJson(block.text);
    if (!json.ok) {
      content.push({ type: "text", text: block.text });
      continue;
    }
    let value = withWorkspaceInNextActions(json.value, input.workspaceId);
    if (input.adjust && !result.isError) value = await input.adjust(value);
    content.push({ type: "text", text: JSON.stringify(value, null, 2) });
  }
  return {
    content,
    ...(result.structuredContent
      ? {
          structuredContent: withWorkspaceInNextActions(
            result.structuredContent,
            input.workspaceId,
          ) as Record<string, unknown>,
        }
      : {}),
    ...(result.isError ? { isError: true } : {}),
  };
}
