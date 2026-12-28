import { getSessionProxyWorkspaceGrant } from "../session-proxy-client";
import type { AccessGrant } from "../types";
import { reject } from "./rejections";
import type { ProxyClient } from "./types";

export const EDITABLE_ARTIFACT_LIVE_PATH = "/v1/editable-artifacts/live";

export function optionalLiveSocketUrl(value: string, explicit: boolean): string | null {
  try {
    return liveSocketUrl(value);
  } catch (error) {
    if (explicit) throw error;
    return null;
  }
}

function liveSocketUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol !== "wss:" && url.protocol !== "ws:") {
    throw new TypeError("editableLiveUrl must be an HTTP(S) or WS(S) URL");
  }
  return url.href;
}

/**
 * The client-config `artifacts` capability a custom host proxy reports so
 * `SessionArtifactViewer` can open editable artifacts: the live socket URL
 * (ticket-authenticated, reached directly) and the proxied user's browser cache
 * partition. `client` acts as that user (for example `asUser(...)`).
 */
export async function artifactViewerCapability(input: {
  client: Pick<ProxyClient, "getAccessContext" | "apiUrl"> &
    Partial<Pick<ProxyClient, "requestJson">>;
  workspaceId: string;
  /** Stable namespace of the host's user identities, mixed into the partition. */
  source?: string | undefined;
  editableLiveUrl?: string | undefined;
}): Promise<{
  editableLiveUrl: string;
  cachePartition: {
    accountId: string;
    principalId: string;
    authorizationEpoch: string;
  };
}> {
  return {
    editableLiveUrl: liveSocketUrl(
      input.editableLiveUrl ?? input.client.apiUrl(EDITABLE_ARTIFACT_LIVE_PATH),
    ),
    cachePartition: await cachePartition(
      input.client.requestJson
        ? await getSessionProxyWorkspaceGrant(
            input.client as Pick<ProxyClient, "requestJson">,
            input.workspaceId,
          )
        : await legacyViewerGrant(input.client, input.workspaceId),
      input.workspaceId,
      input.source ?? "default",
    ),
  };
}

/** The editor's browser cache partition for this proxied user and workspace. */
export async function cachePartition(
  grant: AccessGrant,
  workspaceId: string,
  source: string,
): Promise<{
  accountId: string;
  principalId: string;
  authorizationEpoch: string;
}> {
  if (grant.workspaceId !== workspaceId) {
    reject(403, "workspace_not_allowed", "This workspace is not available.");
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify({
        source,
        subjectId: grant.subjectId,
        accountId: grant.accountId,
        workspaceId,
        permissions: [...grant.permissions].sort(),
        // Effective external grants carry live identity/link revisions. Include
        // them even when a revoke/regrant restores an identical permission set.
        externalActor: grant.metadata?.externalActor ?? null,
      }),
    ),
  );
  return {
    accountId: grant.accountId,
    principalId: grant.subjectId,
    authorizationEpoch: `sha256:${[...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("")}`,
  };
}

/** Preserve custom capability clients that supplied only the original two methods. */
async function legacyViewerGrant(
  client: Pick<ProxyClient, "getAccessContext">,
  workspaceId: string,
): Promise<AccessGrant> {
  const access = await client.getAccessContext();
  const grant = access.workspaceGrants.find((candidate) => candidate.workspaceId === workspaceId);
  if (!grant) reject(403, "workspace_not_allowed", "This workspace is not available.");
  return grant;
}
