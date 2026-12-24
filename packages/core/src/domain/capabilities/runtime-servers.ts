import { CODEX_APPS_MCP_SERVER_ID } from "@opengeni/codex";
import { type Settings, environmentsEncryptionKeyBytes } from "@opengeni/config";
import type { McpPersonalConnectionDelegation } from "@opengeni/contracts";
import {
  type ApiIntegrationRuntime,
  type Database,
  type EnabledMcpCapabilityServer,
  decryptedCapabilityHeaders,
  listEnabledMcpCapabilityServers,
  listInstalledApiIntegrations,
  rlsContextForWorkspace,
} from "@opengeni/db";
import type { ConnectionAccountReads } from "../connection-account-reads";
import { applyNangoBackendsToSettings, nangoBackendsFor } from "../nango-integrations";
import { personalWorkspaceOwnerOriginConnections } from "../personal-connection-delegations";
import {
  personalWorkspaceExtensionApiIntegrations,
  personalWorkspaceExtensionMcpServers,
  personalWorkspaceExtensionSubject,
} from "../personal-workspace-connectors";
import {
  apiIntegrationIsExecutable,
  apiIntegrationsMatchingDelegations,
  listInstalledApiIntegrationsForDelegations,
  settingsWithApiIntegrationServers,
} from "./api-integration-servers";
import {
  type CodexAppsDesignationForRun,
  type CodexAppsRunContext,
  resolveCodexAppsDesignationForRun,
  settingsWithCodexAppsMcpServer,
} from "./codex-apps";

export async function settingsWithEnabledCapabilityMcpServers(
  db: Database,
  workspaceId: string,
  settings: Settings,
  options?: {
    subjectId?: string;
    personalConnectionDelegations?: readonly McpPersonalConnectionDelegation[];
    onResolvedApiIntegrations?: (integrations: readonly ApiIntegrationRuntime[]) => void;
    /** Every enabled capability server read, before static-id shadowing. */
    onResolvedCapabilityServers?: (servers: readonly EnabledMcpCapabilityServer[]) => void;
    /**
     * The Codex Apps designation the caller already resolves (a claim reads
     * its cutover once), or what it knows for resolving it here.
     */
    codexApps?: Promise<CodexAppsDesignationForRun | null> | CodexAppsRunContext;
    /**
     * `db` is one bounded transaction: run the reads one after another, since
     * its RLS scopes must not overlap.
     */
    oneReadAtATime?: boolean;
    /** The workspace's organization, when the caller knows it (skips a lookup). */
    accountId?: string;
    /**
     * One connection-account resolution's shared reads, when `db` is that
     * resolution's transaction (see `ConnectionAccountReads`).
     */
    connectionAccountReads?: ConnectionAccountReads;
  },
): Promise<Settings> {
  const nangoBackends = await nangoBackendsFor(db, settings);
  settings = applyNangoBackendsToSettings(settings, nangoBackends);
  const readApiIntegrations = () =>
    options?.subjectId
      ? listInstalledApiIntegrations(db, workspaceId, options.subjectId)
      : listInstalledApiIntegrationsForDelegations(
          db,
          workspaceId,
          options?.personalConnectionDelegations ?? [],
        );
  // Registration is dropped below when Apps are off for the deployment, so
  // resolving the designation then would be pure cost.
  const readCodexAppsDesignation = () =>
    !settings.codexConnectedAppsEnabled
      ? Promise.resolve(null)
      : options?.codexApps instanceof Promise
        ? options.codexApps
        : resolveCodexAppsDesignationForRun(db, workspaceId, options?.codexApps ?? {});
  let enabled: Awaited<ReturnType<typeof listEnabledMcpCapabilityServers>>;
  let apiIntegrations: Awaited<ReturnType<typeof readApiIntegrations>>;
  let codexAppsDesignation: Awaited<ReturnType<typeof readCodexAppsDesignation>>;
  if (options?.oneReadAtATime) {
    enabled = await listEnabledMcpCapabilityServers(db, workspaceId);
    apiIntegrations = await readApiIntegrations();
    codexAppsDesignation = await readCodexAppsDesignation();
  } else {
    // The integration read starts first: callers that pass a transaction rely
    // on its subject scope being established before the other reads begin.
    const apiIntegrationsPromise = readApiIntegrations();
    [enabled, apiIntegrations, codexAppsDesignation] = await Promise.all([
      listEnabledMcpCapabilityServers(db, workspaceId),
      apiIntegrationsPromise,
      readCodexAppsDesignation(),
    ]);
  }
  // A Personal workspace also carries its owner's "Only me" connectors from
  // the organization's other workspaces. Read after the reads above so no RLS
  // scope overlaps on a caller's transaction.
  const extensionSubject = personalWorkspaceExtensionSubject(options ?? {});
  if (extensionSubject) {
    const accountId =
      options?.accountId ??
      (options?.codexApps && !(options.codexApps instanceof Promise)
        ? options.codexApps.accountId
        : undefined) ??
      (await rlsContextForWorkspace(db, workspaceId)).accountId;
    const origins = await personalWorkspaceOwnerOriginConnections(
      db,
      { accountId, workspaceId, subjectId: extensionSubject },
      options?.connectionAccountReads,
    );
    if (origins.length > 0) {
      enabled = [
        ...enabled,
        ...(await personalWorkspaceExtensionMcpServers(db, {
          workspaceId,
          subjectId: extensionSubject,
          accountId,
          origins,
          ownServers: [...settings.mcpServers, ...enabled],
        })),
      ];
      const carriedApiIntegrations = await personalWorkspaceExtensionApiIntegrations(db, {
        workspaceId,
        subjectId: extensionSubject,
        accountId,
        origins,
        ownIntegrations: apiIntegrations,
        takenServerIds: [
          ...settings.mcpServers.map((server) => server.id),
          ...enabled.map((server) => server.id),
          ...apiIntegrations.map((integration) => integration.serverId),
        ],
      });
      // A turn acting only through frozen delegations keeps exactly those.
      apiIntegrations = [
        ...apiIntegrations,
        ...(options?.subjectId
          ? carriedApiIntegrations
          : apiIntegrationsMatchingDelegations(
              carriedApiIntegrations,
              options?.personalConnectionDelegations ?? [],
            )),
      ];
    }
  }
  apiIntegrations = apiIntegrations.filter((integration) =>
    apiIntegrationIsExecutable(integration, settings, workspaceId),
  );
  options?.onResolvedApiIntegrations?.(apiIntegrations);
  options?.onResolvedCapabilityServers?.(enabled);
  return applyNangoBackendsToSettings(
    settingsWithCodexAppsMcpServer(
      settingsWithApiIntegrationServers(
        settingsWithMcpCapabilityServers(settings, enabled),
        apiIntegrations,
        workspaceId,
      ),
      codexAppsDesignation !== null,
    ),
    nangoBackends,
  );
}

/**
 * Target ids a live fence could still find among a Personal workspace's
 * carried connectors: connector ids nothing else resolved. Account route ids
 * (`mcpAccountRouteId`) always arrive beside their canonical connector id, and
 * Codex Apps resolves on its own, so neither is a candidate.
 */
export function carriedConnectorCandidateIds(
  serverIds: Iterable<string>,
  resolvedIds: Iterable<string>,
): string[] {
  const resolved = new Set(resolvedIds);
  return [...serverIds].filter(
    (id) =>
      !resolved.has(id) && id !== CODEX_APPS_MCP_SERVER_ID && !/^account-[0-9a-f]{64}$/u.test(id),
  );
}

/**
 * `settingsWithEnabledCapabilityMcpServers` for a live target fence: only the
 * rows that can produce `serverIds`. That is the capability installations that
 * produced them at preparation plus any catalog item explicitly claiming one of
 * those ids (shadowing), integrations with exactly those runtime keys (read
 * with the same subject visibility), and the Codex designation only when Codex
 * Apps itself is a target. Static servers come from `settings`, unchanged.
 * Restricted to `serverIds`, the result equals the complete projection.
 */
export async function settingsWithEnabledCapabilityMcpServersForTargets(
  db: Database,
  workspaceId: string,
  settings: Settings,
  options: {
    subjectId: string;
    accountId: string;
    serverIds: readonly string[];
    capabilityIds: readonly string[];
    onResolvedApiIntegrations?: (integrations: readonly ApiIntegrationRuntime[]) => void;
    /** Checked between reads: a stopped caller starts no further read. */
    signal?: AbortSignal;
  },
): Promise<Settings> {
  const nangoBackends = await nangoBackendsFor(db, settings);
  settings = applyNangoBackendsToSettings(settings, nangoBackends);
  const serverIds = new Set(options.serverIds);
  // One RLS scope at a time: `db` may be a single bounded transaction.
  const enabled = (
    await listEnabledMcpCapabilityServers(db, workspaceId, {
      capabilityIds: options.capabilityIds,
      serverIds: [...serverIds],
    })
  ).filter((server) => serverIds.has(server.id));
  options.signal?.throwIfAborted();
  const apiIntegrations = (
    await listInstalledApiIntegrations(db, workspaceId, options.subjectId, [...serverIds])
  ).filter((integration) => apiIntegrationIsExecutable(integration, settings, workspaceId));
  options.signal?.throwIfAborted();
  // The fence re-derives a Personal workspace's carried connectors live: a
  // lost origin membership or removed connection drops them here too. Only a
  // connector id nothing above resolved can be a carried one, so a fence whose
  // connectors all resolved here (every shared-workspace fence) reads nothing
  // more.
  const unresolved = carriedConnectorCandidateIds(serverIds, [
    ...[...settings.mcpServers, ...enabled].map((server) => server.id),
    ...apiIntegrations.map((integration) => integration.serverId),
  ]);
  if (unresolved.length > 0) {
    const origins = await personalWorkspaceOwnerOriginConnections(db, {
      accountId: options.accountId,
      workspaceId,
      subjectId: options.subjectId,
    });
    options.signal?.throwIfAborted();
    if (origins.length > 0) {
      // Duplicate checks need the workspace's complete own set, not only the
      // targets; read it only once the workspace is a Personal one.
      const ownMcp = [
        ...settings.mcpServers,
        ...(await listEnabledMcpCapabilityServers(db, workspaceId)),
      ];
      enabled.push(
        ...(
          await personalWorkspaceExtensionMcpServers(db, {
            workspaceId,
            subjectId: options.subjectId,
            accountId: options.accountId,
            origins,
            ownServers: ownMcp,
          })
        ).filter((server) => serverIds.has(server.id)),
      );
      options.signal?.throwIfAborted();
      apiIntegrations.push(
        ...(
          await personalWorkspaceExtensionApiIntegrations(db, {
            workspaceId,
            subjectId: options.subjectId,
            accountId: options.accountId,
            origins,
            serverIds: unresolved,
            takenServerIds: async () => [
              ...ownMcp.map((server) => server.id),
              ...enabled.map((server) => server.id),
              ...(await listInstalledApiIntegrations(db, workspaceId, options.subjectId)).map(
                (integration) => integration.serverId,
              ),
            ],
          })
        ).filter((integration) => apiIntegrationIsExecutable(integration, settings, workspaceId)),
      );
      options.signal?.throwIfAborted();
    }
  }
  const codexAppsDesignation =
    settings.codexConnectedAppsEnabled && serverIds.has(CODEX_APPS_MCP_SERVER_ID)
      ? await resolveCodexAppsDesignationForRun(db, workspaceId, { accountId: options.accountId })
      : null;
  options.onResolvedApiIntegrations?.(apiIntegrations);
  return applyNangoBackendsToSettings(
    settingsWithCodexAppsMcpServer(
      settingsWithApiIntegrationServers(
        settingsWithMcpCapabilityServers(settings, enabled),
        apiIntegrations,
        workspaceId,
      ),
      codexAppsDesignation !== null,
    ),
    nangoBackends,
  );
}

export function settingsWithMcpCapabilityServers(
  settings: Settings,
  enabled: EnabledMcpCapabilityServer[],
): Settings {
  if (enabled.length === 0) {
    return settings;
  }
  const encryptionKey = environmentsEncryptionKeyBytes(settings);
  const existingIds = new Set(settings.mcpServers.map((server) => server.id));
  const dynamicServers = enabled
    .filter((server) => !existingIds.has(server.id))
    .flatMap((server) => {
      const headers = decryptedCapabilityHeaders(server, encryptionKey);
      if (headers === "unavailable" && !server.connectionRef) {
        // Without its credential headers this server can only fail auth at
        // connect time and break agent turns; leave it out of the run.
        return [];
      }
      return [
        {
          id: server.id,
          name: server.name,
          url: server.url,
          ...(server.approvalIdentityUrl
            ? { approvalIdentityUrl: server.approvalIdentityUrl }
            : {}),
          ...(server.allowedTools ? { allowedTools: server.allowedTools } : {}),
          ...(server.timeoutMs ? { timeoutMs: server.timeoutMs } : {}),
          cacheToolsList: server.cacheToolsList ?? false,
          ...(server.requireApproval !== undefined
            ? { requireApproval: server.requireApproval }
            : {}),
          ...(headers && headers !== "unavailable" ? { headers } : {}),
          ...(server.connectionRef ? { connectionRef: server.connectionRef } : {}),
          // Attached by the customer, not run by Opengeni (metrics and failure
          // attribution only; the runtime keeps our own bridges and servers ours).
          origin: "customer" as const,
        },
      ];
    });
  return dynamicServers.length
    ? { ...settings, mcpServers: [...settings.mcpServers, ...dynamicServers] }
    : settings;
}
