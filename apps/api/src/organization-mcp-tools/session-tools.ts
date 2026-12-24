import { createHash } from "node:crypto";
import { z } from "zod";
import type { OrganizationActionContext } from "../organization-mcp/caller";
import {
  action,
  callerKey,
  failure,
  firstParty,
  inWorkspace,
  listWorkspaces,
  passthrough,
  resolveNamed,
  stableUuid,
  tool,
  webOrigin,
} from "./call-context";
import {
  DELEGATE_RETRY_WINDOW_MS,
  DelegateInput,
  SessionControlInput,
  SessionEventsInput,
  SessionGetInput,
  SessionSendInput,
  SessionsListInput,
  WAIT_MAX_SECONDS,
  WaitForInput,
  WorkspaceOnlyInput,
  WorkspaceUseInput,
} from "./inputs";
import { json } from "../organization-mcp/results";

function chatUrl(context: OrganizationActionContext, workspaceId: string, sessionId: string) {
  return new URL(`/workspaces/${workspaceId}/sessions/${sessionId}`, webOrigin(context)).href;
}

function repositoryUri(value: string): string | null {
  const trimmed = value.trim().replace(/\.git$/u, "");
  if (/^[\w.-]+\/[\w.-]+$/u.test(trimmed)) return `https://github.com/${trimmed}`;
  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" ? url.href.replace(/\/$/u, "") : null;
  } catch {
    return null;
  }
}

function sessionIdOf(body: unknown): string | null {
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  const session = record?.session as { id?: unknown } | undefined;
  if (typeof session?.id === "string") return session.id;
  return typeof record?.id === "string" ? record.id : null;
}

/* ----------------------------------------------------------------- tools */

export const workspacesList = tool({
  name: "workspaces_list",
  title: "List workspaces",
  description:
    "List the Opengeni workspaces this connection reaches, marking this connection's default.",
  input: z.object({}).strict(),
  readOnly: true,
  run: async (context) => {
    const listed = await listWorkspaces(context);
    if (!listed.ok) return listed.result;
    const fallback = context.connection?.settings.defaultWorkspaceId ?? null;
    return json({
      workspaces: listed.workspaces.map((workspace) => ({
        ...workspace,
        ...(workspace.id === fallback ? { default: true } : {}),
      })),
    });
  },
});

export const workspaceUse = tool({
  name: "workspace_use",
  title: "Use a workspace by default",
  description:
    "Make a workspace this connection's default, so tools that take workspaceId use it when you leave it out.",
  input: WorkspaceUseInput,
  readOnly: false,
  run: async (context, args) => {
    const listed = await listWorkspaces(context);
    if (!listed.ok) return listed.result;
    const workspace = listed.workspaces.find((each) => each.id === args.workspaceId);
    if (!workspace)
      return failure("This connection can't reach that workspace.", {
        workspaces: listed.workspaces,
      });
    if (!context.connection)
      return failure(
        "Only a connection made with Opengeni sign-in keeps a default workspace. Pass workspaceId on each call instead.",
      );
    await context.connection.setDefaultWorkspace(workspace.id);
    return json({ defaultWorkspace: workspace });
  },
});

export const agentsList = tool({
  name: "agents_list",
  title: "List agents",
  description: "List the agents you can delegate to in a workspace, with their ids and names.",
  input: WorkspaceOnlyInput,
  readOnly: true,
  run: async (context, args) =>
    inWorkspace(context, args.workspaceId, async (workspaceId) => {
      const listed = await action(context, "listAgents", {
        pathParameters: { workspaceId },
      });
      return listed.ok ? json(listed.body) : listed.result;
    }),
});

export const sandboxEnvironmentsList = tool({
  name: "sandbox_environments_list",
  title: "List sandbox environments",
  description: "List the sandbox environments a delegated chat can run in.",
  input: WorkspaceOnlyInput,
  readOnly: true,
  run: async (context, args) =>
    inWorkspace(context, args.workspaceId, async (workspaceId) => {
      const listed = await action(context, "listRigs", {
        pathParameters: { workspaceId },
      });
      return listed.ok ? json(listed.body) : listed.result;
    }),
});

export const delegate = tool({
  name: "delegate",
  title: "Delegate to Opengeni",
  description:
    "Hand a task to an Opengeni agent in the cloud. Starts a chat and returns its id, link and a cursor; follow it with wait_for. Optional: an agent, a repository and branch, a sandbox environment. Retrying the same request never starts a second chat. Stopping your own wait doesn't stop the chat.",
  input: DelegateInput,
  readOnly: false,
  run: async (context, args) =>
    inWorkspace(context, args.workspaceId, async (workspaceId) => {
      let agentId: string | undefined;
      if (args.agent) {
        const agent = await resolveNamed(context, workspaceId, "listAgents", args.agent, "agent");
        if (!agent.ok) return agent.result;
        agentId = agent.id;
      }
      let rigId: string | undefined;
      if (args.sandboxEnvironment) {
        const rig = await resolveNamed(
          context,
          workspaceId,
          "listRigs",
          args.sandboxEnvironment,
          "sandbox environment",
        );
        if (!rig.ok) return rig.result;
        rigId = rig.id;
      }
      let resources: unknown[] = [];
      if (args.repository) {
        const uri = repositoryUri(args.repository);
        if (!uri) return failure("Pass the repository as owner/name or its https URL.");
        resources = [{ kind: "repository", uri, ref: args.branch ?? "HEAD" }];
      } else if (args.branch) {
        return failure("Pass repository with branch.");
      }
      let visibility = args.visibility;
      if (!visibility) {
        // The person's default, which is Workspace wherever Only me isn't
        // available to this caller.
        const capabilities = await action(context, "getSessionTenancyCreateCapabilities", {
          pathParameters: { workspaceId },
        });
        const fallback =
          capabilities.ok &&
          (capabilities.body as { defaultVisibility?: unknown })?.defaultVisibility === "private" &&
          (capabilities.body as { canCreatePrivate?: unknown })?.canCreatePrivate === true
            ? "private"
            : "workspace";
        visibility = fallback;
      }
      const idempotencyKey =
        args.idempotencyKey ??
        `mcp-delegate:${createHash("sha256")
          .update(
            JSON.stringify([
              callerKey(context),
              workspaceId,
              Math.floor(Date.now() / DELEGATE_RETRY_WINDOW_MS),
              args.message,
              agentId ?? null,
              resources,
              rigId ?? null,
              args.title ?? null,
              // What was asked, not the looked-up default, so a retry whose
              // lookup failed still finds the first chat.
              args.visibility ?? "default",
            ]),
          )
          .digest("hex")}`;
      const created = await action(context, "createSession", {
        pathParameters: { workspaceId },
        body: {
          initialMessage: args.message,
          idempotencyKey,
          visibility,
          ...(agentId ? { agentId } : {}),
          ...(rigId ? { rigId } : {}),
          ...(resources.length > 0 ? { resources } : {}),
          ...(args.title ? { profile: { title: args.title } } : {}),
        },
      });
      if (!created.ok) {
        // The same key never starts a second chat, so repeating is safe.
        const result = created.result;
        const text = result.content[0]?.type === "text" ? result.content[0].text : "";
        let details: Record<string, unknown> = {};
        try {
          details = JSON.parse(text) as Record<string, unknown>;
        } catch {
          details = { error: text };
        }
        // retrySafe: repeating with this key never starts a second chat.
        // retryable: whether repeating could help (the route's own verdict).
        const status = created.status;
        const retryable =
          typeof details.retryable === "boolean"
            ? details.retryable
            : status === undefined || status >= 500 || status === 409 || status === 429;
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ...details,
                idempotencyKey,
                retrySafe: true,
                retryable,
              }),
            },
          ],
          isError: true,
        };
      }
      const sessionId = sessionIdOf(created.body);
      if (!sessionId)
        return failure(
          "Opengeni didn't return the chat's id; retry with the same idempotencyKey.",
          { idempotencyKey, retrySafe: true },
        );
      const replayed = (created.body as { replayed?: unknown })?.replayed === true;
      return json({
        sessionId,
        workspaceId,
        url: chatUrl(context, workspaceId, sessionId),
        visibility,
        cursor: 0,
        idempotencyKey,
        ...(replayed ? { replayed: true } : {}),
        next: "Call wait_for with this sessionId and cursor until done is true.",
      });
    }),
});

type WaitEvent = {
  sequence: number;
  type: string;
  turnId?: string | null;
  contentComplete?: boolean;
  status?: string;
  text?: string | null;
  failure?: unknown;
  result?: unknown;
};

/** What a completion wait's events mean for the person waiting. */
export function waitState(
  events: readonly WaitEvent[],
  turnId?: string,
): {
  state: "done" | "failed" | "needs_attention" | "running";
  event?: WaitEvent;
  /** The turn to pass next time; none once the turn was merged into another. */
  turnId?: string | undefined;
} {
  // A turn merged into a later one hands its answer to that turn.
  const followed =
    turnId && !events.some((event) => event.turnId === turnId && event.type === "turn.superseded")
      ? turnId
      : undefined;
  for (const event of [...events].reverse()) {
    // A follow-up's own turn: an earlier turn ending isn't its answer.
    if (followed && event.turnId && event.turnId !== followed) continue;
    // Waiting for model capacity needs nobody; it resumes on its own.
    if (event.type.includes("capacity")) return { state: "running", event, turnId: followed };
    if (event.type === "turn.completed") return { state: "done", event, turnId: followed };
    if (
      event.type === "turn.failed" ||
      event.type === "turn.cancelled" ||
      event.type === "rig.setup.failed"
    )
      return { state: "failed", event, turnId: followed };
    if (event.type !== "turn.superseded")
      return { state: "needs_attention", event, turnId: followed };
  }
  return { state: "running", turnId: followed };
}

export const waitFor = tool({
  name: "wait_for",
  title: "Wait for a chat",
  description: `Wait up to ${WAIT_MAX_SECONDS} seconds for a delegated chat. done is true when its turn finished with a final answer (finalAnswer). Otherwise call again with the returned cursor. needs_attention means the person has to answer or approve something in the chat (url). After session_send, pass its turnId, and then the turnId each answer returns.`,
  input: WaitForInput,
  readOnly: true,
  run: async (context, args) =>
    inWorkspace(context, args.workspaceId, async (workspaceId) => {
      const waited = await firstParty(context, workspaceId, "session_wait", {
        targets: [{ sessionId: args.sessionId, afterSequence: args.cursor }],
        waitFor: "completion",
        includeOwnPendingUpdates: false,
        maxWaitSeconds: args.maxWaitSeconds,
      });
      if (!waited.ok) return waited.result;
      const value = waited.value as {
        changed?: Array<{
          sessionId: string;
          latestSequence?: number;
          events?: WaitEvent[];
        }>;
        timedOut?: boolean;
      };
      const target = value.changed?.find((each) => each.sessionId === args.sessionId);
      const events = target?.events ?? [];
      const { state, event, turnId } = waitState(events, args.turnId);
      return json({
        sessionId: args.sessionId,
        state,
        done: state === "done",
        ...(state === "done" && (event?.text || event?.result !== undefined)
          ? { finalAnswer: event.text || event.result }
          : {}),
        ...(state === "done" && !(event?.text || event?.result !== undefined)
          ? { note: "The turn finished without a written answer; session_events has its results." }
          : {}),
        ...(state === "done" && event?.contentComplete === false
          ? {
              note: "finalAnswer is shortened; read the full answer with session_events (view results).",
            }
          : {}),
        ...(state !== "done" && state !== "running" && event
          ? {
              event: {
                type: event.type,
                status: event.status,
                text: event.text ?? null,
                failure: event.failure ?? null,
              },
            }
          : {}),
        cursor: target?.latestSequence ?? args.cursor,
        // Pass it on the next call; gone once the turn merged into a later one.
        ...(turnId ? { turnId } : {}),
        url: chatUrl(context, workspaceId, args.sessionId),
      });
    }),
});

export const sessionSend = tool({
  name: "session_send",
  title: "Send to a chat",
  description:
    "Send a follow-up message to an Opengeni chat. Returns a cursor and turnId for wait_for that skip earlier answers. Retrying sends it once: the same text within the hour is a retry unless you pass a new idempotencyKey.",
  input: SessionSendInput,
  readOnly: false,
  run: async (context, args) =>
    inWorkspace(context, args.workspaceId, async (workspaceId) => {
      const before = await firstParty(context, workspaceId, "session_get", {
        sessionId: args.sessionId,
      });
      if (!before.ok) return before.result;
      const cursor = Number((before.value as { lastSequence?: unknown })?.lastSequence ?? 0);
      const idempotencyKey =
        args.idempotencyKey ??
        // Not the cursor: sending appends events, so a retry after a lost
        // answer would read a new one and send the message twice.
        stableUuid(
          "mcp-session-send",
          callerKey(context),
          workspaceId,
          args.sessionId,
          String(Math.floor(Date.now() / DELEGATE_RETRY_WINDOW_MS)),
          args.mode,
          args.message,
        );
      const sent = await firstParty(
        context,
        workspaceId,
        args.mode === "steer" ? "session_steer" : "session_queue_message",
        { sessionId: args.sessionId, text: args.message, idempotencyKey },
      );
      if (!sent.ok) return sent.result;
      // The turn this message runs in, so wait_for skips a turn already running.
      const resource = (sent.value as { resource?: { type?: unknown; id?: unknown } })?.resource;
      const turnId =
        resource?.type === "session_turn" && typeof resource.id === "string"
          ? resource.id
          : undefined;
      // An earlier call with this key already sent it: its turn may have
      // finished before the current cursor, so wait from the start.
      const replayed = (sent.value as { outcome?: unknown })?.outcome === "replayed";
      return json({
        sessionId: args.sessionId,
        cursor: replayed ? 0 : Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0,
        ...(turnId ? { turnId } : {}),
        idempotencyKey,
        ...(replayed
          ? {
              replayed: true,
              note: "This message was already sent in the last hour, so it wasn't sent again. Pass a new idempotencyKey to send the same text again.",
            }
          : {}),
        receipt: sent.value,
        url: chatUrl(context, workspaceId, args.sessionId),
        next: turnId
          ? "Call wait_for with this sessionId, cursor and turnId until done is true."
          : "Call wait_for with this sessionId and cursor until done is true.",
      });
    }),
});

// Pausing or resuming twice ends in the same state, so each call gets its own
// key: a derived one would turn pause, resume, pause into a replayed pause.
const controlKey = (_operation: string) => (args: Record<string, unknown>) => ({
  ...args,
  idempotencyKey: (args.idempotencyKey as string | undefined) ?? crypto.randomUUID(),
});

export const sessionsList = passthrough(
  "sessions_list",
  "List chats",
  "List Opengeni chats in a workspace (id, title, status, goal), newest activity first.",
  SessionsListInput,
  true,
  "sessions_list",
);

export const sessionGet = passthrough(
  "session_get",
  "Get a chat",
  "Read one Opengeni chat: status, goal, queue and active turn.",
  SessionGetInput,
  true,
  "session_get",
);

export const sessionEvents = passthrough(
  "session_events",
  "Read a chat's messages",
  "Read a chat's messages and results, page by page (after is a cursor).",
  SessionEventsInput,
  true,
  "session_events",
);

export const sessionPause = passthrough(
  "session_pause",
  "Pause a chat",
  "Pause an Opengeni chat in the cloud. Stopping your own wait doesn't; this does.",
  SessionControlInput,
  false,
  "session_pause",
  controlKey("pause"),
);

export const sessionResume = passthrough(
  "session_resume",
  "Resume a chat",
  "Resume a paused Opengeni chat.",
  SessionControlInput,
  false,
  "session_resume",
  controlKey("resume"),
);
