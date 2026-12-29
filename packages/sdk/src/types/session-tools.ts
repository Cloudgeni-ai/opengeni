import type { McpServerConnectionRef } from "./connections";
import type { FirstPartyMcpToolName } from "./first-party-tools";
import type { Permission } from "./permissions";

export type ToolRef = {
  kind: "mcp";
  id: string;
  /** Narrow this connection's authorized tool names; an empty list allows none. */
  allowedTools?: string[] | undefined;
  /** Skip this server when its connect/tools-list fails instead of failing the turn. */
  optional?: boolean | undefined;
  /**
   * Put tool schemas on the first model request instead of behind `tool_search`
   * progressive discovery: `true` for every tool of this server, or the exact
   * unprefixed names of its everyday tools (its other tools stay searchable).
   * A startup choice only; grants nothing, and names the server does not
   * authorize are ignored.
   */
  eager?: boolean | string[] | undefined;
};

export type SessionToolPolicy = {
  mode: "workspace_default" | "explicit" | "inherited";
  inheritedFromSessionId: string | null;
  excludedMcpServerIds?: string[] | undefined;
};

export type UpdateSessionToolPolicyRequest =
  | {
      mode: "workspace_default";
      excludedMcpServerIds?: string[] | undefined;
      firstPartyMcpPermissions?: Permission[] | undefined;
      expectedVersion: number;
    }
  | {
      mode: "explicit";
      tools: ToolRef[];
      firstPartyMcpTools: FirstPartyMcpToolName[];
      firstPartyMcpPermissions?: Permission[] | undefined;
      expectedVersion: number;
    };

/**
 * The person finished setup from a capability card the agent posted in this
 * chat. The server wakes the agent once per card so it continues the request
 * that needed the capability. Name the capability from an agent's
 * recommendation card, or the connected account from that account's own card
 * (for example after allowing more access); the account continues only once
 * it is active and holds the access the card asked for. `alreadyDone`: the
 * card found setup already finished when it loaded while its chat still waited
 * on it; only the person the card asked can settle that wait.
 */
export type ContinueAfterCapabilitySetupRequest =
  | { capabilityId: string; alreadyDone?: boolean | undefined }
  | { connectionId: string; alreadyDone?: boolean | undefined };

/** Why no continuation was sent. Each is a normal outcome, not an error. */
export type CapabilitySetupContinuationSkipReason =
  | "no_card"
  | "later_message"
  | "not_ready"
  | "not_applicable"
  | "not_requester"
  | "session_closed"
  | "not_waiting";

export type ContinueAfterCapabilitySetupResponse =
  | { outcome: "queued" | "already_queued"; updateId: string }
  | { outcome: "not_needed"; reason: CapabilitySetupContinuationSkipReason };

export type SessionEffectiveToolPolicy = {
  mode: SessionToolPolicy["mode"];
  inheritedFromSessionId: string | null;
  selectedIds: string[];
  effectiveIds: string[];
  mandatoryIds: string[];
  lazyRouter: {
    state: "required" | "disabled";
    deferredIds: string[];
  };
  configuredIds: string[];
  droppedIds: string[];
  counts: {
    selected: number;
    effective: number;
    mandatory: number;
    deferred: number;
    configured: number;
    dropped: number;
  };
  idsTruncated: boolean;
};

export type SessionMcpServerInput = {
  id: string;
  name?: string | undefined;
  url: string;
  allowedTools?: string[] | undefined;
  /**
   * Tools the agent has from the first model request: `true` for every tool,
   * or exact unprefixed tool names (the rest stay searchable). Same as listing
   * this server in `tools` with `eager`, without turning an omitted `tools`
   * list into an explicit allow-list.
   */
  eager?: boolean | string[] | undefined;
  timeoutMs?: number | undefined;
  cacheToolsList?: boolean | undefined;
  /** Require human approval for every tool, or only the listed unprefixed tool names. */
  requireApproval?: boolean | string[] | undefined;
  headers?: Record<string, string> | undefined;
  connectionRef?: McpServerConnectionRef | undefined;
};

export type SessionMcpCredentialUpdateInput = {
  id: string;
  headers: Record<string, string>;
};

export type RotateSessionMcpCredentialsRequest = {
  operationKey: string;
  updates: Array<
    {
      id: string;
      expectedCredentialVersion: number;
      expectedServerUrl: string;
    } & (
      | { headers: Record<string, string> }
      | {
          nativeConnectionId: string;
          replacementServerUrl?: string | undefined;
        }
    )
  >;
};

export type RotateSessionMcpCredentialsReceipt = {
  operationKey: string;
  sessionId: string;
  servers: Array<{ id: string; credentialVersion: number }>;
  appliedAt: string;
};

export type SessionMcpApprovalPolicy = boolean | string[];

export type SessionMcpServerMetadata = {
  id: string;
  name: string | null;
  url: string;
  headerNames: string[];
  credentialVersion: number;
  requireApproval: SessionMcpApprovalPolicy;
  connectionRef: McpServerConnectionRef | null;
};

export type UpdateSessionMcpApprovalPolicyRequest = {
  requireApproval: SessionMcpApprovalPolicy;
};

export type UpdateSessionMcpApprovalPolicyResponse = {
  server: SessionMcpApprovalPolicyTarget;
  effectiveFrom: "next_attempt";
};

export type SessionMcpApprovalPolicyTarget =
  | SessionMcpServerMetadata
  | {
      id: string;
      source: "workspace";
      requireApproval: SessionMcpApprovalPolicy;
    };
