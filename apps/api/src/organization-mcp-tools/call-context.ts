import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ToolGatewayInvokeResponse } from "@opengeni/contracts";
import { createHash } from "node:crypto";
import { z } from "zod";
import { type OrganizationActionContext } from "../organization-mcp/caller";
import { runOrganizationAction } from "../organization-mcp/run";
import { FIRST_PARTY_SERVER_ID, INVOKE_ACTION } from "./inputs";

export type ToolSpec = {
  name: string;
  title: string;
  description: string;
  input: z.ZodType;
  readOnly: boolean;
  /** Whether a call can put content on the open web. */
  openWorld?: boolean;
  run: (context: OrganizationActionContext, args: never) => Promise<CallToolResult>;
};

export function tool<T extends z.ZodType>(spec: {
  name: string;
  title: string;
  description: string;
  input: T;
  readOnly: boolean;
  openWorld?: boolean;
  run: (context: OrganizationActionContext, args: z.output<T>) => Promise<CallToolResult>;
}): ToolSpec {
  return spec as unknown as ToolSpec;
}

/* ---------------------------------------------------------------- helpers */

export function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

export function failure(message: string, details?: Record<string, unknown>): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: details ? JSON.stringify({ error: message, ...details }) : message,
      },
    ],
    isError: true,
  };
}

export type ActionOutcome =
  | { ok: true; status: number; body: unknown }
  | { ok: false; result: CallToolResult; status?: number; body?: unknown };

/** Run one public action as the caller and read its JSON answer. */
export async function action(
  context: OrganizationActionContext,
  id: string,
  input: {
    pathParameters?: Record<string, string>;
    query?: Record<string, string | number | boolean | Array<string | number>>;
    body?: unknown;
  } = {},
  options: { claimStoredApproval?: boolean } = {},
): Promise<ActionOutcome> {
  const outcome = await runOrganizationAction(
    context,
    {
      id,
      pathParameters: input.pathParameters ?? {},
      query: input.query ?? {},
      ...(input.body === undefined ? {} : { body: input.body }),
    },
    options,
  );
  if ("refused" in outcome) return { ok: false, result: outcome.refused };
  const { response } = outcome;
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON; keep the text.
  }
  if (response.status >= 400) {
    return {
      ok: false,
      status: response.status,
      body,
      result: failure(errorMessage(response.status, body), {
        status: response.status,
        ...errorFacts(response.status, body),
      }),
    };
  }
  return { ok: true, status: response.status, body };
}

export function errorEnvelope(body: unknown): {
  message?: string;
  code?: string;
  retryable?: boolean;
  outcomeUnknown?: boolean;
  details?: Record<string, unknown>;
} {
  const error = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  if (!error || typeof error !== "object") {
    // Some routes (apps) answer {code, message} without the envelope.
    const flat = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    return {
      ...(typeof flat.message === "string" ? { message: flat.message } : {}),
      ...(typeof flat.code === "string" ? { code: flat.code } : {}),
    };
  }
  return error as ReturnType<typeof errorEnvelope>;
}

export function errorMessage(status: number, body: unknown): string {
  const message = errorEnvelope(body).message ?? (typeof body === "string" ? body : "");
  if (status === 402)
    return `Opengeni has no credit left for this: ${message || "add credit or raise the usage limit in the app"}.`;
  if (status === 429) return `Too many requests: ${message || "wait and try again"}.`;
  if (status === 401) return "This connection is no longer signed in. Connect again.";
  return message || `The request failed (${status}).`;
}

/** Whether repeating the exact call is safe, from the route's own error facts. */
export function errorFacts(status: number, body: unknown): Record<string, unknown> {
  const envelope = errorEnvelope(body);
  const outcomeUnknown = envelope.outcomeUnknown === true;
  const retryable = envelope.retryable ?? (status === 429 || status >= 500);
  return {
    ...(envelope.code ? { code: envelope.code } : {}),
    ...(typeof envelope.details?.code === "string" ? { reason: envelope.details.code } : {}),
    retrySafe: !outcomeUnknown && retryable,
    ...(outcomeUnknown ? { outcomeUnknown: true } : {}),
  };
}

export function stableUuid(...parts: string[]): string {
  const hex = createHash("sha256").update(parts.join("\u0000")).digest("hex");
  // A version-4-shaped UUID, so it passes every uuid check.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function callerKey(context: OrganizationActionContext): string {
  return context.caller.kind === "person"
    ? `${context.caller.accountId}:${context.caller.subjectId}`
    : `key:${createHash("sha256").update(context.caller.authorization).digest("hex").slice(0, 32)}`;
}

export function webOrigin(context: OrganizationActionContext): string {
  return context.publicOrigin ?? context.origin;
}

type Workspace = { id: string; name?: string; kind?: string };

export async function listWorkspaces(
  context: OrganizationActionContext,
): Promise<{ ok: true; workspaces: Workspace[] } | { ok: false; result: CallToolResult }> {
  const listed = await action(context, "listWorkspaces");
  if (!listed.ok) return listed;
  const items = Array.isArray(listed.body) ? listed.body : [];
  return {
    ok: true,
    workspaces: items
      .filter((item): item is Workspace => typeof (item as Workspace)?.id === "string")
      .map((item) => ({
        id: item.id,
        ...(typeof item.name === "string" ? { name: item.name } : {}),
        ...(typeof item.kind === "string" ? { kind: item.kind } : {}),
      })),
  };
}

/**
 * The workspace a call runs in: the one it names, the connection's default,
 * or the caller's only workspace. Otherwise the choices.
 */
export async function resolveToolWorkspace(
  context: OrganizationActionContext,
  requested: string | undefined,
): Promise<{ ok: true; workspaceId: string } | { ok: false; result: CallToolResult }> {
  if (requested) return { ok: true, workspaceId: requested };
  const fallback = context.connection?.settings.defaultWorkspaceId;
  const listed = await listWorkspaces(context);
  if (!listed.ok) return listed;
  if (fallback && listed.workspaces.some((workspace) => workspace.id === fallback))
    return { ok: true, workspaceId: fallback };
  if (listed.workspaces.length === 1) return { ok: true, workspaceId: listed.workspaces[0]!.id };
  if (listed.workspaces.length === 0)
    return {
      ok: false,
      result: failure("This connection can't reach any workspace."),
    };
  return {
    ok: false,
    result: failure(
      "Choose a workspace: pass workspaceId, or call workspace_use once to make one this connection's default.",
      { workspaces: listed.workspaces },
    ),
  };
}

export async function inWorkspace(
  context: OrganizationActionContext,
  requested: string | undefined,
  run: (workspaceId: string) => Promise<CallToolResult>,
): Promise<CallToolResult> {
  const resolved = await resolveToolWorkspace(context, requested);
  if (!resolved.ok) return resolved.result;
  return await run(resolved.workspaceId);
}

/** Run a first-party Opengeni tool in a workspace as the caller (the workspace tool gateway). */
export async function firstParty(
  context: OrganizationActionContext,
  workspaceId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<
  { ok: true; value: unknown; result: CallToolResult } | { ok: false; result: CallToolResult }
> {
  const invoked = await action(context, INVOKE_ACTION, {
    pathParameters: { workspaceId },
    body: {
      target: { identity: { serverId: FIRST_PARTY_SERVER_ID, toolName } },
      operationId: crypto.randomUUID(),
      arguments: args,
    },
  });
  if (!invoked.ok) return invoked;
  const parsed = ToolGatewayInvokeResponse.safeParse(invoked.body);
  if (!parsed.success)
    return {
      ok: false,
      result: failure("Opengeni returned an unexpected answer; retry."),
    };
  const result = parsed.data.result as CallToolResult;
  const text = (result.content ?? [])
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
  let value: unknown = text;
  try {
    value = JSON.parse(text);
  } catch {
    // Plain text answers stay text.
  }
  if (result.isError) return { ok: false, result: { content: result.content, isError: true } };
  return { ok: true, value, result: { content: result.content } };
}

function namedItems(body: unknown): Array<{ id: string; name: string }> {
  const found: Array<{ id: string; name: string }> = [];
  const visit = (value: unknown, depth: number) => {
    if (depth > 3 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.id === "string" && typeof record.name === "string") {
      found.push({ id: record.id, name: record.name });
      return;
    }
    for (const item of Object.values(record)) visit(item, depth + 1);
  };
  visit(body, 0);
  return found;
}

/** An id, or a name matched without regard to case, among what the caller can use. */
export async function resolveNamed(
  context: OrganizationActionContext,
  workspaceId: string,
  actionId: string,
  value: string,
  noun: string,
): Promise<{ ok: true; id: string } | { ok: false; result: CallToolResult }> {
  if (z.string().uuid().safeParse(value).success) return { ok: true, id: value };
  const listed = await action(context, actionId, {
    pathParameters: { workspaceId },
  });
  if (!listed.ok) return listed;
  const items = namedItems(listed.body);
  const wanted = value.trim().toLowerCase();
  const matches = items.filter((item) => item.name.trim().toLowerCase() === wanted);
  if (matches.length === 1) return { ok: true, id: matches[0]!.id };
  return {
    ok: false,
    result: failure(
      matches.length > 1
        ? `More than one ${noun} is named "${value}". Pass its id.`
        : `No ${noun} named "${value}" here.`,
      { available: (matches.length > 1 ? matches : items).slice(0, 50) },
    ),
  };
}

export function passthrough(
  name: string,
  title: string,
  description: string,
  input: z.ZodObject,
  readOnly: boolean,
  toolName: string,
  derive?: (
    args: Record<string, unknown>,
    context: OrganizationActionContext,
  ) => Record<string, unknown>,
): ToolSpec {
  return tool({
    name,
    title,
    description,
    input,
    readOnly,
    run: async (context, parsed) => {
      const { workspaceId: requested, ...rest } = parsed as Record<string, unknown>;
      return inWorkspace(context, requested as string | undefined, async (workspaceId) => {
        const called = await firstParty(
          context,
          workspaceId,
          toolName,
          derive ? derive(rest, context) : rest,
        );
        return called.result;
      });
    },
  });
}

/** Identical saves inside this window are one retried request. */
export const SAVE_RETRY_WINDOW_MS = 60 * 60 * 1000;

export type PutTarget = { putUrl: string; requiredHeaders?: Record<string, string> };

export function putTarget(value: unknown): PutTarget | null {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  if (typeof record?.putUrl !== "string") return null;
  const headers = record.requiredHeaders;
  return {
    putUrl: record.putUrl,
    ...(headers && typeof headers === "object"
      ? { requiredHeaders: headers as Record<string, string> }
      : {}),
  };
}

export function uploadFailed(what: string, status: number | undefined, selfUpload: string) {
  const retrySafe = status === undefined || status >= 500 || status === 429;
  return failure(
    `Uploading ${what} failed${status ? ` (${status})` : ""}. ${retrySafe ? "Retry, or " : ""}${selfUpload}`,
    { retrySafe },
  );
}
