// Everything a renderer needs to let a person finish an agent's "connect your
// account" request inside the chat, without the web components: the decision
// which card to show, the connect flows those cards drive, and the words of
// the fallback row. The web cards and the React Native cards both use it, so
// both make the same choices. No DOM, styles or assets.
import type { Permission } from "@opengeni/sdk";
import type { InChatConnectSupport } from "./components/conversation-capability-connect";
import {
  isAgentCapabilityRequest,
  isServerAddRequest,
} from "./components/conversation-capability-connect";
import { isPreparedMcpSetup } from "./components/prepared-mcp-setup-flow";
import {
  useClientConfigFlags,
  type ClientConfigFlagsSource,
} from "./hooks/use-client-config-flags";
import type { AuthNeededItem } from "./timeline/types";

export {
  addedSetupServer,
  inChatConnectDecision,
  isAgentCapabilityRequest,
  isServerAddRequest,
  useInChatConnectSupport,
  type InChatConnectDecision,
  type InChatConnectSource,
  type InChatConnectSupport,
} from "./components/conversation-capability-connect";
export {
  reconnectCandidate,
  useIntegrationCapabilityConnect,
  type IntegrationCapabilityAvailability,
  type IntegrationCapabilityConnect,
  type IntegrationCapabilityConnectInput,
} from "./components/integration-capability-connect-flow";
export {
  useMcpCapabilityConnect,
  type McpCapabilityConnect,
  type McpCapabilityConnectInput,
} from "./components/mcp-capability-connect-flow";
export {
  isPreparedMcpSetup,
  usePreparedMcpSetupAccess,
  usePreparedMcpSetupAttempt,
} from "./components/prepared-mcp-setup-flow";
export {
  connectSetupStatus,
  useConnectSetupFlow,
  type ConnectSetupFlow,
  type ConnectSetupFlowOptions,
} from "./connect-setup-model";
export type { ConnectAttemptHints, ConnectWindowHost } from "./connect-window-host";
export type { ConnectView } from "./hooks/use-connect";
export type { ConnectAttempt, ConnectController, ConnectNavigation } from "@opengeni/connect";
export { ConnectPopupClosedError, findConnectRecoveryAccount } from "@opengeni/connect";
export { findConnectRecoveryTarget } from "./app/lib/connect-recovery-account";
export {
  ConnectionStepUpNotFinishedError,
  moreAccessFailure,
  stepUpFromCard,
  type CardStepUpOutcome,
} from "./app/lib/connection-step-up";
export { useConnect } from "./hooks/use-connect";
export { connectionCardSubtitle, showsMcpServerLabel } from "./components/mcp-server-label";
export {
  authNeededPresentation,
  capabilityReconnectConnectionId,
  providerLabel,
  type AuthNeededPresentation,
} from "./auth-needed-presentation";

export { sessionAuthRecommendation } from "./session-auth-recommendation";

/**
 * Whether an auth notice is about an account or connection that may be signed
 * in to again from the chat. `sessionAuthRecommendation` then finds its
 * connector in the workspace's catalog, so a caller has to read that first.
 */
export function isInChatReconnect(item: AuthNeededItem): boolean {
  return (
    !item.capability &&
    !item.setupRequest &&
    item.authoritySource !== "host" &&
    item.reason !== "unsupported_auth" &&
    item.reason !== "resource_scope_unavailable" &&
    item.reason !== "account_scope_fixed" &&
    // Signing in again gives an automation no access to a person's account.
    item.reason !== "personal_authority_unavailable" &&
    // A connected account that needs more access is asked to allow it instead.
    !(item.reason === "insufficient_scope" && item.connectionId)
  );
}

/** Whether the chat shows a request this person might finish in the chat. */
export function isInChatConnectRequest(item: AuthNeededItem): boolean {
  return isAgentCapabilityRequest(item) || isServerAddRequest(item) || isPreparedMcpSetup(item);
}

/**
 * Whether agents' connect requests may be finished in this chat, as the web
 * conversation reads it: `false` until the deployment's client config loads,
 * and when a session proxy owns chat setup.
 */
export function useChatConnectionsAllowed(client: Partial<ClientConfigFlagsSource>): boolean {
  return useClientConfigFlags(client).chatConnections;
}

/**
 * Whether this person may finish an agent's prepared key setup: it saves a
 * credential and turns the server on if it is not on yet, which members may
 * do (`connections:write`) unless their organization keeps turning
 * integrations on for admins, as the API decides.
 */
export function canFinishPreparedMcpSetup(support: InChatConnectSupport): boolean {
  if (support.status !== "ready") return false;
  const can = (permission: Permission) =>
    support.permissions.has(permission) ||
    (support.permissionMode !== "explicit" && support.permissions.has("workspace:admin"));
  return (
    can("connections:write") &&
    (support.memberIntegrationSetup !== "admins" || can("capabilities:manage"))
  );
}
