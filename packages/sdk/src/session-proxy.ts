import {
  SITE_FRAME_HEADER,
  SITE_FRAME_ID_HEADER,
  SITE_ID_HEADER,
  SITE_VERSION_HEADER,
  siteFrameFromHeaders,
  siteFrameOperation,
} from "@opengeni/contracts/site-session-http";
import { chatDefaults } from "./chats";
import { OpenGeniApiError } from "./errors";
import { SESSION_SCOPE_HEADER } from "./message-links";
import { getSessionProxyWorkspaceGrant } from "./session-proxy-client";
import { EDITABLE_ARTIFACT_LIVE_PATH, optionalLiveSocketUrl } from "./session-proxy/artifact-live";
import {
  MODEL_FIELDS,
  actionKey,
  browserCreateFields,
  browserPayload,
  clearSentNewSessionDraft,
  createInput,
  decidedBrowserContext,
  joinContext,
  keepsBrowserContext,
  keyed,
  sanitizeMessage,
  withBrowserContext,
  withBrowserCreateChoices,
  withoutBrowserOrgAgent,
} from "./session-proxy/browser-input";
import {
  hasRealtimeMessages,
  isRealtimeMessage,
  refreshSessionCredentials,
} from "./session-proxy/credentials";
import {
  errorJson,
  errorResponse,
  json,
  notAllowed,
  outcomeUnknown,
  reject,
} from "./session-proxy/rejections";
import { forwardedHeaders, relayResponse, withHeartbeat } from "./session-proxy/relay";
import { readJsonBody } from "./session-proxy/request-body";
import {
  CHECKOUT_SESSION_ID,
  DEFAULT_MAX_BODY_BYTES,
  PROXY_METHODS,
  SEGMENT,
  SERVER_OWNED_SESSION_ROUTES,
  SESSION_PROXY_DEFAULT_HEARTBEAT_MS,
  defaultMutationPolicy,
  isChatCompletions,
  isExactHttpOrigin,
  routeSegments,
} from "./session-proxy/routes";
import { normalizeToolServer, withToolServer } from "./session-proxy/tool-servers";
import type {
  ProxyClient,
  ProxyFacade,
  SessionProxyContext,
  SessionProxyHandlerOptions,
  SessionProxyMessageExtras,
  SessionProxyMessageInput,
  SessionProxyRoute,
} from "./session-proxy/types";
import {
  catalogAssetPath,
  clientConfig,
  isFacade,
  resolveWorkspace,
  scopedAccessContext,
} from "./session-proxy/workspace";
import { allowsChatRoute } from "./text-choice-routes";
import { TextChoiceRequest, textChoiceRoute } from "./text-choices";
import { mintToolToken } from "./tool-auth";
import type { CreateSessionRequest } from "./types";

export type {
  TextChoices,
  TextChoiceCatalog,
  TextChoicePolicy,
  TextChoiceInput,
  TextChoiceIdentity,
} from "./text-choices";
export {
  getSessionProxyArtifactAssociation,
  getSessionProxyWorkspaceGrant,
} from "./session-proxy-client";
export { artifactViewerCapability } from "./session-proxy/artifact-live";
export type {
  SessionProxyResolution,
  SessionProxyResolve,
  SessionProxyContext,
  SessionProxyRoute,
  SessionProxyCreateInput,
  SessionProxyMessageInput,
  SessionProxyMessageExtras,
  SessionProxyToolServer,
  SessionProxyHandlerOptions,
} from "./session-proxy/types";

/**
 * Create the product relay. Returns a web-standard
 * `(Request) => Promise<Response>` for Next.js route handlers, Hono, Bun.serve,
 * Cloudflare Workers, and similar hosts.
 */
export function createSessionProxyHandler(
  target: ProxyClient | ProxyFacade,
  options: SessionProxyHandlerOptions,
): (request: Request) => Promise<Response> {
  const service = isFacade(target) ? target.client : target;
  const defaultSource = isFacade(target) ? target.source : "default";
  // One rejected-key notice per handler (each handler holds one server key).
  const rejectedKeyNotice = { sent: false };
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const viewerOrigin = options.interactionViewerOrigin;
  if (viewerOrigin !== undefined && !isExactHttpOrigin(viewerOrigin)) {
    throw new TypeError("interactionViewerOrigin must be an exact http(s) origin without a path.");
  }
  // Null when the relay client has no absolute API URL and none is given:
  // the artifact viewer is then off.
  const editableLiveUrl = optionalLiveSocketUrl(
    options.editableLiveUrl ?? service.apiUrl(EDITABLE_ARTIFACT_LIVE_PATH),
    options.editableLiveUrl !== undefined,
  );
  const modelSelection = options.modelSelection ?? true;
  const heartbeatMs = options.heartbeatMs ?? SESSION_PROXY_DEFAULT_HEARTBEAT_MS;
  const serverOwnsSetup = options.createSession !== undefined;
  const choices = options.textChoices;
  if (
    choices &&
    (serverOwnsSetup === (choices.existingSessionsOnly === true) ||
      options.modelSelection !== undefined)
  ) {
    throw new TypeError(
      "textChoices requires createSession or existingSessionsOnly and replaces modelSelection.",
    );
  }
  if (serverOwnsSetup && choices?.features?.enabled.includes("sharing"))
    throw new TypeError("Sharing requires existingSessionsOnly; createSession owns visibility.");
  const chats = options.chats ?? "private";
  const defaults = chatDefaults(chats);
  const toolServer = options.toolServer ? normalizeToolServer(options.toolServer) : undefined;
  // Whether a session carries this relay's tool server (attachments are immutable).
  const toolSessions = new Map<string, Promise<string | null>>();
  // Canonical subject per external user, for the tool server's creator check.
  const subjects = new Map<string, Promise<string>>();
  const subjectOf = (client: ProxyClient, key: string): Promise<string> => {
    let subject = subjects.get(key);
    if (!subject) {
      subject = client.getAccessContext().then((access) => access.subjectId);
      subject.catch(() => subjects.delete(key));
      if (subjects.size >= 1_000) subjects.delete(subjects.keys().next().value!);
      subjects.set(key, subject);
    }
    return subject;
  };

  const serve = async (request: Request, text?: TextChoiceRequest): Promise<Response> => {
    try {
      const method = request.method;
      if (!PROXY_METHODS.includes(method)) {
        return new Response(null, {
          status: 405,
          headers: { Allow: PROXY_METHODS.join(", ") },
        });
      }
      const resolved = await options.resolve(request);
      if (resolved instanceof Response) return resolved;
      if (typeof resolved?.user !== "string" || !resolved.user) {
        // Never fall back to the organization key's service authority.
        return errorJson(401, "user_required", "Authentication required.");
      }
      const url = new URL(request.url);
      const reading = method === "GET" || method === "HEAD";
      if (reading && !text) {
        // Catalog logos beside connectors and tools; not user data.
        const asset = catalogAssetPath(url.pathname, options.basePath);
        if (asset) {
          try {
            const blob = await service.downloadCatalogAsset(asset, { signal: request.signal });
            return new Response(blob, {
              headers: {
                "Content-Type": blob.type,
                "Cache-Control": "public, max-age=3600",
                "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
                "X-Content-Type-Options": "nosniff",
              },
            });
          } catch {
            // Missing, malformed or not an image: the app shows its fallback mark.
            return notAllowed();
          }
        }
      }
      const segments = text ? text.segments : routeSegments(url.pathname, options.basePath);
      if (!segments) return notAllowed();

      if (!reading) {
        const allowed = options.authorizeMutation
          ? await options.authorizeMutation(request)
          : defaultMutationPolicy(request);
        if (!allowed) return errorJson(403, "mutation_denied", "Request denied.");
      }
      const source = resolved.source ?? defaultSource;
      const workspaceId = await resolveWorkspace(target, resolved, source, chats);
      const client = service.asUser(resolved.user, {
        source,
        ...(resolved.membership ? { membership: resolved.membership } : {}),
        ...(resolved.displayName ? { displayName: resolved.displayName } : {}),
        ...(resolved.email ? { email: resolved.email } : {}),
      });
      const context: SessionProxyContext = {
        request,
        workspaceId,
        user: resolved.user,
        source,
        client,
      };
      if (text) text.context = context;
      const call = { signal: request.signal };
      const query = Object.fromEntries(url.searchParams);
      const uploadsEnabled = resolved.visitor !== true || options.visitorUploads === true;

      const [root, ...rest] = segments;
      if (root === "inbox") {
        // The user's own inbox, as the user: its items in this workspace only,
        // and their inbox settings (`authorizeMutation` can keep those read-only).
        const listing = rest.length === 0 && reading;
        const item =
          rest.length === 2 && rest[0] === "items" && SEGMENT.test(rest[1]!) && method === "PATCH";
        const settings =
          rest.length === 1 && rest[0] === "settings" && (reading || method === "PUT");
        if (!listing && !item && !settings) return notAllowed();
        const inboxUrl = new URL(
          client.apiUrl(`/v1/${segments.map(encodeURIComponent).join("/")}`),
        );
        if (listing || item) inboxUrl.searchParams.set("workspaceId", workspaceId);
        return relayResponse(
          await client.fetchApi(inboxUrl.toString(), {
            method,
            headers: forwardedHeaders(request, false),
            ...(reading || request.body === null ? {} : { body: request.body, duplex: "half" }),
            signal: request.signal,
          } as RequestInit),
          heartbeatMs,
          rejectedKeyNotice,
        );
      }
      if (root !== "workspaces" || rest.length === 0) {
        // Outside the workspace, only the app's bootstrap reads, answered for
        // the resolved workspace alone, never the user's other workspaces or
        // the key's own authority.
        if (!reading) return notAllowed();
        if (root === "workspaces") {
          // One read of the resolved workspace as the user, not a list of all of theirs.
          try {
            return json([await client.getWorkspace(workspaceId)]);
          } catch (error) {
            const notReadable =
              error instanceof OpenGeniApiError && (error.status === 403 || error.status === 404);
            if (notReadable) return json([]);
            throw error;
          }
        }
        if (root === "access" && rest.length === 1 && rest[0] === "me") {
          // An external actor's access inventory is empty: its authority for
          // this workspace is the effective grant, so the app gets exactly that.
          const [access, grant] = await Promise.all([
            client.getAccessContext(),
            getSessionProxyWorkspaceGrant(client, workspaceId, call),
          ]);
          return json(scopedAccessContext(access, grant));
        }
        if (root === "config" && rest.length === 1 && rest[0] === "client") {
          return json(
            await clientConfig({
              client,
              workspaceId,
              source,
              query,
              editableLiveUrl: text ? null : editableLiveUrl,
              uploadsEnabled,
              modelSelection: options.modelSelection,
              chatConnections: !serverOwnsSetup,
              call,
            }),
          );
        }
        if (
          root === "billing" &&
          rest.length === 2 &&
          rest[0] === "checkout" &&
          CHECKOUT_SESSION_ID.test(rest[1]!)
        ) {
          // A credits payment the chat confirms: one checkout of the resolved
          // workspace's own organization, read as the user, so Opengeni checks
          // their billing:read on that organization and that the checkout is
          // its own. The browser can't name another organization.
          // Like the other account-level reads above, it runs before `refuse`
          // and `authorizeSession`: it names no chat, and it can only read,
          // with the user's own permission, a checkout of this workspace's
          // organization.
          const grant = await getSessionProxyWorkspaceGrant(client, workspaceId, call);
          const checkoutUrl = new URL(
            client.apiUrl(`/v1/billing/checkout/${encodeURIComponent(rest[1]!)}`),
          );
          checkoutUrl.searchParams.set("accountId", grant.accountId);
          return relayResponse(
            await client.fetchApi(checkoutUrl.toString(), {
              method,
              headers: forwardedHeaders(request, false),
              signal: request.signal,
            }),
            heartbeatMs,
            rejectedKeyNotice,
          );
        }
        return notAllowed();
      }

      const [pathWorkspaceId, ...route] = rest as [string, ...string[]];
      if (pathWorkspaceId !== workspaceId) {
        return errorJson(403, "workspace_not_allowed", "This workspace is not available.");
      }
      const inSession = route[0] === "sessions" && route.length >= 2;
      // Chat ids are opaque tokens; `authorizeSession` never sees other text.
      if (inSession && !SEGMENT.test(route[1]!)) return notAllowed();
      let sessionId = inSession ? route[1] : undefined;
      // Some workspace reads name a chat in the query rather than the path.
      const scopeQuery =
        text?.route === "browsers"
          ? "associatedSessionId"
          : text && ["machines", "file", "download"].includes(text.route)
            ? "sessionId"
            : undefined;
      if (scopeQuery && url.searchParams.has(scopeQuery)) {
        const ids = url.searchParams.getAll(scopeQuery);
        const header = request.headers.get(SESSION_SCOPE_HEADER)?.trim();
        if (ids.length !== 1 || !SEGMENT.test(ids[0]!) || (header && header !== ids[0]))
          return notAllowed();
        sessionId = ids[0];
      }
      if (text?.route === "intervention-resolve") {
        // The id in the URL is an intervention, not a chat. Bind both host
        // hooks to its immutable origin before any approval can be accepted.
        const origin = await choices!.features!.browserInterventionOrigin(context, route[1]!);
        const header = request.headers.get(SESSION_SCOPE_HEADER)?.trim();
        if (!origin || (header && header !== origin)) return notAllowed();
        sessionId = origin;
      }
      if (!sessionId) {
        const named = request.headers.get(SESSION_SCOPE_HEADER)?.trim();
        if (named) {
          if (!SEGMENT.test(named)) {
            reject(400, "session_scope_invalid", "x-opengeni-session-id is invalid.");
          }
          sessionId = named;
        }
      }
      const routeInfo: SessionProxyRoute = { method, segments: route, sessionId };
      context.route = routeInfo;
      if (
        sessionId &&
        options.authorizeSession &&
        !(await options.authorizeSession(sessionId, context))
      ) {
        return errorJson(404, "session_not_found", "Session not found.");
      }
      const op = inSession
        ? `${method === "HEAD" ? "GET" : method} ${route.slice(2).join("/")}`
        : "";
      if (serverOwnsSetup && (SERVER_OWNED_SESSION_ROUTES.has(op) || isChatCompletions(route))) {
        return notAllowed();
      }
      // MCP credentials are the server's (`beforeForwardMessage`, `toolServer`).
      if (op === "POST mcp-credentials/rotate") return notAllowed();
      if (op === "POST tool-event-bindings") return notAllowed();
      // Imported history is written as genuine transcript: only the product's
      // server can vouch for it (`@opengeni/sdk/session-history-import`).
      if (route[0] === "session-imports") return notAllowed();
      if (!uploadsEnabled && route[0] === "files" && route[1] === "uploads") {
        return notAllowed();
      }
      if (options.refuse) {
        const refused = await options.refuse(routeInfo, context);
        if (refused instanceof Response) return refused;
        if (refused) return notAllowed();
      }
      if (text?.route === "catalog") return json({}); // Built from the host catalog on exit.
      const readMessage = async () => {
        const body = (await readJsonBody(request, maxBodyBytes))!;
        return text ? text.message(body) : body;
      };

      const attachmentOrigin =
        method === "POST" &&
        route.length === 3 &&
        (route[0] === "browser-sessions" || route[0] === "computer-sessions") &&
        route[2] === "attachments"
          ? viewerOrigin
          : undefined;
      if (attachmentOrigin && request.headers.get("origin") !== attachmentOrigin) {
        return errorJson(403, "mutation_denied", "Interaction viewer origin is not allowed.");
      }

      const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}${
        route.length > 0 ? `/${route.map(encodeURIComponent).join("/")}` : ""
      }`;
      const forward = async (body?: Record<string, unknown>): Promise<Response> => {
        const headers = forwardedHeaders(request, body !== undefined);
        if (text?.frame) {
          headers.set(SITE_FRAME_HEADER, "1");
          headers.set(SITE_FRAME_ID_HEADER, text.frame.frameId!);
          if (text.frame.siteId) {
            headers.set(SITE_ID_HEADER, text.frame.siteId);
            headers.set(SITE_VERSION_HEADER, text.frame.versionId!);
          }
        }
        if (attachmentOrigin) headers.set("x-opengeni-interaction-viewer-origin", attachmentOrigin);
        const send = async () =>
          await client.fetchApi(client.apiUrl(`${path}${url.search}`), {
            method,
            headers,
            ...(body !== undefined
              ? { body: JSON.stringify(body) }
              : reading || request.body === null
                ? {}
                : { body: request.body, duplex: "half" }),
            signal: request.signal,
          } as RequestInit);
        // Opengeni accepts a keyed action once and answers a repeat with the
        // first outcome, so when this hop cannot tell whether the first attempt
        // landed (the connection failed, or Opengeni answered 408 or 5xx) the
        // relay sends it once more instead of losing or doubling it.
        const retryable =
          text?.route !== "app-tools" && body !== undefined && actionKey(body) !== undefined;
        let upstream: Response;
        try {
          upstream = await send();
        } catch (error) {
          if (!retryable || request.signal.aborted) throw error;
          upstream = await send();
        }
        if (retryable && outcomeUnknown(upstream.status) && !request.signal.aborted) {
          await upstream.body?.cancel().catch(() => undefined);
          upstream = await send();
        }
        const relayed = relayResponse(upstream, text ? undefined : heartbeatMs, rejectedKeyNotice);
        // A record-only hook returns `void`, which is `undefined` at runtime.
        const answered = await options.afterForward?.(routeInfo, relayed, context);
        return (answered as Response | undefined) ?? relayed;
      };

      if (text?.route === "app-tools") {
        const prepared = await text.prepareTool(
          reading ? undefined : await readJsonBody(request, maxBodyBytes),
        );
        if (!prepared) return notAllowed();
        if (prepared.stale)
          return json(
            {
              error: {
                code: "conflict",
                details: { code: "tool_definition_stale" },
                retryable: true,
                outcomeUnknown: false,
              },
            },
            409,
          );
        return await forward(prepared.body);
      }

      // --- Server-owned additions: the few routes whose body the relay reads.

      const toolToken = async () =>
        await mintToolToken({
          audience: toolServer!.url,
          user: resolved.user,
          tenant: resolved.tenant,
          workspaceId,
          source,
          secret: toolServer!.secret,
          ttlSeconds: toolServer!.ttlSeconds,
        });
      /** The creator's subject when the session carries this tool server, else null. */
      const toolServerOwner = (id: string): Promise<string | null> => {
        const key = `${workspaceId}\u0000${id}`;
        let attached = toolSessions.get(key);
        if (!attached) {
          attached = client
            .getSession(workspaceId, id, call)
            .then((session) =>
              (session.mcpServers ?? []).some(
                (server) => server.id === toolServer!.id && server.url === toolServer!.url,
              )
                ? (session.createdBy?.subjectId ?? null)
                : null,
            );
          attached.catch(() => toolSessions.delete(key));
          if (toolSessions.size >= 1_000) toolSessions.delete(toolSessions.keys().next().value!);
          toolSessions.set(key, attached);
        }
        return attached;
      };
      const messageExtras = async (
        input: SessionProxyMessageInput,
      ): Promise<SessionProxyMessageExtras | Response | undefined> => {
        const extras = options.beforeForwardMessage
          ? await options.beforeForwardMessage(input, context)
          : undefined;
        if (text && extras instanceof Response) text.admissionResponse = extras;
        if (extras instanceof Response || !toolServer || !input.sessionId) return extras;
        const updates = extras?.mcpCredentialUpdates ?? [];
        // A host-supplied rotation for the same id wins; sessions created
        // without this tool server (or for an older URL) are left alone.
        if (updates.some((update) => update.id === toolServer.id)) return extras;
        // Only the chat's creator refreshes: tools keep acting as that user.
        const owner = await toolServerOwner(input.sessionId);
        if (!owner || owner !== (await subjectOf(client, `${source}\u0000${resolved.user}`))) {
          return extras;
        }
        return {
          ...extras,
          mcpCredentialUpdates: [
            ...updates,
            {
              id: toolServer.id,
              headers: { Authorization: `Bearer ${await toolToken()}` },
            },
          ],
        };
      };
      /** A browser message sanitized, then server-owned extras merged in, or the hook's refusal. */
      const userMessage = async (
        value: unknown,
        input: SessionProxyMessageInput,
      ): Promise<Record<string, unknown> | Response> => {
        // Submit repeats the saved policy as a mandatory integrity fence. Never
        // replace it with a newer draft's policy: outcome-unknown retries must
        // retain the original receipt hash. The API rejects any new selection.
        const { modelContext: sent, ...message } = sanitizeMessage(
          value,
          modelSelection || input.delivery === "submit",
        );
        const browser = withBrowserContext(sent);
        const extras = await messageExtras({ ...input, ...browser });
        if (extras instanceof Response) return extras;
        const modelContext = joinContext(
          extras?.modelContext,
          decidedBrowserContext(extras, browser.browserContext),
        );
        return {
          ...message,
          ...(modelContext ? { modelContext } : {}),
          ...(extras?.mcpCredentialUpdates?.length
            ? { mcpCredentialUpdates: extras.mcpCredentialUpdates }
            : {}),
        };
      };
      const forwardMessage = async (value: unknown, input: SessionProxyMessageInput) => {
        const message = await userMessage(value, input);
        return message instanceof Response ? message : await forward(message);
      };
      /**
       * An action that starts work without a message (resume, retry, queue
       * steer): the host admits it, and its credential rotations are applied
       * before the agent continues.
       */
      const forwardRestart = async (
        body: Record<string, unknown>,
        input: SessionProxyMessageInput & { sessionId: string },
      ) => {
        const extras = await messageExtras(input);
        if (extras instanceof Response) return extras;
        await refreshSessionCredentials(
          client,
          workspaceId,
          input.sessionId,
          extras?.mcpCredentialUpdates ?? [],
          call,
        );
        return await forward(body);
      };

      if (route.length === 1 && route[0] === "sessions" && method === "POST") {
        const body = await readMessage();
        if (!options.createSession) {
          // Opengeni's own create request, as the user, with the server's additions.
          const { modelContext: sent, ...created } = browserPayload(body) as CreateSessionRequest;
          if (!modelSelection) for (const field of MODEL_FIELDS) delete created[field];
          withoutBrowserOrgAgent(created as Record<string, unknown>);
          const browser = withBrowserContext(sent);
          const extras = await messageExtras({
            delivery: "create",
            ...(created.startMode === "realtime" ? { startMode: "realtime" as const } : {}),
            ...keyed(actionKey(created)),
            ...browser,
          });
          if (extras instanceof Response) return extras;
          const modelContext = joinContext(
            extras?.modelContext,
            decidedBrowserContext(extras, browser.browserContext),
          );
          // The browser's context tools go only with the browser's own context.
          if (!keepsBrowserContext(extras, browser.browserContext))
            delete created.modelContextTools;
          return await forward({
            ...defaults,
            ...(toolServer
              ? withToolServer(created, toolServer, await toolToken(), "browser")
              : created),
            ...(modelContext ? { modelContext } : {}),
          });
        }
        const input = createInput(body, modelSelection);
        const browser = browserCreateFields(body);
        const hooked = await options.createSession(input, context);
        if (hooked instanceof Response) return hooked;
        const created = withBrowserCreateChoices(
          toolServer
            ? withToolServer(hooked, toolServer, await toolToken(), "createSession")
            : hooked,
          input,
          browser,
        );
        const extras = await messageExtras({
          delivery: "create",
          ...(input.startMode ? { startMode: input.startMode } : {}),
          ...keyed(input.idempotencyKey),
          ...withBrowserContext(browser.modelContext),
        });
        if (extras instanceof Response) return extras;
        const modelContext = joinContext(
          extras?.modelContext,
          created.modelContext,
          decidedBrowserContext(extras, browser.modelContext),
        );
        const modelContextTools = [
          ...new Set([
            ...(created.modelContextTools ?? []),
            ...(keepsBrowserContext(extras, browser.modelContext)
              ? (browser.modelContextTools ?? [])
              : []),
          ]),
        ];
        const response = await forward({
          ...created,
          ...(modelContextTools.length ? { modelContextTools } : {}),
          visibility: created.visibility ?? defaults.visibility,
          agentAccess: created.agentAccess ?? defaults.agentAccess,
          memoryScope: created.memoryScope ?? defaults.memoryScope,
          ...(modelContext ? { modelContext } : {}),
        });
        if (
          response.ok &&
          browser.expectedNewSessionDraftRevision !== undefined &&
          input.startMode !== "realtime"
        ) {
          await clearSentNewSessionDraft(
            client,
            workspaceId,
            browser.expectedNewSessionDraftRevision,
          );
        }
        return response;
      }

      if (
        method === "POST" &&
        route.length === 2 &&
        route[0] === "files" &&
        route[1] === "uploads"
      ) {
        // An upload that names no scope follows this relay's chats, as in the
        // web app: Only me when chats are private, so an older or custom client
        // that omits it never shares a private chat's file with the workspace.
        // An explicit scope is the uploader's own choice and passes through.
        const body = (await readJsonBody(request, maxBodyBytes))!;
        return await forward(
          body.scope === undefined && defaults.visibility === "private"
            ? { ...body, scope: "personal" }
            : body,
        );
      }

      if (inSession && sessionId) {
        switch (op) {
          case "POST events": {
            const body = await readMessage();
            const event = body as Record<string, unknown>;
            if (event.type === "user.message") {
              const sent = await userMessage(event.payload, {
                sessionId,
                delivery: "send",
                ...keyed(actionKey(event)),
              });
              return sent instanceof Response ? sent : await forward({ ...event, payload: sent });
            }
            if (
              event.type === "user.approvalDecision" ||
              event.type === "user.humanInputResponse"
            ) {
              // Responses carry no new text; only credentials are added.
              const payload = browserPayload(event.payload);
              const extras = await messageExtras({
                sessionId,
                delivery: event.type === "user.approvalDecision" ? "approval" : "answer",
                ...keyed(actionKey(event)),
              });
              if (extras instanceof Response) return extras;
              return await forward({
                ...event,
                payload: {
                  ...payload,
                  ...(extras?.mcpCredentialUpdates?.length
                    ? { mcpCredentialUpdates: extras.mcpCredentialUpdates }
                    : {}),
                },
              });
            }
            return await forward(event);
          }
          case "POST steer": {
            const body = await readMessage();
            return await forwardMessage(body, {
              sessionId,
              delivery: "steer",
              ...keyed(actionKey(body)),
            });
          }
          case "POST composer-draft/submit": {
            const body = await readMessage();
            return await forwardMessage(body, {
              sessionId,
              delivery: "submit",
              ...keyed(actionKey(body)),
            });
          }
          case "POST control": {
            const body = (await readJsonBody(request, maxBodyBytes))!;
            if (body.action !== "resume") return await forward(body);
            return await forwardRestart(body, {
              sessionId,
              delivery: "resume",
              ...keyed(actionKey(body)),
            });
          }
          case "POST retry": {
            // A retried turn may pick its model, like a new message.
            const body = browserPayload(await readMessage());
            if (!modelSelection) for (const field of MODEL_FIELDS) delete body[field];
            return await forwardRestart(body, {
              sessionId,
              delivery: "retry",
              ...keyed(actionKey(body)),
            });
          }
          case "PUT composer-draft": {
            const message = sanitizeMessage(await readMessage(), modelSelection);
            if (modelSelection) return await forward(message);
            // Use this actor's durable draft, not browser choices. A draft that
            // follows the chat's settings is saved without them so it keeps
            // following; an older API (no such flag) requires them. The API's
            // expectedRevision fence rejects races.
            const draft = await client.getComposerDraft(workspaceId, sessionId, call);
            if (draft.policyFollowsSession) return await forward(message);
            return await forward({
              ...message,
              model: draft.model,
              reasoningEffort: draft.reasoningEffort,
              latencyMode: draft.latencyMode,
            });
          }
          case "POST realtime": {
            // The host may refuse a call; MCP credentials (including the tool
            // server's per-user token) are refreshed before voice can delegate.
            const extras = await messageExtras({ sessionId, delivery: "realtime" });
            if (extras instanceof Response) return extras;
            await refreshSessionCredentials(
              client,
              workspaceId,
              sessionId,
              extras?.mcpCredentialUpdates ?? [],
              call,
            );
            return await forward();
          }
        }
        if (
          method === "POST" &&
          route.length === 5 &&
          route[2] === "queue" &&
          route[4] === "steer"
        ) {
          const body = (await readJsonBody(request, maxBodyBytes))!;
          return await forwardRestart(body, {
            sessionId,
            delivery: "queue-steer",
            ...keyed(actionKey(body)),
          });
        }
        if (
          method === "POST" &&
          route.length === 5 &&
          route[2] === "realtime" &&
          route[4] === "sync" &&
          options.beforeForwardMessage
        ) {
          const body = (await readJsonBody(request, maxBodyBytes))!;
          if (!hasRealtimeMessages(body)) return await forward(body);
          // Each transcript or spoken request becomes its own message, with its
          // own key and its own page: the host decides each entry's context.
          const entries: unknown[] = [];
          for (const entry of body.entries as unknown[]) {
            if (!isRealtimeMessage(entry)) {
              entries.push(entry);
              continue;
            }
            const { modelContext: sent, ...fields } = entry;
            const browser = withBrowserContext(sent);
            const extras = await options.beforeForwardMessage(
              {
                sessionId,
                delivery: "realtime",
                ...keyed(typeof fields.operationId === "string" ? fields.operationId : undefined),
                realtimeKind: fields.kind,
                ...browser,
              },
              context,
            );
            if (extras instanceof Response) return extras;
            const modelContext = joinContext(
              extras?.modelContext,
              decidedBrowserContext(extras, browser.browserContext),
            );
            entries.push(modelContext ? { ...fields, modelContext } : fields);
          }
          return await forward({ ...body, entries });
        }
      }
      return await forward();
    } catch (error) {
      if (text && error instanceof TextChoiceRequest.Refused)
        return errorJson(400, "invalid_choice", "Invalid choice.");
      return errorResponse(error, rejectedKeyNotice);
    }
  };
  // A framework may pass an environment or a server as the second argument.
  // Never let that become a request's projection state.
  if (!choices) return (request) => serve(request);
  return async (request) => {
    const url = new URL(request.url);
    const path = routeSegments(url.pathname, options.basePath);
    if (!path || path.shift() !== "text-choices") return notAllowed();
    const route = textChoiceRoute(request.method, path);
    // resultMode=compact is a single audit result, not a compact event page.
    if (
      !route ||
      (route === "create" && choices.existingSessionsOnly === true) ||
      !allowsChatRoute(route, choices.features?.enabled, url.searchParams) ||
      (route === "approval-policy" && !choices.approvalServerIds?.includes(path[5]!)) ||
      (route === "events" &&
        ["resultMode", "result"].some((key) =>
          url.searchParams.getAll(key).some((mode) => mode !== "events"),
        ))
    )
      return notAllowed();
    const text = new TextChoiceRequest(choices, route, path, options.authorizeSession);
    // Never turn a frame request into an ordinary viewer request. The API must
    // still check the pinned version, session origin and permitted body fields.
    const frame = siteFrameFromHeaders((name) => request.headers.get(name));
    if (frame) {
      if (
        !choices.features?.enabled.includes("apps") ||
        frame.marker !== "1" ||
        !frame.frameId ||
        !SEGMENT.test(frame.frameId) ||
        (frame.siteId === null) !== (frame.versionId === null) ||
        (frame.siteId && (!SEGMENT.test(frame.siteId) || !SEGMENT.test(frame.versionId!))) ||
        !siteFrameOperation(
          request.method,
          `/v1/${path.map(encodeURIComponent).join("/")}`,
          path[1]!,
          frame.siteId,
        )
      )
        return notAllowed();
      text.frame = frame;
    } else if (
      route.startsWith("app-") &&
      !["app-html", "app-content", "app-tools"].includes(route)
    ) {
      return notAllowed();
    }
    const response = await serve(request, text);
    const execution = route === "app-tools" && (path[3] === "invoke" || path[3] === "calls");
    // A tool may already have run even if the transport or the host's result
    // projection fails. A missing result is never permission to execute again.
    const unconfirmed = () =>
      json(
        {
          error: {
            code: "invalid_response",
            message: "The tool result could not be confirmed.",
            retryable: false,
            outcomeUnknown: true,
          },
        },
        502,
      );
    try {
      if (execution && (response.status === 204 || response.status === 205)) return unconfirmed();
      return await text.response(response, (body) => withHeartbeat(body, heartbeatMs));
    } catch {
      void response.body?.cancel().catch(() => undefined);
      if (execution) return unconfirmed();
      return errorJson(502, "invalid_response", "Unable to read the conversation.");
    }
  };
}
