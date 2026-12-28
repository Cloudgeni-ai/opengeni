import type { ExternalActorStatedMembership } from "@opengeni/contracts/external-identities";
import type { Chats } from "../chats";
import type { OpenGeniEmbeddingClient } from "../embedding-client";
import type { WorkspaceIdOptions, WorkspaceIdTarget } from "../tenant-workspaces";
import type { TextChoices } from "../text-choices";
import type {
  CreateSessionRequest,
  FileResourceRef,
  LatencyMode,
  ReasoningEffort,
  SessionMcpCredentialUpdateInput,
} from "../types";

/**
 * The product relay: Opengeni's API, served from the product's own origin to
 * the product's signed-in users.
 *
 * Mount the handler at a catch-all route (for example `/api/opengeni/*`) and
 * point an unmodified browser `OpenGeniClient({ baseUrl: "/api/opengeni" })`,
 * or any packaged Opengeni UI, at it. On every request the host's `resolve`
 * hook names the user; the relay pins the request to that user's workspace and
 * forwards it to Opengeni as that user (`asUser`), never with the organization
 * key's own authority. Opengeni's permissions for that user decide what the
 * request may do, exactly as they do in Opengeni's own app; the organization
 * key's permissions cap them for every user of the product.
 *
 * What the relay adds is only what the product's server owns: who the user is
 * and which workspace they use (`resolve`, `chats`), how chats are set up when
 * the server builds them (`createSession`, `toolServer`), what the server adds
 * to each message and admits before work starts (`beforeForwardMessage`),
 * which chats a user may open (`authorizeSession`), any routes it keeps closed
 * (`refuse`), and what it records once Opengeni has answered (`afterForward`).
 */

export type ProxyClient = OpenGeniEmbeddingClient;

/** The `@opengeni/sdk/chat` `Opengeni` facade, structurally. */
export type ProxyFacade = {
  readonly client: ProxyClient;
  readonly source: string;
  workspaceId(target: { tenant: string }): Promise<string>;
  workspaceIdFor?(target: WorkspaceIdTarget, options: WorkspaceIdOptions): Promise<string>;
};

/**
 * Who the authenticated request acts as, in your own ids. Never derive any of
 * it from the request body or path. `{ user, tenant }`: one workspace per
 * tenant. `{ user }`: one workspace per user. `{ user, workspaceId }`: your
 * own workspace. Tenant and per-user mapping require the `Opengeni` facade
 * from `@opengeni/sdk/chat`; workspaces are created on first use. A tenant
 * workspace's signed-in user is added with the facade's `memberPermissions`
 * when those are set, else by Opengeni on their first request.
 */
export type SessionProxyResolution = (
  | { workspaceId: string; tenant?: undefined }
  | { tenant: string; workspaceId?: undefined }
  | { tenant?: undefined; workspaceId?: undefined }
) & {
  /** Host-authenticated external user id; every call runs through `asUser(user)`. */
  user: string;
  /** External identity source. Defaults to the facade's `source`, else `"default"`. */
  source?: string | undefined;
  /**
   * The user's membership as your app knows it right now, forwarded as
   * `asUser(user, { membership })`. On every workspace-scoped request the
   * user's grant in that shared workspace becomes exactly these permissions
   * before the request is authorized (created if missing, changed only when
   * it differs). Omit it to use the stored grant. Removing a user stays an
   * explicit revoke.
   */
  membership?: ExternalActorStatedMembership | undefined;
  /**
   * Name Console shows for the user, for example "Ada Lovelace", forwarded as
   * `asUser(user, { displayName })`. Display only; the latest sent wins and
   * omitting it keeps the stored one.
   */
  displayName?: string | undefined;
  /** Email Console shows for the user, as given (not verified). Same rules as `displayName`. */
  email?: string | undefined;
  /**
   * The user is an anonymous visitor your product has not signed in, for
   * example a website visitor keyed by a cookie. Visitors cannot upload
   * files unless the handler sets `visitorUploads: true`; everything else is
   * unchanged.
   */
  visitor?: boolean | undefined;
};

/** Host auth hook: return the resolution, or a `Response` (for example 401) to reject. */
export type SessionProxyResolve = (
  request: Request,
) => Promise<SessionProxyResolution | Response> | SessionProxyResolution | Response;

export type SessionProxyContext = {
  request: Request;
  workspaceId: string;
  user: string;
  source: string;
  /** The `asUser` client the relay uses for this request. */
  client: ProxyClient;
  /**
   * The Opengeni route in the resolved workspace this request acts on. Absent
   * only for the bootstrap reads outside the workspace (`GET /v1/workspaces`,
   * `GET /v1/access/me`, `GET /v1/config/client`), the credits checkout read
   * (`GET /v1/billing/checkout/{id}`) and the user's inbox.
   */
  route?: SessionProxyRoute | undefined;
};

/**
 * One Opengeni route in the resolved workspace that the relay is about to
 * forward, for {@link SessionProxyHandlerOptions.refuse}.
 */
export type SessionProxyRoute = {
  method: string;
  /**
   * Path segments after `/v1/workspaces/{workspaceId}`, decoded: `[]` for the
   * workspace itself, `["sessions", "<id>", "archive"]` for a chat's archive.
   */
  segments: readonly string[];
  /** The chat in the path, a public relay's scoped query or intervention, or x-opengeni-session-id. */
  sessionId?: string | undefined;
};

/**
 * What the browser supplies when creating a chat while the server owns chat
 * setup (`createSession` is set), besides `modelContext`: as for follow-up
 * messages, `beforeForwardMessage` receives it as `browserContext`, and the
 * relay appends it (or what that hook returns in its place) after the
 * server's context. After the hook returns, the relay adds the
 * attached files to the created request (deduplicated by file id) and, when
 * `modelSelection` is not `false`, applies the browser's explicit model
 * choices over the hook's, exactly as follow-up messages carry them. Return a
 * `Response` from the hook to refuse an input.
 */
export type SessionProxyCreateInput = {
  /** Empty for a voice-first session; no initial user message is fabricated. */
  initialMessage: string;
  /** A voice-first chat that starts in live voice. */
  startMode?: "realtime" | undefined;
  /** Browser retry key; replay is scoped to the acting user by the API. */
  idempotencyKey?: string | undefined;
  /** Files attached to the first message (uploaded through this relay). */
  resources?: FileResourceRef[] | undefined;
  /** The user's model choice; only when `modelSelection` is not `false`. */
  model?: string | undefined;
  /** The user's reasoning choice; only when `modelSelection` is not `false`. */
  reasoningEffort?: ReasoningEffort | undefined;
  /** The user's latency choice; only when `modelSelection` is not `false`. */
  latencyMode?: LatencyMode | undefined;
};

/**
 * Which browser action is about to forward a user message or response, or to
 * start the agent working again without one.
 */
export type SessionProxyMessageInput = {
  /** Absent for `create`. */
  sessionId?: string | undefined;
  /** An empty voice-first session shell, not an initial model-producing turn. */
  startMode?: "realtime" | undefined;
  /**
   * - `create`, `send`, `steer` and `submit` (a saved composer draft, sent or
   *   steered) carry a new message: `modelContext` applies.
   * - `approval` and `answer` are the person's decision on a tool call and
   *   their reply to the agent's question.
   * - `resume` (a paused chat), `retry` (a failed turn) and `queue-steer` (a
   *   queued message moved into the running turn) start work without new text.
   * `realtime` is live voice: once when a call starts (refuse it, or rotate
   * MCP credentials), and once for each finalized transcript or spoken request
   * before its batch is saved (refuse the batch, or decide the entry's
   * context; `realtimeKind` names the entry).
   */
  delivery:
    | "create"
    | "send"
    | "steer"
    | "submit"
    | "approval"
    | "answer"
    | "resume"
    | "retry"
    | "queue-steer"
    | "realtime";
  /**
   * The browser's key for this action (`clientEventId`, or `idempotencyKey`
   * for `create`). Opengeni accepts an action once per key, so a retry carries
   * the same key: use it to make your own bookkeeping (billing, context)
   * idempotent. For a voice entry, the entry's `operationId`. Absent when the
   * browser sent none.
   */
  clientEventId?: string | undefined;
  /**
   * The model context the browser attached to this message or voice entry
   * (for example the page, record or selection it was sent from). It is the
   * browser's claim, unverified. The relay forwards it after your own
   * `modelContext` unless you return `browserContext`. Absent when the
   * browser sent none.
   */
  browserContext?: string | undefined;
  /** For a live voice entry, which kind of entry is about to be saved. */
  realtimeKind?: "user_transcript" | "assistant_transcript" | "delegation_call" | undefined;
};

/** Server-side additions the host attaches to one forwarded user message or response. */
export type SessionProxyMessageExtras = {
  /**
   * Model-visible context for this message (current page, time zone, today's
   * date). Placed before any context the browser sent. Not secret. Ignored for
   * approval decisions and human-input responses, which are not new messages,
   * and when a live voice call starts. Keep it stable for the same message:
   * a retried voice entry must carry the same context to be accepted.
   */
  modelContext?: string | undefined;
  /**
   * What the model gets in place of the browser's `browserContext`: omit it
   * to keep the browser's context as sent, return a string to replace it (for
   * example the validated, normalized form your product accepts), or `null`
   * to drop it. Return a `Response` instead to refuse a malformed claim. Keep
   * it the same for a retry with the same `clientEventId`.
   */
  browserContext?: string | null | undefined;
  /**
   * Header-only credential rotation for MCP servers already attached to the
   * session (for example a fresh short-lived per-user bearer), applied
   * atomically as the message or response is accepted. Ignored for `create`,
   * where the `createSession` hook sets the initial headers.
   */
  mcpCredentialUpdates?: SessionMcpCredentialUpdateInput[] | undefined;
};

/**
 * Your product's own MCP tool server, attached to every chat this relay
 * creates with a per-user bearer token. Verify it on every MCP request with
 * `verifyToolRequest` from `@opengeni/sdk/tool-auth`. Tools always act as the
 * chat's creator: in a shared chat, other members' messages do not change it.
 */
export type SessionProxyToolServer = {
  /**
   * Public HTTPS URL of your MCP endpoint, e.g. `https://app.example.com/api/mcp`.
   * Defaults to `OPENGENI_TOOL_SERVER_URL`, which `verifyToolRequest` also reads.
   */
  url?: string | undefined;
  /** Session MCP server id (model-facing tool prefix). Defaults to `"app"`. */
  id?: string | undefined;
  /** Display name. */
  name?: string | undefined;
  /**
   * Tools the user must approve before each call: list your write tools here
   * (unprefixed MCP tool names), or `true` for every tool. Others run directly.
   */
  approvals?: { ask: string[] | true } | undefined;
  /**
   * Tools the agent has from the first model request, so everyday reads (for
   * example search and get-by-id) need no `tool_search` round trip: unprefixed
   * MCP tool names, or `true` for every tool. Other tools stay searchable. Keep
   * the list short and stable: every listed schema is part of each request.
   */
  eager?: string[] | true | undefined;
  /** Token signing secret. Defaults to `OPENGENI_API_KEY`; `verifyToolRequest` must use the same. */
  secret?: string | undefined;
  /** Token lifetime in seconds. Defaults to 24 hours; refreshed on every message, approval, and answer. */
  ttlSeconds?: number | undefined;
};

export type SessionProxyHandlerOptions = {
  /**
   * Opt into a public wire contract at /v1/text-choices/… . Requires
   * createSession or existingSessionsOnly. Use createTextChoiceFetch in the web or native client.
   * The normal /v1 routes are not served by this handler in this mode.
   */
  textChoices?: TextChoices | undefined;
  /**
   * Private (default) uses personal Knowledge and session-only reach; shared uses
   * workspace Knowledge and reach. Isolated also gives each user their own tenant workspace.
   * With `createSession` these are the server's choice for every chat; without
   * it they fill in what the browser's create request leaves out.
   */
  chats?: Chats | undefined;
  /** Mandatory host auth hook, called on every request. */
  resolve: SessionProxyResolve;
  /**
   * Host CSRF/session policy for non-GET requests. Without it the relay
   * rejects `Sec-Fetch-Site: cross-site` requests and the content types a
   * cross-site HTML form can send (`text/plain`,
   * `application/x-www-form-urlencoded`). Cookie-authenticated hosts should
   * supply their existing CSRF check.
   */
  authorizeMutation?: ((request: Request) => boolean | Promise<boolean>) | undefined;
  /**
   * Optional product-level chat check (for example "this ticket's chat belongs
   * to this user"), run for every `sessions/{id}/...` route and for requests
   * that name a chat in `x-opengeni-session-id`. Opengeni still enforces
   * membership and private visibility on every call.
   */
  authorizeSession?:
    | ((sessionId: string, context: SessionProxyContext) => boolean | Promise<boolean>)
    | undefined;
  /**
   * Server-owned chat setup. When set, the browser supplies only
   * {@link SessionProxyCreateInput}; this hook returns the complete create
   * request (agent, tools, MCP servers, Skills, instructions, model policy), and
   * the relay refuses the routes that would change that setup afterwards: a
   * chat's agent, tool policy, Skills, usage limit, visibility,
   * active sandbox and Codex account, forks, and `chat/completions`.
   *
   * Without it, the browser creates chats with Opengeni's own create request,
   * limited by the user's permissions. An organization agent is named only
   * here: a browser-sent `agent` key or `{ ref }` and `agentOverrides` are
   * dropped.
   */
  createSession?:
    | ((
        input: SessionProxyCreateInput,
        context: SessionProxyContext,
      ) => CreateSessionRequest | Response | Promise<CreateSessionRequest | Response>)
    | undefined;
  /**
   * Called before every forwarded user message (send, steer, composer submit,
   * and browser-started create), approval decision, human-input answer, every
   * request that starts the agent working again without a message (resume,
   * retry, queue steer), and live voice start and transcript save
   * (`delivery: "realtime"`): every browser action that starts model work.
   * Return server-owned `modelContext` and what replaces the browser's own
   * context (`browserContext`; both for messages and voice transcripts only),
   * MCP credential rotations, or a `Response` to reject the action. For
   * actions without a message body, the relay applies the rotations before
   * forwarding.
   */
  beforeForwardMessage?:
    | ((
        input: SessionProxyMessageInput,
        context: SessionProxyContext,
      ) =>
        | SessionProxyMessageExtras
        | Response
        | undefined
        | Promise<SessionProxyMessageExtras | Response | undefined>)
    | undefined;
  /**
   * Keep routes closed that Opengeni would let this user reach. Return `true`
   * to answer 404 `route_not_allowed`, or your own `Response`. Prefer narrowing
   * the organization key's permissions or the members' roles: those apply to
   * every client, this only to the relay.
   */
  refuse?:
    | ((
        route: SessionProxyRoute,
        context: SessionProxyContext,
      ) => boolean | Response | undefined | Promise<boolean | Response | undefined>)
    | undefined;
  /**
   * Called with Opengeni's answer to every request the relay forwarded in the
   * resolved workspace, before the browser gets it: record what the product
   * keeps beside Opengeni (a file's owner from an upload's answer, a new chat's
   * id, a chat's last activity). Return a `Response` to answer the browser
   * instead, or nothing to pass Opengeni's answer on. Opengeni has already
   * acted: refusing here does not undo it. The response may be an event
   * stream; read only bodies of routes you recognize, from `response.clone()`.
   */
  afterForward?:
    | ((
        route: SessionProxyRoute,
        response: Response,
        context: SessionProxyContext,
        // `void` lets a record-only `async` hook end without `return undefined`.
      ) => Response | undefined | void | Promise<Response | undefined | void>)
    | undefined;
  /**
   * Attach your product's MCP tool server to every chat this relay creates,
   * authenticated as the resolved user. The relay mints the token, adds the
   * `mcpServers` entry (with its `eager` tools, or every tool when the request
   * lists explicit `tools`), and rotates the token on every send, steer,
   * submit, approval decision, and human-input answer by the chat's creator.
   */
  toolServer?: SessionProxyToolServer | undefined;
  /** Mount prefix, e.g. `/api/opengeni`. Defaults to everything before the first `/v1/`. */
  basePath?: string | undefined;
  /** Exact origin hosting the browser/computer viewers, e.g. `https://app.example.com`.
   * Attachment requests must come from this origin, which the Opengeni API
   * must also list in `OPENGENI_INTERACTION_VIEWER_ORIGINS`. */
  interactionViewerOrigin?: string | undefined;
  /** Maximum JSON body for the requests the relay reads (create and messages). Defaults to 1 MiB. */
  maxBodyBytes?: number | undefined;
  /**
   * Let anonymous visitors (`resolve` returned `visitor: true`) upload files.
   * Defaults to false: for a visitor the client config reports file uploads
   * off, so stock UIs hide the attach button, and the upload routes are
   * refused.
   */
  visitorUploads?: boolean | undefined;
  /**
   * Let the browser choose model, reasoning effort, and latency per message,
   * draft, or new chat (still limited by the workspace model catalog). When
   * false those choices are removed from messages and draft saves, and refused
   * on create. Saves use the actor's
   * server-owned draft policy (initially the session defaults). Submit must repeat
   * the saved policy unchanged as an integrity fence, not a new selection: the
   * API atomically checks the saved revision/content or replays the original
   * receipt. Defaults to true.
   * Pass `true` explicitly to also show end users the stock model picker
   * (`SessionConversation`/`OpenGeniChat` hide it unless asked).
   */
  modelSelection?: boolean | undefined;
  /**
   * The editable-artifact live socket URL the browser connects to directly,
   * when it differs from the relay client's own API URL (for example an
   * internal service address). Ticket-authenticated; never relayed.
   */
  editableLiveUrl?: string | undefined;
  /**
   * Event-stream heartbeat interval. Defaults to 5 seconds, under Bun.serve's
   * default 10-second `idleTimeout`, which otherwise closes a quiet stream.
   */
  heartbeatMs?: number | undefined;
};
