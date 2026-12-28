import type { Chats } from "../chats";
import { OpenGeniApiError } from "../errors";
import { getSessionProxyWorkspaceGrant } from "../session-proxy-client";
import { type AccessContext, type AccessGrant, OPENGENI_API_CONTRACT_REVISION } from "../types";
import { type artifactViewerCapability, cachePartition } from "./artifact-live";
import type { ProxyClient, ProxyFacade, SessionProxyResolution } from "./types";

export function isFacade(target: ProxyClient | ProxyFacade): target is ProxyFacade {
  return !("asUser" in target) && "client" in target;
}

/** The workspace this resolution acts in. */
export async function resolveWorkspace(
  target: ProxyClient | ProxyFacade,
  resolved: SessionProxyResolution,
  source: string,
  chats: Chats,
): Promise<string> {
  // A tenant/workspaceId key that resolves to nothing must never fall
  // through to the per-user workspace: that is a host auth bug, not a choice.
  if (
    ("workspaceId" in resolved && !resolved.workspaceId && !resolved.tenant) ||
    ("tenant" in resolved && !resolved.tenant && !resolved.workspaceId) ||
    resolved.workspaceId === "" ||
    resolved.tenant === ""
  ) {
    throw new TypeError(
      "resolve returned an empty tenant or workspaceId. Return a non-empty id, or omit the key for one workspace per user.",
    );
  }
  if (chats === "isolated") {
    if (resolved.workspaceId || !isFacade(target) || !target.workspaceIdFor) {
      throw new TypeError(
        'chats: "isolated" requires the Opengeni facade and a tenant or user resolution.',
      );
    }
    return await target.workspaceIdFor(
      { tenant: resolved.tenant, user: resolved.user, source },
      { isolation: "user" },
    );
  }
  if (resolved.workspaceId) return resolved.workspaceId;
  if (resolved.tenant && isFacade(target)) {
    // A signed-in user joins with the facade's `memberPermissions` when those
    // are set; an anonymous visitor is left to Opengeni's first-use defaults.
    return target.workspaceIdFor && !resolved.visitor
      ? await target.workspaceIdFor(
          { tenant: resolved.tenant, user: resolved.user, source },
          { isolation: "tenant" },
        )
      : await target.workspaceId({ tenant: resolved.tenant });
  }
  if (
    !("tenant" in resolved) &&
    !("workspaceId" in resolved) &&
    isFacade(target) &&
    target.workspaceIdFor
  ) {
    // A user alone: their own workspace, keyed by the identity source.
    return await target.workspaceIdFor({ user: resolved.user, source }, { isolation: "user" });
  }
  throw new TypeError(
    "resolve must return a workspaceId (or a tenant or a user alone when given the Opengeni facade).",
  );
}

/** The client config the relay's browser reads: Opengeni's, for this workspace and user. */
export async function clientConfig(input: {
  client: ProxyClient;
  workspaceId: string;
  source: string;
  query: Record<string, string>;
  editableLiveUrl: string | null;
  uploadsEnabled: boolean;
  modelSelection: boolean | undefined;
  chatConnections: boolean;
  call: { signal: AbortSignal };
}): Promise<Record<string, unknown>> {
  const { client, workspaceId, call } = input;
  const config = await client.requestJson<Record<string, unknown>>(
    "GET",
    "/v1/config/client",
    undefined,
    { ...input.query, workspaceId },
    call,
  );
  let artifacts: Awaited<ReturnType<typeof artifactViewerCapability>> | false = false;
  try {
    // The editor's live socket is reached directly with a ticket; the cache
    // partition keeps this user's cached artifacts apart from other users'.
    if (input.editableLiveUrl) {
      artifacts = {
        editableLiveUrl: input.editableLiveUrl,
        cachePartition: await cachePartition(
          await getSessionProxyWorkspaceGrant(client, workspaceId, call),
          workspaceId,
          input.source,
        ),
      };
    }
  } catch (error) {
    // Older APIs have no effective-grant read: only the artifact viewer is off.
    if (!(error instanceof OpenGeniApiError) || error.status !== 404) throw error;
  }
  // Task usage limits are set by the product's server, never by the browser.
  const {
    artifacts: _upstreamArtifacts,
    sessionUsageLimits: _upstreamUsageLimits,
    ...conversationConfig
  } = config;
  if (!input.uploadsEnabled) {
    // Stock UIs hide the attach control.
    const uploads = config.fileUploads;
    conversationConfig.fileUploads = {
      ...(uploads && typeof uploads === "object" ? uploads : {}),
      enabled: false,
    };
  }
  return {
    ...conversationConfig,
    // The browser speaks this relay's contract, not the upstream deployment's:
    // report the server SDK's revision so an Opengeni deploy never makes the
    // embedded page look stale (and never triggers a host reload).
    apiContractRevision: OPENGENI_API_CONTRACT_REVISION,
    // The resolved workspace: a browser given only the relay's baseUrl reads
    // it here instead of knowing any Opengeni id.
    workspaceId,
    artifacts,
    // Explicit true also tells stock UIs to offer end users the model picker.
    ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
    // With `createSession` the server owns chat tools, so the browser cannot
    // add a newly connected capability to a chat: stock UIs then leave agent
    // capability cards to the host.
    chatConnections: input.chatConnections,
  };
}

/**
 * The app's access context: the resolved workspace's effective grant only,
 * never the user's other workspaces or the key's own authority.
 */
export function scopedAccessContext(access: AccessContext, grant: AccessGrant): AccessContext {
  const { credential: _credential, ...rest } = access;
  return {
    ...rest,
    subjectId: grant.subjectId,
    workspaceGrants: [grant],
    accountGrants: access.accountGrants.filter(
      (accountGrant) => accountGrant.accountId === grant.accountId,
    ),
    defaultWorkspaceId: grant.workspaceId,
    defaultAccountId: grant.accountId,
  };
}

/** `catalog-assets/...` under this relay's base path, or null. */
export function catalogAssetPath(pathname: string, basePath: string | undefined): string | null {
  const prefix = `${basePath !== undefined ? basePath.replace(/\/+$/, "") : ""}/v1/catalog-assets/`;
  const start = basePath !== undefined ? 0 : pathname.indexOf("/v1/catalog-assets/");
  if (start < 0 || !pathname.startsWith(prefix, start)) return null;
  const asset = pathname.slice(start + prefix.length);
  if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*(\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/.test(asset)) return null;
  return `catalog-assets/${asset}`;
}
