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
  normalizeRunCredentialsResolution,
  selectedSessionRemoteMcpTargets,
  type NormalizedRunCredentialMaterial,
} from "@opengeni/runtime";
import { workspaceAwsRoleResolver } from "./aws-role-run-credentials";
import {
  nextRunCredentialRenewalDelay,
  RUN_CREDENTIAL_MIN_REFRESH_MS,
  runCredentialRenewalExpiry,
} from "./run-credential-renewal";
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
  const resolver =
    workspaceResolver ??
    (input.effectiveSandboxBackend === "none"
      ? undefined
      : input.connectionCredentials?.runCredentials);
  // The workspace's AWS role adds to whichever provider applies; it never
  // replaces it.
  const awsRoleResolver =
    input.settings && input.effectiveSandboxBackend !== "none"
      ? await workspaceAwsRoleResolver(input.db, input.settings, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
        })
      : null;
  if (!resolver && !awsRoleResolver) return null;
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
  // Next to an AWS role, a renewal reuses the provider's material until the
  // provider itself is due, so STS retries never call the provider each time.
  // The role is read on every renewal, so its changes apply at once.
  let provided: { material: NormalizedRunCredentialMaterial | null; dueAt: number } | null = null;
  const fromProvider = async (
    reusable: boolean,
    fetch: () => Promise<NormalizedRunCredentialMaterial | null>,
  ): Promise<NormalizedRunCredentialMaterial | null> => {
    if (reusable && provided && provided.dueAt - Date.now() > RUN_CREDENTIAL_MIN_REFRESH_MS) {
      return provided.material;
    }
    const material = await fetch();
    const fetchedAt = Date.now();
    provided = {
      material,
      dueAt:
        fetchedAt + nextRunCredentialRenewalDelay(runCredentialRenewalExpiry(material), fetchedAt),
    };
    return material;
  };
  return {
    resolve: async ({ purpose, forceRefresh }) => {
      const request = { ...frozenRequest, purpose, forceRefresh };
      const reusable = Boolean(awsRoleResolver) && purpose === "renewal" && !forceRefresh;
      const [base, awsRole] = await Promise.all([
        resolver
          ? fromProvider(reusable, () =>
              resolver(request).then((resolution) =>
                normalizeRunCredentialsResolution(resolution, scope),
              ),
            )
          : null,
        awsRoleResolver
          ? awsRoleResolver(request).then((resolution) => {
              const material = normalizeRunCredentialsResolution(resolution, scope);
              // Without keys, the retry time schedules the next attempt.
              return material && resolution.status === "auth_needed" && resolution.retryAt
                ? { ...material, expiresAt: new Date(resolution.retryAt) }
                : material;
            })
          : null,
      ]);
      return mergeRunCredentialMaterial(base, awsRole);
    },
  };
}

/**
 * One generation from two independent sources. `overlay` wins for a variable
 * both set; the earliest expiry drives renewal; notices from both are kept.
 */
export function mergeRunCredentialMaterial(
  base: NormalizedRunCredentialMaterial | null,
  overlay: NormalizedRunCredentialMaterial | null,
): NormalizedRunCredentialMaterial | null {
  if (!base || !overlay) return base ?? overlay;
  const overlayNames = new Set([
    ...Object.keys(overlay.environment),
    ...Object.keys(overlay.fileEnvironment),
  ]);
  const keep = (entries: Record<string, string>) =>
    Object.fromEntries(Object.entries(entries).filter(([name]) => !overlayNames.has(name)));
  const expiries = [base.expiresAt, overlay.expiresAt].filter(
    (expiry): expiry is Date => expiry !== null,
  );
  const mcp = [...(base.mcp ?? []), ...(overlay.mcp ?? [])];
  return {
    environment: { ...keep(base.environment), ...overlay.environment },
    files: [...base.files, ...overlay.files],
    fileEnvironment: { ...keep(base.fileEnvironment), ...overlay.fileEnvironment },
    expiresAt: expiries.length
      ? new Date(Math.min(...expiries.map((expiry) => expiry.getTime())))
      : null,
    authNeeded: [...base.authNeeded, ...overlay.authNeeded],
    ...(mcp.length ? { mcp } : {}),
  };
}
