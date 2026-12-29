import {
  codeSearchDeploymentPolicy,
  resolveWebSearchProvider,
  dbSearchPath,
  getSettings,
  environmentsEncryptionKeyBytes,
  resolveNatsComponentAuth,
} from "@opengeni/config";
import {
  configureChildLifecycleNotices,
  configurePolicyPredecessorResolver,
  configureStoredCommandOutputRedaction,
  configureCodeSearchDeploymentPolicy,
  createDb,
  databasePasswordFileOptions,
  databasePoolOptions,
  observeDatabaseCredentialEvents,
} from "@opengeni/db";
import { createNatsEventBus, type EventBus } from "@opengeni/events";
import { configureSecretRedactionKey, secretRedactionKeyConfigured } from "@opengeni/vaults";
import { createObservability } from "@opengeni/observability";
import {
  cloudSecretStoreFactories,
  createRemoteExternalVaultFactories,
  installComputeAgentPlane,
  deploymentPolicyPredecessorResolver,
  resolveCatalogSettings,
} from "@opengeni/core";
import { createObjectStorage } from "@opengeni/storage";
import type { ActivityDependencies, SharedActivityServices } from "./activities/types";
import { observabilityEventBusOptions } from "./observability-metrics/runtime-hooks";
import { countUnansweredQueries } from "./database-pool";
import { startOnce } from "./start-once";
import { controlSignedEventBusOptions } from "./control-signing";
import { buildPersonalGitHubGitCredentials } from "./personal-github-git-credentials";
import { createStandaloneConnectionCredentialsPort } from "./standalone-git-credentials";
import { loadOnePasswordVaultProvider } from "./onepassword-vault-provider";
import { createNativeExternalVaultFactories } from "./external-vault-providers";

/**
 * Build the dependency graph common to both worker roles exactly once.
 *
 * This module deliberately has no import edge to @opengeni/runtime or
 * @opengeni/documents. Those graphs are added by the role-specific factories,
 * preventing an idle process from retaining an unused model SDK or parser
 * stack for its entire lifetime.
 */
export function createSharedActivityServices(
  dependencies: ActivityDependencies,
): () => Promise<SharedActivityServices> {
  return startOnce(async (): Promise<SharedActivityServices> => {
    const settings = dependencies.settings ?? getSettings();
    const observability =
      dependencies.observability ?? createObservability(settings, { component: "worker" });
    const searchPath = dbSearchPath(settings);
    const dbClient = dependencies.db
      ? null
      : createDb(settings.databaseUrl, {
          serviceName: "worker",
          ...(searchPath ? { searchPath } : {}),
          rlsStrategy: settings.rlsStrategy,
          ...databasePoolOptions(settings),
          max: settings.workerDatabasePoolMax,
          // Runtime login only: the files rotate this URL's password in place.
          ...databasePasswordFileOptions(settings),
          onCredentialEvent: observeDatabaseCredentialEvents("worker-activities", observability),
          ...countUnansweredQueries(settings, observability, "worker-activities"),
        });
    const controlPlaneAuth = resolveNatsComponentAuth(settings, "worker");
    const db = dependencies.db ?? dbClient!.db;
    let ownBus: EventBus | null = null;
    try {
      const resolvedSettings = (await resolveCatalogSettings(db, settings)).settings;
      // Model policies that include newer models read catalog predecessors in
      // subscription placement and funding too.
      configurePolicyPredecessorResolver(deploymentPolicyPredecessorResolver(db, settings));
      // Child lifecycle notice producers are process-global in @opengeni/db;
      // install the boot-validated rollout flag once for this worker.
      configureChildLifecycleNotices({ enabled: settings.childLifecycleNoticesEnabled });
      // Saved secret values in tool output (docs/secrets.md): the key that
      // shares fingerprints between processes, and whether stored command
      // output is redacted too.
      configureSecretRedactionKey(environmentsEncryptionKeyBytes(settings));
      configureStoredCommandOutputRedaction({
        enabled: settings.storedCommandOutputRedactionEnabled,
      });
      if (!secretRedactionKeyConfigured()) {
        observability.warn(
          "no environments encryption key: saved secret values are hidden only in output of the process that resolved them",
          {},
        );
      }
      // Child, scheduled and automation sessions created here freeze their
      // code_search decision from the same deployment policy as the API.
      configureCodeSearchDeploymentPolicy(codeSearchDeploymentPolicy(settings));
      // A named but unusable web search provider withholds the tools; say why.
      const webSearchProvider = resolveWebSearchProvider(settings);
      if (webSearchProvider.status === "invalid") {
        observability.warn("web search provider is misconfigured; web_search stays off", {
          reason: webSearchProvider.reason,
        });
      }
      const bus =
        dependencies.bus ??
        (ownBus = await createNatsEventBus(
          settings.natsUrl,
          controlPlaneAuth
            ? { user: controlPlaneAuth.user, pass: controlPlaneAuth.password }
            : undefined,
          controlSignedEventBusOptions(settings, {
            ...observabilityEventBusOptions(observability),
            ...(settings.natsClusterSize ? { clusterSize: settings.natsClusterSize } : {}),
          }),
        ));
      // Compute sandboxes reach their agent over this process's bus and database.
      installComputeAgentPlane({ db, bus });
      return {
        settings: resolvedSettings,
        catalogSourceSettings: settings,
        db,
        bus,
        objectStorage: dependencies.objectStorage ?? createObjectStorage(settings),
        observability,
        wakeSessionWorkflow: dependencies.wakeSessionWorkflow ?? null,
        signalSessionAttemptQuiesced: dependencies.signalSessionAttemptQuiesced ?? null,
        inspectSessionAttemptActivity: dependencies.inspectSessionAttemptActivity ?? null,
        signalCodexCapacityWorkflow: dependencies.signalCodexCapacityWorkflow ?? null,
        startSandboxReaperWorkflow: dependencies.startSandboxReaperWorkflow ?? null,
        startVideoGenerationWorkflow: dependencies.startVideoGenerationWorkflow ?? null,
        startRecordingWorkflow: dependencies.startRecordingWorkflow ?? null,
        startRigProviderImageRefresh: dependencies.startRigProviderImageRefresh ?? null,
        startDocumentIndexRound: dependencies.startDocumentIndexRound ?? null,
        inspectRigVerificationRun: dependencies.inspectRigVerificationRun ?? null,
        startBackgroundCommandCredentialRenewal:
          dependencies.startBackgroundCommandCredentialRenewal ?? null,
        startSessionTitleWorkflow: environmentsEncryptionKeyBytes(settings)
          ? (dependencies.startSessionTitleWorkflow ?? null)
          : null,
        entitlements: dependencies.entitlements ?? null,
        connectionCredentials:
          dependencies.connectionCredentials ?? createStandaloneConnectionCredentialsPort(settings),
        personalGitHubCredentials:
          dependencies.personalGitHubCredentials ?? buildPersonalGitHubGitCredentials(db, settings),
        onePasswordVaultProvider:
          dependencies.onePasswordVaultProvider === undefined
            ? loadOnePasswordVaultProvider
            : dependencies.onePasswordVaultProvider,
        externalVaultProviders:
          dependencies.externalVaultProviders === undefined
            ? {
                ...createRemoteExternalVaultFactories(settings),
                ...createNativeExternalVaultFactories(settings),
                ...cloudSecretStoreFactories(db, settings),
              }
            : dependencies.externalVaultProviders,
      };
    } catch (error) {
      // The next call starts again, so this start keeps no connections.
      await Promise.allSettled([ownBus?.close(), dbClient?.close()]);
      throw error;
    }
  });
}
