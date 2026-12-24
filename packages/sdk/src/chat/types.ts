import type { FetchLike } from "../client";
import type { Chats } from "../chats";
import type { WorkspaceIdResolverOptions } from "../tenant-workspaces";
import type {
  CreateSessionRequest,
  AgentConfigRequest,
  HumanInputAnswer,
  LatencyMode,
  ReasoningEffort,
  SessionEvent,
  Session,
  SessionSkill,
  ToolRef,
} from "../types";

/** Which other sessions the agent may reach from this one. */
export type ChatAgentAccess = "session" | "user" | "workspace";

/**
 * Compatibility option for personal or workspace Knowledge. `false` initializes
 * Knowledge authoring to Off; authorized retrieval remains available. Omitted
 * follows `chats`: private with a user, or legacy reach-based defaults without one.
 * Task notes cover temporary session-tree data.
 */
export type ChatMemory = "user" | "workspace" | false;

export type OpenGeniOptions = {
  /** Organization API key. Keep it on the server. */
  apiKey: string;
  /**
   * The organization (account) id that owns every workspace. Optional: when
   * omitted it is read once from the API key.
   */
  organizationId?: string | undefined;
  /** Defaults to `https://app.opengeni.ai`. */
  baseUrl?: string | undefined;
  /**
   * The product identity used as the external-source label for tenant
   * workspaces and end users. Defaults to `"app"`.
   */
  source?: string | undefined;
  fetch?: FetchLike | undefined;
  /** Display name for a tenant workspace created on first use. Defaults to the tenant id. */
  workspaceName?: ((tenant: string) => string) | undefined;
  /**
   * Your users' permissions in the workspaces the SDK resolves for them. A
   * per-user workspace (`{ user }` alone, or `chats: "isolated"`) gets its one
   * owner from the SDK with these permissions. In a tenant workspace, setting
   * this makes the SDK add each user it resolves with exactly these
   * permissions before their first request; without it, Opengeni adds a user
   * on their first request. Both default to workspace read, session
   * create/read/control (including sending messages), file upload/read, and
   * per-session MCP attachment; per-user workspaces also let people connect
   * their own accounts (see `identities`). No admin permissions. Never
   * updates an existing membership: use `client.updateExternalWorkspaceMember`
   * for that.
   */
  memberPermissions?: WorkspaceIdResolverOptions["memberPermissions"];
  /**
   * Whether each of your users is their own Opengeni user (`per_user`: your
   * `resolve` returns a distinct `user` per person) or many of your users
   * share one (`shared`). It decides whether people may connect their own
   * accounts, such as Gmail, from the chat (`connections:personal`): a
   * personal connection belongs to the Opengeni user, so with a shared
   * identity everyone behind it could use it. Unset: per-user workspaces get
   * it and tenant workspaces do not; `per_user`: both do (the SDK then adds
   * tenant users itself); `shared`: neither. `memberPermissions` overrides it.
   */
  identities?: WorkspaceIdResolverOptions["identities"];
};

/**
 * Which workspace, in your own ids: `tenant` (one workspace per tenant),
 * neither (the `user`'s own workspace), or an explicit `workspaceId`.
 */
export type ChatTarget =
  | { tenant: string; workspaceId?: undefined }
  | { workspaceId: string; tenant?: undefined }
  | { user: string; tenant?: undefined; workspaceId?: undefined };

/**
 * A workspace in your own ids, for `og.workspaceId(...)`: `{ tenant }` (one
 * workspace per tenant), `{ user }` (one workspace per user), or
 * `{ workspaceId }`. Precedence: workspaceId, then tenant, then user.
 */
export type WorkspaceTarget = {
  tenant?: string | undefined;
  user?: string | undefined;
  workspaceId?: string | undefined;
};

export type ChatOptions = ChatTarget & {
  /**
   * Host-authenticated external user; resolved through server-side asUser().
   * Without a tenant or workspaceId, the user gets one workspace of their own.
   */
  user?: string | undefined;
  /**
   * Name and email Console shows for `user` (`asUser(user, { displayName, email })`).
   * Display only; the latest sent wins and an omitted field keeps the stored one.
   */
  userProfile?: { displayName?: string | undefined; email?: string | undefined } | undefined;
  /** Stable conversation id; the session id is derived from it deterministically. */
  conversation: string;
  /** Prefer the actual Opengeni session ID for shared or existing conversations.
   * The acting user is independent of the conversation's identity. */
  sessionId?: string | undefined;
  /**
   * Private (default with a user) uses personal Knowledge and session-only reach;
   * shared uses workspace Knowledge/reach, isolated adds a workspace per tenant/user.
   * Without a user, omission keeps workspace visibility, session reach and Knowledge off.
   */
  chats?: Chats | undefined;
  /** Agent identity, capabilities and instructions; implicit markdown falls back on older servers. */
  agent?: AgentConfigRequest | undefined;
  /** Explicit agent reach overrides the `chats` default. */
  agentAccess?: ChatAgentAccess | undefined;
  memory?: ChatMemory | undefined;
  model?: string | undefined;
  instructions?: string | undefined;
  skills?: SessionSkill[] | undefined;
  tools?: ToolRef[] | undefined;
  /**
   * Raw create-request passthrough (for example `sandboxBackend: "none"` for a
   * pure chat). Explicit values win over facade-derived ones; the message and
   * identity/idempotency fields always come from the facade.
   */
  create?: Partial<CreateSessionRequest> | undefined;
};

/** A turn stopped to wait for a human decision. */
export type ChatPending = {
  kind: "approval" | "human_input";
  /** The id to pass back through `chat.respond`. */
  requestId: string;
  /** Tool name for an approval; null for structured human input. */
  name: string | null;
  /** The producer's exact payload (approval entry or human-input request). */
  payload: unknown;
};

export type ChatReplyStatus = "completed" | "pending" | "cancelled";

export type ChatReply = {
  text: string;
  sessionId: string;
  workspaceId: string;
  turnId: string | null;
  /** `pending` waits on `chat.respond`; `cancelled` carries the text produced before the cancel. */
  status: ChatReplyStatus;
  /** Set when the turn is waiting on `chat.respond` instead of finished. */
  pending: ChatPending | null;
  /** A non-destructive completion without a model-authored final answer. */
  emptyFinalReply?: true;
  /** Display this informational notice when emptyFinalReply is present. */
  notice?: string;
  /**
   * Set by `chat.respond` when this answer to a question was not used: somebody else `answered`
   * first, or the question expired or was withdrawn (`closed`). The reply is to the earlier answer.
   */
  answerNotUsed?: "answered" | "closed";
  /** Every event consumed while folding this turn. */
  events: SessionEvent[];
  toString(): string;
};

export type ChatToolStatus = "started" | "completed" | "failed";

export type ChatChunk =
  | { type: "text"; text: string }
  | {
      type: "tool";
      name: string;
      status: ChatToolStatus;
      callId?: string | undefined;
      input?: unknown;
    }
  | { type: "pending"; pending: ChatPending }
  | { type: "done"; reply: ChatReply };

export type ChatMessage = {
  role: "user" | "assistant";
  text: string;
  sequence: number;
};

/** Durable text and unresolved decisions restored when a chat is reopened. */
export type ChatSnapshot = {
  messages: ChatMessage[];
  pending: ChatPending[];
  status: Session["status"] | null;
};

export type ChatRespondInput =
  | { requestId: string; decision: "approve" | "reject"; message?: string | undefined }
  | { requestId: string; answers: HumanInputAnswer[] }
  | { requestId: string; skip: true };

/** One earlier message from the product's own history, imported as context on the first send. */
export type ChatImportedMessage = { role: "user" | "assistant" | "system"; text: string };

export type ChatSendOptions = {
  signal?: AbortSignal | undefined;
  /** Supersede the current inference instead of queueing behind it. */
  steer?: boolean | undefined;
  /**
   * Earlier messages the product already holds, oldest first. Used only when
   * this send creates the session: they become the first message's
   * `modelContext` (skipped when `create.modelContext` was supplied), trimmed
   * from the oldest end to 30,000 characters. Never resent on later turns:
   * after the first message Opengeni owns the history.
   */
  importedHistory?: ChatImportedMessage[] | undefined;
  /** Model for this message's turn; omitted keeps the session's current policy. */
  model?: string | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
  latencyMode?: LatencyMode | undefined;
  /**
   * Model-visible application context for this one message (for example the
   * page or record the user is looking at). Not shown in the transcript and not
   * secret. On the creating message it is combined with imported history.
   */
  modelContext?: string | undefined;
};

export type ChatSessionListOptions = ChatTarget & {
  user?: string | undefined;
  /** Match the chat's mode; isolated lists that user's separate workspace. */
  chats?: Chats | undefined;
  limit?: number | undefined;
};

/** A turn ended without a usable reply, or the facade was misused. */
export class OpenGeniChatError extends Error {
  readonly code: string;
  readonly event: SessionEvent | null;

  constructor(code: string, message: string, event: SessionEvent | null = null) {
    super(message);
    this.name = "OpenGeniChatError";
    this.code = code;
    this.event = event;
  }
}
