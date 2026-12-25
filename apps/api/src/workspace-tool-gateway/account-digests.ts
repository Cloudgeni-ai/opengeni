import { digestCanonicalJson } from "@opengeni/tool-gateway";
import type { PreparedWorkspaceToolGateway } from "./types";

/**
 * An opaque value for the account a server's tools use in this preparation. It
 * changes when a different account is connected and stays the same when the
 * sign-in is renewed. A server without an account has a value too, so a caller
 * also notices an account connected since. It grants nothing.
 */
export function toolServerAccountDigest(
  prepared: Pick<PreparedWorkspaceToolGateway, "connectedAccount">,
  serverId: string,
): string {
  const account = prepared.connectedAccount?.(serverId);
  return digestCanonicalJson({
    domain: "opengeni.tool-server-account",
    version: 1,
    connectionId: account?.connectionId ?? null,
    connectionAuthorityGeneration: account?.connectionAuthorityGeneration ?? null,
  });
}

/** That value for every server with a tool in the catalog. */
export function toolServerAccountDigests(
  prepared: Pick<PreparedWorkspaceToolGateway, "connectedAccount" | "toolGatewayCatalog">,
): Record<string, string> {
  const serverIds = new Set(
    prepared.toolGatewayCatalog.entries.map((entry) => entry.identity.serverId),
  );
  return Object.fromEntries(
    [...serverIds].map((serverId) => [serverId, toolServerAccountDigest(prepared, serverId)]),
  );
}
