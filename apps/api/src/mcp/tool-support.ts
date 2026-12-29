import type {
  AccessGrant,
  CapabilityCatalogItem,
  SessionAuthorizationOperation,
  SessionAuthorizationSurface,
} from "@opengeni/contracts";
import {
  type CapabilityConnectInput,
  capabilityConnectInputs,
} from "@opengeni/contracts/capability-connect-inputs";
import { MICROSOFT_DYNAMICS_CAPABILITY_ID } from "@opengeni/contracts/microsoft-dynamics";
import {
  type AgentSessionCommandContext,
  type ApiRouteDeps,
  type ConnectionNeedingReconnect,
  type ResolvedSessionAuthorization,
  requireLiveAgentAttemptAuthorization,
  requireSessionAuthorization,
} from "@opengeni/core";
import { getWorkspaceGrant, readTurnSenderAccess } from "@opengeni/db";
import { exactAgentAttemptClaims } from "../sandbox/agent-fleet-context";
import { ToolArgumentError } from "./tool-refusal";

/**
 * How to show a card that asks the person for its connect-time inputs: the
 * card tool posts it, and the agent may fill in values the person already gave.
 */
function connectInputsCardDetail(
  capabilityId: string,
  inputs: readonly CapabilityConnectInput[],
): string {
  const asks = inputs.map((input) => input.label.toLowerCase()).join(" and ");
  const keys = inputs.map((input) => input.id).join(", ");
  return `Call capability_authorization_request with capabilityId ${capabilityId}: its card asks the person for the ${asks}, then signs them in. If they already gave it, also pass it in inputs (${keys}) to fill it in.`;
}

/** How a Microsoft Dynamics environment is connected. */
export const MICROSOFT_DYNAMICS_SETUP_DETAIL = `Each connection is one Dynamics environment. ${connectInputsCardDetail(MICROSOFT_DYNAMICS_CAPABILITY_ID, capabilityConnectInputs("microsoft_dynamics") ?? [])}`;

/**
 * The grant of the person an in-chat setup card is for, as their chat sees it.
 * For an agent, that is the human it acts for, with what their sign-in could
 * do when they sent this turn's message, or their latest message in this chat
 * for a turn the platform started for them (frozen with each message: an
 * embed's token narrows it, and their own workspace counts without a
 * membership). Without such a message it falls back to their membership. Any
 * other caller is the person, with this request's own (already effective)
 * grant.
 */
export async function connectingPersonGrant(
  db: ApiRouteDeps["db"],
  grant: AccessGrant,
  sessionId: string,
): Promise<{
  permissions: readonly string[];
  permissionMode?: "legacy" | "explicit" | undefined;
} | null> {
  const claims = exactAgentAttemptClaims(grant);
  if (!claims) {
    return {
      permissions: grant.permissions,
      ...(grant.permissionMode ? { permissionMode: grant.permissionMode } : {}),
    };
  }
  const { initiatingHumanSubjectId } = await requireLiveAgentAttemptAuthorization(
    db,
    grant,
    sessionId,
  );
  if (!initiatingHumanSubjectId) return null;
  const sent = await readTurnSenderAccess(db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId,
    turnId: claims.turnId,
    subjectId: initiatingHumanSubjectId,
  });
  if (sent) return { permissions: sent.permissions, permissionMode: "explicit" };
  return await getWorkspaceGrant(db, initiatingHumanSubjectId, grant.workspaceId);
}

export type JsonResult = (value: unknown) => {
  content: Array<{ type: "text"; text: string }>;
};

export async function authorizeFirstPartySession(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  operation: SessionAuthorizationOperation,
): Promise<ResolvedSessionAuthorization | null> {
  return await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation,
    surface: "first_party_mcp",
  });
}

// Workspace orchestration for manager-style agents. Session-authenticated
// workers communicate through the typed internal-update plane; only a
// sessionless operator can append a visible prompt through this surface.
export function exactAgentCommandContext(
  grant: AccessGrant,
  callerSessionId: string,
  authorizationSurface?: SessionAuthorizationSurface,
): AgentSessionCommandContext {
  const turnId = grant.metadata?.["turnId"];
  const attemptId = grant.metadata?.["attemptId"];
  const executionGeneration = grant.metadata?.["executionGeneration"];
  if (
    typeof turnId !== "string" ||
    typeof attemptId !== "string" ||
    typeof executionGeneration !== "number" ||
    !Number.isSafeInteger(executionGeneration) ||
    executionGeneration < 1
  ) {
    throw new Error("caller_attempt_claims_missing");
  }
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: grant.subjectId,
    callerSessionId,
    callerTurnId: turnId,
    callerAttemptId: attemptId,
    callerExecutionGeneration: executionGeneration,
    ...(authorizationSurface ? { authorizationSurface } : {}),
  };
}

export type CapabilitySetupProjection =
  | { status: "ready"; action: null; detail: string }
  | {
      status: "authorization_required";
      action: "connect" | "add_credentials" | "enable";
      detail: string;
      /**
       * `not_enabled`: the connector isn't turned on here, and the person
       * already has their one own login for it, which its card uses here
       * without a new sign-in. Absent for an ordinary first connection.
       */
      reason?: "not_enabled";
    }
  | { status: "unavailable"; action: null; detail: string };

export function capabilityReconnectAccountLabel(
  item: Pick<CapabilityCatalogItem, "name">,
  candidate: ConnectionNeedingReconnect,
): string {
  return candidate.ownership === "personal"
    ? `the person's ${item.name} account ${candidate.account}`
    : `the workspace's shared ${item.name} account ${candidate.account}`;
}

export function capabilityRequiredVariables(item: CapabilityCatalogItem): string[] {
  const variableSet = item.metadata.variableSet;
  if (!variableSet || typeof variableSet !== "object" || Array.isArray(variableSet)) return [];
  const required = (variableSet as Record<string, unknown>).requiredVariables;
  return Array.isArray(required)
    ? required.filter((name): name is string => typeof name === "string").slice(0, 64)
    : [];
}

export const SESSION_DISCOVERY_PREVIEW_MAX_BYTES = 16_384;

const SESSION_DISCOVERY_REVISION = /^(?:0|[1-9]\d*)$/;

/** A machine target given by its sandboxes_list id (not "session"/"default"). */
export const UUID_TARGET = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const SESSION_DISCOVERY_REVISION_MAX = (1n << 65n) - 1n;

export function normalizeSessionDiscoveryRevision(value: string, label: string): string {
  if (!SESSION_DISCOVERY_REVISION.test(value)) {
    throw new ToolArgumentError(`sessions_list ${label} must be a decimal activity revision`);
  }
  const revision = BigInt(value);
  if (revision > SESSION_DISCOVERY_REVISION_MAX) {
    throw new ToolArgumentError(
      `sessions_list ${label} exceeds the database activity revision range`,
    );
  }
  return revision.toString();
}
