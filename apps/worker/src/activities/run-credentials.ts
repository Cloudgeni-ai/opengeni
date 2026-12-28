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
  renewableRunCredentialMaterial,
  selectedSessionRemoteMcpTargets,
  type NormalizedRunCredentialMaterial,
} from "@opengeni/runtime";
import {
  sessionCloudIdentityResolvers,
  sessionCloudIdentitySelection,
  type SessionCloudIdentityResolver,
} from "./session-cloud-identities";
import { CLOUD_IDENTITY_KEEP_MARGIN_MS } from "./cloud-identity-resolver";
import { cloudIdentityFileDirectory } from "./cloud-identity-run-credentials";
import { credentialRequestWithout, type TurnPersonWhoLeft } from "./host-credential-identity";
import {
  nextRunCredentialRenewalDelay,
  RUN_CREDENTIAL_MAX_RETRY_MS,
  RUN_CREDENTIAL_MIN_REFRESH_MS,
  runCredentialRenewalExpiry,
} from "./run-credential-renewal";
import {
  CredentialProviderError,
  workspaceCredentialProviderResolver,
} from "./workspace-credential-provider";

// Next to a cloud identity, a renewal waits at most this long for the provider, so
// the AWS keys' renewal or withdrawal is written in time; a slower provider
// answer is used by the next renewal.
const PROVIDER_RENEWAL_WAIT_MS = 20_000;

/**
 * Azure and GCP files a later attempt could not renew (its exchange failed)
 * stay on the box for background commands while at least this long is left
 * before they expire: the keep margin and the longest wait for the next
 * write, which checks again.
 */
export const CLOUD_IDENTITY_KEEP_MIN_REMAINING_SECONDS =
  (CLOUD_IDENTITY_KEEP_MARGIN_MS + RUN_CREDENTIAL_MAX_RETRY_MS) / 1_000;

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
  /** Who the provider must no longer hear of. */
  personWhoLeft: TurnPersonWhoLeft;
  /** Installed in-process API routes must never enter a product callback. */
  localMcpServerIds?: readonly string[];
  /** Exact execution selection, resolved once at the turn policy boundary. */
  effectiveTools: readonly ToolRef[];
  /** Test seam: how long a renewal next to a cloud identity waits for the provider. */
  providerRenewalWaitMs?: number;
  /**
   * Told when the turn binds nothing but should still withdraw Azure and GCP
   * files an earlier turn left for its background commands (see
   * sessionCloudIdentitySelection's `withdrawsEarlier`).
   */
  onWithdrawEarlierCloudFiles?: () => void;
};

export type BoundRunCredentialResolver = {
  resolve(input: {
    purpose: "provision" | "renewal";
    forceRefresh: boolean;
    /**
     * A timer renewal: a source that is not due keeps its material. Without
     * it (an explicit refresh), every source renews.
     */
    scheduled?: boolean;
  }): Promise<NormalizedRunCredentialMaterial | null>;
  /**
   * The renewable cloud identity files (Azure, GCP) of the latest
   * resolution, which background commands keep using after the turn. Null
   * when there are none.
   */
  backgroundCloudIdentities?(): BackgroundCloudIdentityMaterial | null;
  /**
   * Directories under `live/files` of the clouds whose latest renewal failed
   * on the identity their files come from: writes carry them over while
   * enough time is left (CLOUD_IDENTITY_KEEP_MIN_REMAINING_SECONDS).
   */
  keptCloudDirectories?(): string[];
};

/** Renewable cloud identity files for background commands after their turn. */
export { sessionCloudIdentityResolvers, type SessionCloudIdentityResolver };

export type BackgroundCloudIdentityMaterial = {
  material: NormalizedRunCredentialMaterial;
  /** The clouds whose files `material` holds. */
  clouds: Array<"azure" | "gcp">;
  /** The identity binding each of those clouds' files come from. */
  identities: { azure?: string; gcp?: string };
  /** When each of those clouds' files expire. */
  expiresAt: { azure?: Date; gcp?: Date };
  /** When their resolvers want to be called again. */
  renewAt: Date | null;
  /**
   * Clouds whose renewal failed on the same identity: their files already on
   * the box are carried over while enough time is left, not written from
   * `material`.
   */
  kept?: KeptCloudDirectory[];
};

export type KeptCloudDirectory = {
  cloud: "azure" | "gcp";
  binding: string;
  /** Under `live/files`. */
  directory: string;
};

/**
 * The clouds whose renewal failed (not those no longer set up) on a known
 * binding, and that `material` carries no files for.
 */
export function keptCloudDirectories(
  clouds: ReadonlyArray<{
    cloud: SessionCloudIdentityResolver["cloud"];
    binding?: string | null;
    failed?: boolean;
    material: NormalizedRunCredentialMaterial | null;
  }>,
): KeptCloudDirectory[] {
  const kept: KeptCloudDirectory[] = [];
  for (const entry of clouds) {
    if (entry.cloud === "aws" || !entry.failed || !entry.binding) continue;
    if (renewableRunCredentialMaterial(entry.material)) continue;
    kept.push({
      cloud: entry.cloud,
      binding: entry.binding,
      directory: cloudIdentityFileDirectory(entry.cloud, entry.binding),
    });
  }
  return kept;
}

/**
 * The part of cloud identity material that background commands keep after
 * their turn: the renewable Azure and GCP files. AWS keys are environment
 * values a process captures when it starts, so they are left out.
 */
export function backgroundCloudIdentityMaterial(
  clouds: ReadonlyArray<{
    cloud: SessionCloudIdentityResolver["cloud"];
    binding?: string | null;
    /** Its renewal failed: its files on the box may be kept. */
    failed?: boolean;
    material: NormalizedRunCredentialMaterial | null;
    renewAt: number | null;
  }>,
): BackgroundCloudIdentityMaterial | null {
  let merged: NormalizedRunCredentialMaterial | null = null;
  const delivered: Array<"azure" | "gcp"> = [];
  const identities: { azure?: string; gcp?: string } = {};
  const expiresAt: { azure?: Date; gcp?: Date } = {};
  const wakes: number[] = [];
  for (const entry of clouds) {
    if (entry.cloud === "aws") continue;
    if (entry.renewAt !== null) wakes.push(entry.renewAt);
    const renewable = renewableRunCredentialMaterial(entry.material);
    if (!renewable) continue;
    delivered.push(entry.cloud);
    if (entry.binding) identities[entry.cloud] = entry.binding;
    if (renewable.expiresAt) expiresAt[entry.cloud] = renewable.expiresAt;
    merged = mergeRunCredentialMaterial(merged, renewable);
  }
  const kept = keptCloudDirectories(clouds);
  if (!merged && kept.length === 0) return null;
  return {
    material: merged ?? emptyRunCredentialMaterial(),
    clouds: delivered,
    identities,
    expiresAt,
    renewAt: wakes.length ? new Date(Math.min(...wakes)) : null,
    ...(kept.length ? { kept } : {}),
  };
}

export function buildRunCredentialsRequest(
  input: Omit<
    RunCredentialResolutionContext,
    | "db"
    | "connectionCredentials"
    | "settings"
    | "initiatingHumanSubjectId"
    | "personWhoLeft"
    | "effectiveTools"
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
    input.effectiveSandboxBackend === "none"
      ? undefined
      : input.connectionCredentials?.runCredentials;
  const resolver = workspaceResolver ?? hostResolver;
  // The session's cloud identities (an AWS role, Azure and GCP identity:
  // its agent's choice or the workspace default) add to whichever provider
  // applies; they never replace it.
  const cloudSelection =
    input.settings && input.effectiveSandboxBackend !== "none"
      ? await sessionCloudIdentitySelection(input.db, input.settings, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.session.id,
          session: input.session,
        })
      : null;
  const cloudResolvers = cloudSelection?.resolvers ?? [];
  if (!resolver && cloudResolvers.length === 0) {
    // Whatever binds writes its own files, which replace earlier ones.
    if (cloudSelection?.withdrawsEarlier) input.onWithdrawEarlierCloudFiles?.();
    return null;
  }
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
  const resolveProvided = async (request: RunCredentialsRequest) => {
    const left = await input.personWhoLeft(request.purpose === "provision" ? "start" : "now");
    const asked = credentialRequestWithout(request, left);
    return normalizeRunCredentialsResolution(
      workspaceResolver
        ? await workspaceResolver(asked, left !== null)
        : await hostResolver!(asked),
      scope,
    );
  };
  if (cloudResolvers.length === 0) {
    return {
      resolve: async ({ purpose, forceRefresh }) =>
        await resolveProvided({ ...frozenRequest, purpose, forceRefresh }),
    };
  }
  // Next to a cloud identity (AWS role, Azure or GCP identity), each source
  // renews on its own schedule, and the generation's renewAt is the earliest
  // of them. A renewal calls the provider only when it is due (with the
  // caller's forceRefresh), so cloud retries never call it. A failed provider
  // renewal keeps its material until that material expires and retries on
  // its own backoff, so it never holds back a cloud identity's renewal or
  // withdrawal. Each cloud resolver re-reads its settings every time and
  // calls the cloud only when its material needs it.
  let provided: {
    material: NormalizedRunCredentialMaterial | null;
    dueAt: number;
  } | null = null;
  let providerRetryMs = RUN_CREDENTIAL_MIN_REFRESH_MS;
  // Set while the provider's last renewal failed.
  let providerFailure: string | null = null;
  let providerInFlight: Promise<void> | null = null;
  const fetchProvided = async (request: RunCredentialsRequest): Promise<void> => {
    try {
      const material = await resolveProvided(request);
      const settledAt = Date.now();
      provided = {
        material,
        dueAt:
          settledAt +
          nextRunCredentialRenewalDelay(runCredentialRenewalExpiry(material), settledAt),
      };
      providerRetryMs = RUN_CREDENTIAL_MIN_REFRESH_MS;
      providerFailure = null;
    } catch (error) {
      // A failed provision fails as it does without a cloud identity.
      if (request.purpose === "provision") throw error;
      provided = { material: provided?.material ?? null, dueAt: Date.now() + providerRetryMs };
      providerRetryMs = Math.min(providerRetryMs * 2, RUN_CREDENTIAL_MAX_RETRY_MS);
      providerFailure =
        error instanceof CredentialProviderError
          ? error.message.slice(0, 300)
          : error instanceof Error
            ? error.name
            : "unknown error";
    }
  };
  const renewProvided = async (
    request: RunCredentialsRequest,
    scheduled: boolean,
  ): Promise<void> => {
    if (request.purpose === "provision") return await fetchProvided(request);
    if (scheduled && provided && provided.dueAt - Date.now() > RUN_CREDENTIAL_MIN_REFRESH_MS) {
      return;
    }
    // One provider request at a time; its answer lands whenever it settles.
    const operation = (providerInFlight ??= fetchProvided(request).finally(() => {
      providerInFlight = null;
    }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = await Promise.race([
      operation.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(
          () => resolve(false),
          input.providerRenewalWaitMs ?? PROVIDER_RENEWAL_WAIT_MS,
        );
      }),
    ]).finally(() => clearTimeout(timer));
    if (!waited) {
      // Still pending: the next renewal comes on the provider's backoff, and
      // once none of its material is left, the notice says so.
      provided = { material: provided?.material ?? null, dueAt: Date.now() + providerRetryMs };
      providerRetryMs = Math.min(providerRetryMs * 2, RUN_CREDENTIAL_MAX_RETRY_MS);
      providerFailure = "no answer in time";
    }
  };
  // Expired provider material is withdrawn, not served again.
  const liveProvided = (at: number) => {
    const material = provided?.material ?? null;
    return material && (material.expiresAt === null || material.expiresAt.getTime() > at)
      ? material
      : null;
  };
  // Each cloud identity is an overlay with its own schedule and backoff.
  const overlays = cloudResolvers.map((cloud) => {
    let retryMs = 30_000;
    return async (
      request: RunCredentialsRequest,
      scheduled: boolean,
    ): Promise<{
      material: NormalizedRunCredentialMaterial | null;
      renewAt: number | null;
      failed: boolean;
    }> => {
      try {
        const resolution = await cloud.resolver(request, { scheduled });
        retryMs = 30_000;
        return {
          material: normalizeRunCredentialsResolution(resolution, scope),
          renewAt: resolution.renewAt ? Date.parse(resolution.renewAt) : null,
          failed: resolution.status === "auth_needed",
        };
      } catch (error) {
        // Unusable cloud material never fails the turn or another source's renewal.
        const renewAt = Date.now() + retryMs;
        retryMs = Math.min(retryMs * 2, RUN_CREDENTIAL_MAX_RETRY_MS);
        return {
          material: {
            ...emptyRunCredentialMaterial(),
            authNeeded: [
              {
                reason: "refresh_failed",
                providerDomain: cloud.providerDomain,
                message: `Opengeni could not deliver the workspace's ${cloud.label} (${error instanceof Error ? error.name : "unknown error"}). It tries again shortly.`,
              },
            ],
          },
          renewAt,
          failed: true,
        };
      }
    };
  });
  let background: BackgroundCloudIdentityMaterial | null = null;
  return {
    backgroundCloudIdentities: () => background,
    keptCloudDirectories: () => (background?.kept ?? []).map((kept) => kept.directory),
    resolve: async ({ purpose, forceRefresh, scheduled = false }) => {
      const request = { ...frozenRequest, purpose, forceRefresh };
      const [, ...clouds] = await Promise.all([
        resolver ? renewProvided(request, scheduled) : undefined,
        ...overlays.map((overlay) => overlay(request, scheduled)),
      ]);
      background = backgroundCloudIdentityMaterial(
        clouds.map((cloud, index) => ({
          ...cloud,
          cloud: cloudResolvers[index]!.cloud,
          binding: cloudResolvers[index]!.binding(),
        })),
      );
      const at = Date.now();
      const base = liveProvided(at);
      const wakes = [
        ...(provided ? [provided.dueAt] : []),
        ...(base?.expiresAt ? [base.expiresAt.getTime()] : []),
        ...clouds.flatMap((cloud) => (cloud.renewAt === null ? [] : [cloud.renewAt])),
      ];
      // An empty generation still withdraws earlier material and carries the
      // schedule.
      // Without usable provider material, a failing provider is a notice, so
      // the renewal is not reported as complete.
      const providerNotice =
        providerFailure && !base
          ? {
              ...emptyRunCredentialMaterial(),
              authNeeded: [
                {
                  reason: "refresh_failed" as const,
                  message: `Opengeni could not renew the workspace's credentials from its credential provider (${providerFailure}). It tries again shortly.`,
                },
              ],
            }
          : null;
      const merged =
        clouds.reduce<NormalizedRunCredentialMaterial | null>(
          (material, cloud) => mergeRunCredentialMaterial(material, cloud.material),
          base ?? providerNotice,
        ) ?? (wakes.length ? emptyRunCredentialMaterial() : null);
      return merged && wakes.length ? { ...merged, renewAt: new Date(Math.min(...wakes)) } : merged;
    },
  };
}

function emptyRunCredentialMaterial(): NormalizedRunCredentialMaterial {
  return { environment: {}, files: [], fileEnvironment: {}, expiresAt: null, authNeeded: [] };
}

/**
 * A workspace cloud identity replaces the base source's static sign-in for
 * that cloud, so tools never mix a federated token with an old client
 * secret or access token.
 */
const SUPERSEDED_BY: Record<string, readonly string[]> = {
  AZURE_FEDERATED_TOKEN_FILE: [
    "AZURE_CLIENT_SECRET",
    "AZURE_CLIENT_CERTIFICATE_PATH",
    "AZURE_CLIENT_CERTIFICATE_PASSWORD",
    "AZURE_USERNAME",
    "AZURE_PASSWORD",
    "ARM_CLIENT_SECRET",
    "ARM_CLIENT_SECRET_FILE_PATH",
    "ARM_CLIENT_ID_FILE_PATH",
    "ARM_CLIENT_CERTIFICATE_PATH",
    "ARM_CLIENT_CERTIFICATE_PASSWORD",
    "ARM_CLIENT_CERTIFICATE",
    "ARM_OIDC_TOKEN",
    "ARM_OIDC_REQUEST_TOKEN",
    "ARM_OIDC_REQUEST_URL",
    "ARM_USE_MSI",
    "ARM_USE_CLI",
  ],
  GOOGLE_APPLICATION_CREDENTIALS: [
    "GOOGLE_CREDENTIALS",
    "GOOGLE_CLOUD_KEYFILE_JSON",
    "GCLOUD_KEYFILE_JSON",
    "GOOGLE_OAUTH_ACCESS_TOKEN",
    "CLOUDSDK_AUTH_ACCESS_TOKEN",
    "CLOUDSDK_AUTH_ACCESS_TOKEN_FILE",
    "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
  ],
};

/**
 * One generation from two independent sources. `overlay` wins for a variable
 * or file path both set, and drops the base's static sign-in for a cloud it
 * federates; the earliest expiry drives renewal; notices from both are kept.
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
  for (const name of [...overlayNames]) {
    for (const superseded of SUPERSEDED_BY[name] ?? []) overlayNames.add(superseded);
  }
  const overlayPaths = new Set(overlay.files.map((file) => file.path));
  const keep = (entries: Record<string, string>) =>
    Object.fromEntries(Object.entries(entries).filter(([name]) => !overlayNames.has(name)));
  const expiries = [base.expiresAt, overlay.expiresAt].filter(
    (expiry): expiry is Date => expiry !== null,
  );
  const mcp = [...(base.mcp ?? []), ...(overlay.mcp ?? [])];
  return {
    environment: { ...keep(base.environment), ...overlay.environment },
    files: [...base.files.filter((file) => !overlayPaths.has(file.path)), ...overlay.files],
    fileEnvironment: { ...keep(base.fileEnvironment), ...overlay.fileEnvironment },
    expiresAt: expiries.length
      ? new Date(Math.min(...expiries.map((expiry) => expiry.getTime())))
      : null,
    authNeeded: [...base.authNeeded, ...overlay.authNeeded],
    ...(mcp.length ? { mcp } : {}),
  };
}
