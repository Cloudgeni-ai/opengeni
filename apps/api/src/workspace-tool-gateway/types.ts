import type { ToolGatewayIdentity, ToolReviewContext } from "@opengeni/contracts";
import type { AccessGrantAuthorization } from "@opengeni/core";
import type { PreparedWorkspaceToolGatewayTools } from "@opengeni/runtime/workspace-tool-gateway";
import type { PublishedSiteToolAuthorization } from "../site-publishing/page-tool-authority";

export type WorkspaceToolGatewayAuthorization =
  | AccessGrantAuthorization
  | PublishedSiteToolAuthorization;

/**
 * One account behind a server's tools. A connection keeps its id when a
 * different account is connected to it; its generation then changes.
 */
export type WorkspaceToolGatewayAccount = {
  connectionId: string;
  connectionAuthorityGeneration: number | null;
};

export type PreparedWorkspaceToolGateway = Pick<
  PreparedWorkspaceToolGatewayTools,
  "toolGateway" | "toolGatewayCatalog" | "close"
> & {
  toolGateway: NonNullable<PreparedWorkspaceToolGatewayTools["toolGateway"]>;
  toolGatewayCatalog: NonNullable<PreparedWorkspaceToolGatewayTools["toolGatewayCatalog"]>;
  reauthorize?: () => Promise<void>;
  /**
   * Servers that dropped out of this preparation because they could not be
   * reached (`PreparedAgentTools.unreachableMcpServers`), so a missing tool
   * on one of them is answered as "try again", not as a tool that isn't there.
   */
  unreachable?: ReadonlySet<string>;
  /** The account a server's tools use in this preparation; null without one. */
  connectedAccount?: (serverId: string) => WorkspaceToolGatewayAccount | null;
  /** That account's name for the person approving a call; null when it has none. */
  accountName?: (serverId: string) => string | null;
  /**
   * The provider's own review of exact arguments (for Gmail, the message as it
   * would be sent), read through the same fenced connection. Empty when the
   * provider has none.
   */
  review?: (
    identity: ToolGatewayIdentity,
    args: Record<string, unknown>,
  ) => Promise<Partial<ToolReviewContext>>;
};

export type WorkspaceSiteToolContext = {
  siteArtifactId: string;
  siteVersionId: string;
  identity: { serverId: string; toolName: string };
  /**
   * The declared identity that authorizes `identity` when the Site routed a
   * declared canonical connector to the viewer's own account
   * (`site-tool-routing.ts`). Server-derived, never a request field.
   */
  declaredIdentity?: { serverId: string; toolName: string };
};
