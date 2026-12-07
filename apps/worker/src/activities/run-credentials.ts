import type {
  ConnectionCredentialsPort,
  CredentialAuthNeededPayload,
  SandboxBackend,
  RunCredentialsRequest,
  Session,
  SessionTurn,
  ToolRef,
} from "@opengeni/contracts";
import type { Settings } from "@opengeni/config";
import { getSessionRootId, type Database } from "@opengeni/db";
import {
  cloudIdentityRunCredentials,
  normalizeRunCredentialsResolution,
  selectedSessionRemoteMcpTargets,
  withCloudIdentity,
  type CloudIdentity,
  type CloudIdentityDeps,
  type NormalizedRunCredentialMaterial,
} from "@opengeni/runtime";
import { workspaceCredentialProviderResolver } from "./workspace-credential-provider";

export type RunCredentialResolutionContext = {
  db: Database;
  connectionCredentials?: ConnectionCredentialsPort | null;
  accountId: string;
  workspaceId: string;
  session: Session;
  turn: SessionTurn & { initiatingHumanSubjectId?: string | null };
  attemptId: string;
  effectiveSandboxBackend: SandboxBackend;
  /** Enables the workspace's configured HTTP credential provider. */
  settings?: Settings;
  initiatingHumanSubjectId?: string | null;
  /** Installed in-process API routes must never enter a product callback. */
  localMcpServerIds?: readonly string[];
  /** Exact execution selection, resolved once at the turn policy boundary. */
  effectiveTools: readonly ToolRef[];
  /**
   * The workspace's native cloud identity
   * (docs/design/native-cloud-identity.md): the worker takes on this role
   * with its own cloud identity and delivers the short-lived result with the
   * run credentials. Null or omitted: none.
   */
  cloudIdentity?: CloudIdentity | null;
  /** Test seam for the worker's own cloud identity and STS transport. */
  cloudIdentityDeps?: CloudIdentityDeps;
};

export type BoundRunCredentialResolver = {
  resolve(input: {
    purpose: "provision" | "renewal";
    forceRefresh: boolean;
  }): Promise<NormalizedRunCredentialMaterial | null>;
};

export function buildRunCredentialsRequest(
  input: Omit<
    RunCredentialResolutionContext,
    "db" | "connectionCredentials" | "settings" | "initiatingHumanSubjectId" | "effectiveTools"
  > & {
    rootSessionId: string;
    purpose: "provision" | "renewal";
    forceRefresh: boolean;
  },
): RunCredentialsRequest {
  return {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.session.id,
    parentSessionId: input.session.parentSessionId,
    rootSessionId: input.rootSessionId,
    sandboxGroupId: input.session.sandboxGroupId,
    turnId: input.turn.id,
    attemptId: input.attemptId,
    executionGeneration: input.turn.executionGeneration,
    initiator: input.turn.initiator,
    initiatorContext: input.turn.initiatorContext,
    effectiveSandboxBackend: input.effectiveSandboxBackend,
    sandboxOs: input.turn.sandboxOs ?? input.session.sandboxOs,
    purpose: input.purpose,
    forceRefresh: input.forceRefresh,
  };
}

export function runCredentialAuthNeededPayloads(
  material: NormalizedRunCredentialMaterial,
): CredentialAuthNeededPayload[] {
  return material.authNeeded.map((notice) => ({
    credentialClass: "run",
    reason: notice.reason,
    ...(notice.providerDomain ? { providerDomain: notice.providerDomain } : {}),
    ...(notice.connectionId ? { connectionId: notice.connectionId } : {}),
    ...(notice.scopes?.length ? { scopes: notice.scopes } : {}),
    ...(notice.resource ? { resource: notice.resource } : {}),
    ...(notice.authorizationUrl ? { authorizationUrl: notice.authorizationUrl } : {}),
    ...(notice.message ? { message: notice.message } : {}),
  }));
}

export function runCredentialModelNote(
  material: NormalizedRunCredentialMaterial,
): string | undefined {
  if (material.authNeeded.length === 0) return undefined;
  return [
    "[Opengeni connected-service status]",
    "One or more host-managed credentials need user attention. Continue with available capabilities, but do not claim the affected service is usable until it is reconnected.",
    JSON.stringify({
      credentials: material.authNeeded.map((notice) => ({
        reason: notice.reason,
        ...(notice.providerDomain ? { providerDomain: notice.providerDomain } : {}),
        ...(notice.resource ? { resource: notice.resource } : {}),
        ...(notice.message ? { message: notice.message } : {}),
      })),
    }),
  ].join("\n");
}

/**
 * Freeze the provider-neutral host credential request to this exact admitted
 * turn. The host selects connections and material; the worker never infers a
 * provider from repositories, environment names, or an Opengeni variable set.
 * A workspace that configured its own HTTP credential provider uses it in
 * place of the deployment's injected port.
 */
export async function bindRunCredentialResolver(
  input: RunCredentialResolutionContext,
): Promise<BoundRunCredentialResolver | null> {
  // Connected Machines own their credentials. Even provider lookup/callback
  // must not be performed for a turn executing on the user's machine.
  if (input.effectiveSandboxBackend === "selfhosted") return null;
  const workspaceResolver = input.settings
    ? await workspaceCredentialProviderResolver(
        input.db,
        input.settings,
        { accountId: input.accountId, workspaceId: input.workspaceId },
        input.turn.initiatingHumanSubjectId ?? null,
        {
          mcpServers: selectedSessionRemoteMcpTargets(
            input.settings,
            input.session.mcpServers ?? [],
            input.effectiveTools,
            (input.localMcpServerIds ?? []).map((id) => ({ id })),
          ),
        },
      )
    : null;
  const hostResolver =
    workspaceResolver ??
    (input.effectiveSandboxBackend === "none"
      ? undefined
      : input.connectionCredentials?.runCredentials);
  // Without a sandbox there is nothing to deliver cloud credentials to.
  const resolver =
    input.cloudIdentity && input.effectiveSandboxBackend !== "none"
      ? withCloudIdentity(
          hostResolver,
          cloudIdentityRunCredentials(input.cloudIdentity, input.cloudIdentityDeps),
        )
      : hostResolver;
  if (!resolver) return null;
  const rootSessionId = await getSessionRootId(input.db, input.workspaceId, input.session.id);
  if (!rootSessionId) {
    throw new Error(`cannot resolve run credentials for missing session ${input.session.id}`);
  }
  const scope = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.session.id,
  };
  // A renewable resolver belongs to one admitted turn, even if its caller
  // subsequently replaces or mutates an in-memory session/turn projection.
  const frozenRequest = structuredClone(
    buildRunCredentialsRequest({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      session: input.session,
      turn: input.turn,
      attemptId: input.attemptId,
      effectiveSandboxBackend: input.effectiveSandboxBackend,
      rootSessionId,
      purpose: "provision",
      forceRefresh: false,
    }),
  );
  return {
    resolve: async ({ purpose, forceRefresh }) => {
      const resolution = await resolver({ ...frozenRequest, purpose, forceRefresh });
      return normalizeRunCredentialsResolution(resolution, scope);
    },
  };
}
