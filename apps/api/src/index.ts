// ---- Postgres orchestrator (docs/postgres-orchestrator.md) ----
import {
  createOrchestratorApiWorkflowClient,
  type TemporalScheduleWriters,
} from "./orchestrator/workflow-client";
import { orchestratorTemporalFallbackStarter } from "@opengeni/orchestrator";
// ---- end Postgres orchestrator ----
import { startAccountDeletionDispatch } from "./account-deletion";
import { checkDefaultOrganizationAtStartup } from "./auth/default-organization";
import {
  dbSearchPath,
  assertConnectionSettings,
  getSettings,
  resolveFirstPartyDelegationVerificationSecrets,
  resolveNatsCalloutConfig,
  resolveControlSigning,
  resolveNatsComponentAuth,
  retryStartupDependency,
  sandboxPlanLimits,
  startupRetryOptions,
  temporalConnectionOptions,
} from "@opengeni/config";
import type {
  ScheduledTask,
  ScheduledTaskOverlapPolicy,
  ScheduledTaskScheduleSpec,
  SessionAuthorizationPort,
} from "@opengeni/contracts";
import {
  assertRuntimeDatabaseReadiness,
  isRetryableRuntimeDatabaseStartupError,
  computeSandboxOfEnrollment,
  createDb,
  createReadinessPool,
  dbSql,
  type ReadinessPool,
  databasePasswordFileOptions,
  dedicatedDatabasePoolFor,
  countUnansweredQueries,
  observeDatabasePool,
  databasePoolOptions,
  observeDatabaseCredentialEvents,
  defaultDatabasePreparedStatements,
  markSessionWorkflowWakeDelivered,
  reportRuntimeDatabaseDegraded,
  runtimeDatabaseReadyCheck,
  sandboxCardTrialUsedUp,
  type Database,
  type EventOccurrenceToStart,
  settleSubscriptionRefreshes,
} from "@opengeni/db";
import {
  createControlRequestSigner,
  createNatsEventBus,
  type ResponderConnection,
} from "@opengeni/events";
import { startBedrockModelDiscovery } from "@opengeni/runtime/bedrock";
import {
  createObservability,
  errorCauseAttributes,
  installCpuSamplingSignal,
  installEventLoopBlockLog,
  logStartupDependencyRetry,
  logStartupDependencyWaiting,
  type StartupDependencyWaitingEvent,
  traceClientCalls,
  traceFetch,
  type Observability,
} from "@opengeni/observability";
import { createObjectStorage } from "@opengeni/storage";
import { isArtifactRuntimeConfigured } from "@opengeni/artifact-tool/runtime/development";
import {
  createGitHubWebhookIntake,
  GITHUB_WEBHOOK_PROCESS_CONCURRENCY,
  githubDeliveryRecordedEverywhere,
  githubWebhooksReachSources,
  installComputeAgentPlane,
  resolveCatalogSettings,
  scheduledTaskSpringForwardFires,
  ScheduledTaskScheduleRejectedError,
  settleSlackEventRecordings,
} from "@opengeni/core";
import {
  Connection,
  Client as TemporalClient,
  ScheduleNotFoundError,
  ScheduleOverlapPolicy,
} from "@temporalio/client";
import type { ScheduleOptions, ScheduleSpec, ScheduleUpdateOptions } from "@temporalio/client";
import {
  createAppComposition,
  type AppDependencies,
  type DocumentIndexClient,
  type SessionWorkflowClient,
} from "./app";
import { createApiNonSessionWorkflowStarts } from "./orchestrator/workflow-starts";
import { startBrowserHoldRenewalPump } from "./browser-hold-renewal";
import { startBillingCreditNotificationDelivery } from "./billing-credit-notifications";
import { observabilityEventBusOptions } from "./observability";
import { startAuthCalloutResponder } from "./sandbox/auth-callout";
import { startHelloIngestion, startMetricsIngestion } from "./sandbox/metrics-ingestion";
import { createAutomaticAgentUpdater } from "./sandbox/agent-update";
import { createComputeDiskGrowth } from "./sandbox/compute-disk-growth";
import { startTeamsBotPump } from "./integrations/teams-bot/pump";
import { startSlackInteractionPump } from "./integrations/slack-interactions/pump";
import { startSlackAgentUpdatePump } from "./integrations/slack-agent-updates";
import { startMemorySlackPublicationPump } from "./memory-slack-delivery";
import {
  scheduleCleanupDeleteInput,
  startTemporalScheduleCleanupPump,
} from "./temporal-schedule-cleanup";
import { startWorkspaceDeletionCleanupPump } from "./workspace-deletion-cleanup";
import { closeNativeExternalVaultProviders } from "./integrations/external-vault-providers";
import { startScheduledTaskLifecyclePump } from "./scheduled-task-lifecycle";
import {
  createTemporalScheduleSynchronizer,
  temporalScheduleSpecFailure,
} from "./temporal-schedule-sync";
import { startNativePushDispatchPump } from "./native-push-dispatch";
import { startWorkspaceWebhookDispatchPump } from "./workspace-webhook-dispatch";
import { startAppSyncPump } from "./app-sync/run";
import { startAppPackageExportSweepPump } from "./app-packages/exports";
import {
  startEventIntakePrunePump,
  startGitHubWebhookReconcilerPump,
  startEventTriggerDispatchPump,
  startEventSubscriptionPump,
} from "./event-trigger-dispatch";
import { githubWebhookRedeliveryPort } from "./github-access";
import { handleVerifiedGitHubAppDelivery } from "./github-installation-sync";
import {
  EDITABLE_ARTIFACT_LIVE_WEBSOCKET_MAX_MESSAGE_BYTES,
  EditableArtifactWebSocketTransport,
} from "./editable-artifact-websocket";
import { editableArtifactSourceSessionAuthorizer } from "./editable-artifact-source-session";
import type { ApiWebSocketConnection } from "./api-websocket";
import { InteractionFrameProxyTransport } from "./interaction-frame-proxy";
import { OfficeWorkbookWebSocketTransport } from "./office-workbooks";
import { officeWorkbookRelayFor } from "./routes/office-workbooks";
import { READINESS_PROBE_TIMEOUT_MS } from "./http/readiness";
import { apiRequestBindingsForTransportPeer } from "./http/request-source";
import {
  API_SERVER_IDLE_TIMEOUT_SECONDS,
  apiRequestBindingsForIdleTimeout,
} from "./http/request-idle-timeout";
import { startApiMetricsListener } from "./http/metrics-listener";
import {
  apiHttpDrainDeadlineMs,
  apiRequestBindingsForServerDrain,
  createHttpServerDrain,
} from "./http/server-drain";
import { createLocalBrowserBoundary } from "./http/local-browser-boundary";
import { dispatchApiWebSocketUpgrade } from "./http/websocket-upgrade-dispatch";
import { lastResortErrorResponse, serveWithLastResortError } from "./http/nosniff";
import {
  startComputeAgentGateway,
  type ComputeGatewayHandle,
} from "./sandbox/compute-gateway-boot";
import {
  createStandaloneEditableArtifactApplication,
  type StandaloneEditableArtifactApplication,
} from "./editable-artifact-production";
import { installApiFatalProcessBoundary } from "./fatal-process-boundary";
import { settleDeferredManagedAuthEmails } from "./auth/managed-auth-deferred-email";
import { installApiShutdownHandlers } from "./shutdown";

const TEMPORAL_MONTHS = [
  "JANUARY",
  "FEBRUARY",
  "MARCH",
  "APRIL",
  "MAY",
  "JUNE",
  "JULY",
  "AUGUST",
  "SEPTEMBER",
  "OCTOBER",
  "NOVEMBER",
  "DECEMBER",
] as const;

export async function createTemporalWorkflowClient(
  settings: ReturnType<typeof getSettings>,
  db: Database,
): Promise<{
  client: SessionWorkflowClient;
  documentIndexer: DocumentIndexClient;
  startScheduledTaskEventRun: (occurrence: EventOccurrenceToStart) => Promise<void>;
  startOrgAgentPublishMove: (input: {
    accountId: string;
    agentId: string;
    operationId: string;
  }) => Promise<void>;
  temporalSchedules?: TemporalScheduleWriters;
  holdWorkspaceStarts: (held: (workspaceId: string) => boolean) => void;
  close: () => Promise<void>;
}> {
  const connection = await Connection.connect(temporalConnectionOptions(settings));
  const temporal = new TemporalClient({
    connection,
    namespace: settings.temporalNamespace,
  });
  // Each start counted while in flight, so a workspace move is acknowledged
  // only after the starts that began before it (OrchestratorStartsInFlight).
  // While a dormant orchestrator holds a listed workspace's starts
  // (holdWorkspaceStarts), they are refused rather than started here.
  // A REJECT_DUPLICATE id (a retried manual trigger) first looks for a run
  // the Postgres engine retains: a workspace moved back from Postgres is not
  // listed once its move settles.
  let held: ((workspaceId: string) => boolean) | undefined;
  const starts = createApiNonSessionWorkflowStarts({
    settings,
    db,
    workflow: orchestratorTemporalFallbackStarter(temporal.workflow, {
      db,
      dbSchema: settings.dbSchema,
      held: (workspaceId) => held?.(workspaceId) ?? false,
    }),
  });
  const scheduleWriters = {
    withDeadline: <T>(deadline: number, work: () => Promise<T>) =>
      temporal.withDeadline(deadline, work),
    upsert: async (task: ScheduledTask, clockRevision: number) => {
      const options = temporalScheduleOptions(task, settings.temporalTaskQueue, clockRevision);
      try {
        await temporal.schedule
          .getHandle(task.temporalScheduleId)
          .update(() => temporalScheduleUpdateOptions(options));
      } catch (error) {
        if (!shouldCreateScheduleAfterUpdateError(error))
          throw temporalScheduleSpecFailure(error, task.schedule);
        try {
          await temporal.schedule.create(options);
        } catch (createError) {
          throw temporalScheduleSpecFailure(createError, task.schedule);
        }
      }
    },
    remove: async (temporalScheduleId: string) => {
      try {
        await temporal.schedule.getHandle(temporalScheduleId).delete();
      } catch (error) {
        if (!(error instanceof ScheduleNotFoundError)) throw error;
      }
    },
  };
  const scheduledTasks = createTemporalScheduleSynchronizer({ db, ...scheduleWriters });
  const client: SessionWorkflowClient = {
    signalUserMessage: async ({ eventId, workflowId }) => {
      await temporal.workflow.getHandle(workflowId).signal("userMessage", eventId);
    },
    wakeSessionWorkflow: async ({
      accountId,
      workspaceId,
      sessionId,
      workflowId,
      wakeRevision,
      interruptionRequested,
      onSignalAccepted,
    }) => {
      await temporal.workflow.signalWithStart("sessionWorkflow", {
        taskQueue: settings.temporalTaskQueue,
        workflowId,
        workflowIdReusePolicy: "ALLOW_DUPLICATE",
        args: [{ accountId, workspaceId, sessionId }],
        signal: interruptionRequested ? "sessionControl" : "queueChanged",
      });
      onSignalAccepted?.();
      return await markSessionWorkflowWakeDelivered(db, {
        accountId,
        workspaceId,
        sessionId,
        temporalWorkflowId: workflowId,
        wakeRevision,
      });
    },
    signalCodexCapacity: async ({
      accountId,
      workspaceId,
      sessionId,
      workflowId,
      wakeRevision,
      workflowWakeRevision,
    }) => {
      await temporal.workflow.signalWithStart("sessionWorkflow", {
        taskQueue: settings.temporalTaskQueue,
        workflowId,
        workflowIdReusePolicy: "ALLOW_DUPLICATE",
        args: [{ accountId, workspaceId, sessionId }],
        signal: "codexCapacityChanged",
        signalArgs: [wakeRevision],
      });
      await markSessionWorkflowWakeDelivered(db, {
        accountId,
        workspaceId,
        sessionId,
        temporalWorkflowId: workflowId,
        wakeRevision: workflowWakeRevision,
      });
    },
    signalApprovalDecision: async ({
      accountId,
      workspaceId,
      sessionId,
      eventId,
      workflowId,
      workflowWakeRevision,
    }) => {
      await temporal.workflow.signalWithStart("sessionWorkflow", {
        taskQueue: settings.temporalTaskQueue,
        workflowId,
        workflowIdReusePolicy: "ALLOW_DUPLICATE",
        args: [{ accountId, workspaceId, sessionId }],
        signal: "approvalDecision",
        signalArgs: [eventId],
      });
      await markSessionWorkflowWakeDelivered(db, {
        accountId,
        workspaceId,
        sessionId,
        temporalWorkflowId: workflowId,
        wakeRevision: workflowWakeRevision,
      });
    },
    syncScheduledTask: async ({ task, onFailure }) => scheduledTasks.sync(task, onFailure),
    deleteScheduledTaskSchedule: async ({ temporalScheduleId }) =>
      scheduledTasks.remove(temporalScheduleId),
    // Non-session starts, shared with the Postgres orchestrator's job starter.
    ...starts.client,
    check: async () => {
      await connection.workflowService.getSystemInfo({});
    },
  };
  return {
    client,
    documentIndexer: starts.documentIndexer,
    startScheduledTaskEventRun: starts.startScheduledTaskEventRun,
    startOrgAgentPublishMove: starts.startOrgAgentPublishMove,
    holdWorkspaceStarts: (hold) => {
      held = hold;
    },
    // The Postgres orchestrator's schedule handover writes through these.
    temporalSchedules: {
      synchronizer: scheduledTasks,
      schedule: temporal.schedule,
      ...scheduleWriters,
    },
    close: async () => {
      await connection.close();
    },
  };
}

export type StartApiOptions = {
  settings?: ReturnType<typeof getSettings>;
  observability?: Observability;
  /**
   * Embedding-host session ACL (`AppDependencies.sessionAuthorization`) for a
   * host that runs this entry instead of mounting `createApp(deps)`. Once bound,
   * every session-addressed surface fails closed on an unavailable or invalid
   * host decision, exactly as through `createApp`.
   */
  sessionAuthorization?: SessionAuthorizationPort | null;
};

/**
 * The composition override contributed by `StartApiOptions.sessionAuthorization`.
 * Unset forwards nothing, so a standalone start keeps its dependencies exactly;
 * `null` and a port are forwarded as given.
 */
export function startApiSessionAuthorizationOverride(
  options: Pick<StartApiOptions, "sessionAuthorization">,
): Pick<AppDependencies, "sessionAuthorization"> {
  return options.sessionAuthorization === undefined
    ? {}
    : { sessionAuthorization: options.sessionAuthorization };
}

export async function startApi(options: StartApiOptions = {}) {
  const settings = options.settings ?? getSettings();
  const observability =
    options.observability ?? createObservability(settings, { component: "api" });
  assertConnectionSettings(settings);
  // Amazon Bedrock: list the Claude models the account offers before serving.
  await startBedrockModelDiscovery(settings, {
    onError: (error) =>
      observability.warn("Amazon Bedrock model discovery failed", {
        error: error instanceof Error ? error.message : String(error),
      }),
  });
  // Step I: standalone → dbSchema unset → searchPath undefined → today's plain
  // handle (public). Embedded → scoped to the dedicated schema + the host's RLS
  // strategy.
  const searchPath = dbSearchPath(settings);
  const observePool = observeDatabasePool(observability, "api");
  let readinessPool: ReadinessPool | undefined;
  const dbClient = createDb(settings.databaseUrl, {
    serviceName: "api",
    max: settings.apiDatabasePoolMax,
    ...(settings.databaseNotificationUrl
      ? { notificationDatabaseUrl: settings.databaseNotificationUrl }
      : settings.databasePreparedStatements !== false &&
          defaultDatabasePreparedStatements(settings.databaseUrl)
        ? { notificationDatabaseUrl: settings.databaseUrl }
        : {}),
    ...(searchPath ? { searchPath } : {}),
    rlsStrategy: settings.rlsStrategy,
    ...databasePoolOptions(settings),
    // Runtime login only: the files rotate this URL's password in place.
    ...databasePasswordFileOptions(settings),
    onCredentialEvent: observeDatabaseCredentialEvents("api", observability),
    // Pool wait shows before requests time out (opengeni_database_pool_*{pool="api"}).
    poolObserver: (observation) => {
      observePool(observation);
      if (observation.kind === "transaction_admission" && observation.outcome === "completed") {
        readinessPool?.sharedAnswered();
      }
    },
    ...countUnansweredQueries(settings, observability, "api"),
  });
  let bus: Awaited<ReturnType<typeof createNatsEventBus>> | undefined;
  let workflowClient: Awaited<ReturnType<typeof createTemporalWorkflowClient>> | undefined;
  const retryOptions = {
    ...startupRetryOptions(settings),
    onWaiting: (event: StartupDependencyWaitingEvent) =>
      logStartupDependencyWaiting(observability, event),
  };
  const onRetry = (event: Parameters<typeof logStartupDependencyRetry>[1]) =>
    logStartupDependencyRetry(observability, event);
  const databasePosture = {
    rlsStrategy: settings.rlsStrategy,
    expectedRole: settings.runtimeDatabaseRole,
    targetSchema: settings.dbSchema.trim() || "public",
  } as const;
  // One reporter for startup and readiness, so a degraded posture logs once.
  const reportDegradedPosture = reportRuntimeDatabaseDegraded(observability, "api");
  // The API's own NATS login (M-AUTH): when the server runs with auth_callout,
  // the API signs in as a static user limited to its own subjects
  // (packages/events/src/nats-permissions.ts). Null in local dev (anonymous
  // connect — the bus default).
  const controlPlaneAuth = resolveNatsComponentAuth(settings, "api");
  // Connected Machine control requests sent from this process are signed when
  // the deployment has a control signing key.
  const controlSigning = resolveControlSigning(settings);
  const controlRequestSigner = controlSigning
    ? createControlRequestSigner(controlSigning.privateKeyPem)
    : undefined;
  try {
    // Browser, Computer, Terminal, and Files can cold-create the home sandbox
    // directly from this API process. Resolve the same private-registry Modal
    // image before the API becomes reachable so the first human interaction
    // does not pay the provider import/build latency. This mirrors the turn
    // worker's startup boundary and is a no-op for provider-native image IDs,
    // public images, and non-Modal backends.
    const { ensureModalRegistryImage, prepareModalSdk } = await import("@opengeni/runtime/sandbox");
    prepareModalSdk(settings);
    await retryStartupDependency(
      "Modal private-registry image",
      () => ensureModalRegistryImage(settings),
      { ...retryOptions, onRetry },
    );
    await retryStartupDependency(
      "PostgreSQL runtime posture",
      () => assertRuntimeDatabaseReadiness(dbClient.db, databasePosture, reportDegradedPosture),
      { ...retryOptions, onRetry, shouldRetry: isRetryableRuntimeDatabaseStartupError },
    );
    const resolvedCatalog = await retryStartupDependency(
      "model catalog",
      () => resolveCatalogSettings(dbClient.db, settings),
      { ...retryOptions, onRetry },
    );
    observability.info("Opengeni model catalog resolved", {
      catalogSource: resolvedCatalog.source,
      catalogVersion: resolvedCatalog.version,
    });
    bus = await retryStartupDependency(
      "NATS",
      () =>
        createNatsEventBus(
          settings.natsUrl,
          controlPlaneAuth
            ? { user: controlPlaneAuth.user, pass: controlPlaneAuth.password }
            : undefined,
          {
            ...observabilityEventBusOptions(observability),
            ...(settings.natsClusterSize ? { clusterSize: settings.natsClusterSize } : {}),
            ...(controlRequestSigner ? { controlRequestSigner } : {}),
          },
        ),
      {
        ...retryOptions,
        onRetry,
      },
    );
    workflowClient = await retryStartupDependency(
      settings.orchestrator === "postgres" ? "Postgres orchestrator" : "Temporal",
      // ---- Postgres orchestrator: with default settings createTemporalWorkflowClient,
      // plus a re-read of the cutover marker every 30 s ----
      () =>
        createOrchestratorApiWorkflowClient({
          settings,
          db: dbClient.db,
          temporal: () => createTemporalWorkflowClient(settings, dbClient.db),
          logger: observability,
        }),
      {
        ...retryOptions,
        onRetry,
      },
    );
  } catch (error) {
    await Promise.allSettled([bus?.close(), workflowClient?.close(), dbClient.close()]);
    throw error;
  }
  if (!bus || !workflowClient) {
    await dbClient.close();
    throw new Error("Opengeni API startup dependencies were not initialized");
  }
  // Compute sandboxes reach their agent over this process's bus and database.
  installComputeAgentPlane({ db: dbClient.db, bus });
  // Calls made while serving a request become child spans of its request span.
  const createdObjectStorage = createObjectStorage(settings);
  const objectStorage = createdObjectStorage
    ? traceClientCalls(createdObjectStorage, "object_storage")
    : null;
  let editableArtifactComposition: StandaloneEditableArtifactApplication | undefined;
  if (objectStorage && isArtifactRuntimeConfigured()) {
    try {
      editableArtifactComposition = await createStandaloneEditableArtifactApplication({
        db: dbClient.db,
        bus,
        objectStorage,
        pdfConversion: settings.artifactPdfConversionDeployed,
      });
    } catch (error) {
      await Promise.allSettled([bus.close(), workflowClient.close(), dbClient.close()]);
      throw error;
    }
  }
  const workflowEngineSpanLabel =
    settings.orchestrator === "postgres" ? "postgres_orchestrator" : "temporal";
  // Readiness probes get one connection of their own, so they answer whether
  // this replica can reach a usable database even while every shared
  // connection is busy, and it is replaced when it stops answering
  // (AppDependencies.readinessPool). Opened on first probe.
  readinessPool = createReadinessPool(
    () =>
      dedicatedDatabasePoolFor(dbClient.db, 1, {
        onCredentialEvent: observeDatabaseCredentialEvents("api-readiness", observability),
      })!,
    {
      probeTimeoutMs: READINESS_PROBE_TIMEOUT_MS,
      askShared: () => dbClient.db.execute(dbSql`select 1`),
    },
  );
  // GitHub webhooks a replica can't record while GitHub waits are kept and
  // recorded in the background, on connections of their own: the processor's
  // plus one for keeping deliveries. Only where the GitHub App's webhooks
  // reach workspaces' sources.
  const githubWebhookQueue =
    settings.githubWebhookSecret?.trim() && githubWebhooksReachSources(settings)
      ? dedicatedDatabasePoolFor(dbClient.db, GITHUB_WEBHOOK_PROCESS_CONCURRENCY + 1, {
          onCredentialEvent: observeDatabaseCredentialEvents("api-github-webhooks", observability),
          ...countUnansweredQueries(settings, observability, "api-github-webhooks"),
        })
      : null;
  const githubWebhookIntake = githubWebhookQueue
    ? createGitHubWebhookIntake({ queueDb: githubWebhookQueue.db, settings, observability })
    : undefined;
  const { app, routeDeps, renewBrowserHolds, stopBillingAutoTopUps } = createAppComposition(
    {
      ...startApiSessionAuthorizationOverride(options),
      settings,
      db: dbClient.db,
      bus,
      // Client spans name the primary workflow engine ("temporal" by default).
      workflowClient: traceClientCalls(workflowClient.client, workflowEngineSpanLabel),
      documentIndexer: traceClientCalls(workflowClient.documentIndexer, workflowEngineSpanLabel),
      orgAgentPublishMoveStarter: workflowClient.startOrgAgentPublishMove,
      objectStorage,
      ...(editableArtifactComposition
        ? {
            editableArtifacts: editableArtifactComposition.application,
            editableArtifactExports: editableArtifactComposition.durableExports,
            editableArtifactAgent: editableArtifactComposition.agent,
            editableArtifactOfficeImports: editableArtifactComposition.officeImports,
          }
        : {}),
      observability,
      readinessPool,
      readinessChecks: {
        db: readinessPool.check((readinessDb) =>
          runtimeDatabaseReadyCheck(readinessDb, databasePosture, reportDegradedPosture),
        ),
      },
      ...(githubWebhookIntake ? { githubWebhookIntake } : {}),
    },
    { startBillingAutoTopUps: true },
  );
  if (!routeDeps.editableArtifacts) {
    observability.warn("editable artifact engine is not composed", {
      subsystem: "editable_artifacts",
      behavior: "http_and_websocket_fail_closed",
    });
  }
  const rotatingSecrets = [
    ["OPENGENI_DELEGATION_SECRET_PREVIOUS", settings.delegationSecretPrevious],
    ["OPENGENI_BETTER_AUTH_SECRET_PREVIOUS", settings.betterAuthSecretPrevious],
    [
      "OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET_PREVIOUS",
      settings.githubAppManifestStateSecretPrevious,
    ],
  ]
    .filter(([, value]) => value?.trim())
    .map(([name]) => name);
  if (rotatingSecrets.length > 0) {
    // The retired value is still trusted; unset it once the rotation's wait
    // is over (docs/deployment.md, "Rotating signing secrets").
    observability.warn("a retired signing secret is still accepted", {
      settings: rotatingSecrets.join(","),
    });
  }
  const artifactWebSockets = new EditableArtifactWebSocketTransport(
    routeDeps.editableArtifacts,
    editableArtifactSourceSessionAuthorizer(routeDeps),
  );
  const interactionFrameProxies = new InteractionFrameProxyTransport(
    resolveFirstPartyDelegationVerificationSecrets(settings),
  );
  // WebSocket upgrades bypass the Hono app, so the local-mode browser boundary
  // (http/local-browser-boundary.ts) is applied to them in the dispatcher;
  // every other request meets it in the Hono middleware.
  const localBrowserBoundary = createLocalBrowserBoundary(settings, {
    warn: (message, attributes) => observability.warn(message, attributes),
  });
  // The compute agent gateway: hosts of Opengeni compute link here to carry
  // their sandboxes' agents (sandbox/compute-gateway.ts). Off unless configured.
  let computeGateway: ComputeGatewayHandle | undefined;
  try {
    computeGateway = await startComputeAgentGateway({
      db: dbClient.db,
      settings,
      natsAuth: controlPlaneAuth
        ? { user: controlPlaneAuth.user, pass: controlPlaneAuth.password }
        : undefined,
      maxWebSocketMessageBytes: EDITABLE_ARTIFACT_LIVE_WEBSOCKET_MAX_MESSAGE_BYTES,
      observability,
    });
  } catch {
    // Other planes keep working; compute sandboxes stay unreachable until it is up.
    observability.error("Opengeni compute agent gateway failed to start", {
      errorClass: "ComputeAgentGatewayError",
      errorCode: "compute_gateway_start_failed",
      origin: "api",
    });
  }
  const webSocketUpgrades = [
    interactionFrameProxies,
    artifactWebSockets,
    new OfficeWorkbookWebSocketTransport(officeWorkbookRelayFor(routeDeps)),
    ...(computeGateway ? [computeGateway.gateway] : []),
  ];
  // One drain for both listeners: from SIGTERM their responses close their
  // connections, live streams end and WebSockets go away (http/server-drain.ts).
  const httpDrain = createHttpServerDrain();
  const server = Bun.serve<ApiWebSocketConnection>({
    hostname: settings.apiHost,
    port: settings.apiPort,
    idleTimeout: API_SERVER_IDLE_TIMEOUT_SECONDS,
    fetch: httpDrain.fetch((request, bunServer: Bun.Server<ApiWebSocketConnection>) => {
      let upgrade: ReturnType<typeof dispatchApiWebSocketUpgrade>;
      try {
        upgrade = dispatchApiWebSocketUpgrade(
          request,
          bunServer,
          webSocketUpgrades,
          localBrowserBoundary,
        );
      } catch (error) {
        observability.error("Opengeni API WebSocket upgrade failed", {
          errorClass: "UnhandledUpgradeFailure",
          errorCode: "unhandled_upgrade_failure",
          origin: "api",
          ...errorCauseAttributes(error),
        });
        return lastResortErrorResponse();
      }
      if (upgrade.handled) return upgrade.response;
      // Hono re-throws values that are not Error instances past its onError;
      // answer those with a generic 500 that still carries nosniff.
      return serveWithLastResortError(
        () =>
          app.fetch(request, {
            ...apiRequestBindingsForTransportPeer(bunServer.requestIP(request)?.address),
            ...apiRequestBindingsForIdleTimeout((seconds) => bunServer.timeout(request, seconds)),
            ...apiRequestBindingsForServerDrain(httpDrain.signal),
          }),
        (error) =>
          observability.error("Opengeni API request failed outside the error handler", {
            errorClass: "UnhandledRequestFailure",
            errorCode: "unhandled_request_failure",
            origin: "api",
            ...errorCauseAttributes(error),
          }),
      );
    }),
    websocket: httpDrain.websocket<ApiWebSocketConnection>({
      maxPayloadLength: EDITABLE_ARTIFACT_LIVE_WEBSOCKET_MAX_MESSAGE_BYTES,
      backpressureLimit: 16 * 1024 * 1024,
      closeOnBackpressureLimit: true,
      open: (socket) => socket.data.attach(socket),
      message: (socket, message) => socket.data.receive(message),
      close: (socket) => socket.data.transportClosed(),
      ping: (socket) => socket.data.heard?.(),
      pong: (socket) => socket.data.heard?.(),
      drain: (socket) => socket.data.drain?.(),
    }),
  });
  const metricsServer = startApiMetricsListener(settings, observability, httpDrain, dbClient.db);
  const billingAppUrl = settings.webBaseUrl ?? settings.publicBaseUrl;
  const stopBillingCreditNotificationDelivery =
    routeDeps.managedAuth && billingAppUrl
      ? startBillingCreditNotificationDelivery(
          dbClient.db,
          routeDeps.managedEmailTransport,
          billingAppUrl,
          { environment: settings.environment },
        )
      : undefined;
  const stopSlackInteractionPump = settings.slackSigningSecret
    ? startSlackInteractionPump(routeDeps)
    : undefined;
  const stopSlackAgentUpdatePump = settings.slackSigningSecret
    ? startSlackAgentUpdatePump(routeDeps)
    : undefined;
  const stopTeamsBotPump = startTeamsBotPump(routeDeps);
  const stopMemorySlackPublicationPump = startMemorySlackPublicationPump(routeDeps);
  const stopWorkspaceWebhookDispatchPump = startWorkspaceWebhookDispatchPump({
    db: dbClient.db,
    settings,
    observability,
  });
  const stopNativePushDispatchPump = startNativePushDispatchPump({
    db: dbClient.db,
    settings,
    observability,
  });
  const stopTemporalScheduleCleanupPump = startTemporalScheduleCleanupPump({
    db: dbClient.db,
    deleteSchedule: async (temporalScheduleId, claim) => {
      await workflowClient.client.deleteScheduledTaskSchedule(
        scheduleCleanupDeleteInput(temporalScheduleId, claim),
      );
    },
    observability,
  });
  const stopWorkspaceDeletionCleanupPump = startWorkspaceDeletionCleanupPump({
    db: dbClient.db,
    settings,
    objectStorage: routeDeps.objectStorage ?? null,
    observability,
  });
  const stopAccountDeletionDispatch = startAccountDeletionDispatch(routeDeps);
  const stopScheduledTaskLifecyclePump = startScheduledTaskLifecyclePump({
    db: dbClient.db,
    sync: (task) => workflowClient.client.syncScheduledTask({ task }),
    bus,
    cardTrialUsedUp: (input) =>
      sandboxCardTrialUsedUp(dbClient.db, {
        ...input,
        limits: sandboxPlanLimits(settings),
        subscriptionPlansEnabled: settings.subscriptionPlansEnabled,
      }),
    observability,
  });
  const stopEventTriggerDispatchPump = startEventTriggerDispatchPump({
    db: dbClient.db,
    settings,
    bus,
    startRun: (occurrence) => workflowClient.startScheduledTaskEventRun(occurrence),
    observability,
  });
  // App data syncs: runs the worker queued, executed here where connected
  // tools and Site Data are (docs/app-sync.md).
  const stopAppSyncPump = startAppSyncPump(routeDeps);
  // Package files app_export stored for download, deleted once they expire.
  const stopAppPackageExportSweepPump = startAppPackageExportSweepPump({
    db: dbClient.db,
    objectStorage: routeDeps.objectStorage,
    observability,
  });
  const stopEventIntakePrunePump = startEventIntakePrunePump({ db: dbClient.db, observability });
  const stopGitHubWebhookIntake =
    githubWebhookIntake?.start({
      onVerified: async (delivery) => await handleVerifiedGitHubAppDelivery(routeDeps, delivery),
    }) ?? (async () => undefined);
  const githubRedelivery = githubWebhookRedeliveryPort(routeDeps);
  const stopGitHubWebhookReconcilerPump = githubRedelivery
    ? startGitHubWebhookReconcilerPump({
        db: dbClient.db,
        settings,
        github: githubRedelivery,
        observability,
        deliveryRecorded: async (delivery) =>
          await githubDeliveryRecordedEverywhere({ db: dbClient.db, settings, ...delivery }),
      })
    : async () => undefined;
  const stopBrowserHoldRenewalPump = startBrowserHoldRenewalPump(renewBrowserHolds, observability);
  const stopEventSubscriptionPump = startEventSubscriptionPump({
    db: dbClient.db,
    settings,
    bus,
    observability,
  });
  // M10 — start the metrics-ingestion consumer (agent heartbeats → DB last-sample
  // + downsampled series), gated on the selfhosted flag. A no-op when disabled.
  let stopMetricsIngestion: (() => void) | undefined;
  // Reconcile enrollments.has_display to the LIVE capability the agent reports in
  // its connect Hello (has_display was frozen at the enroll-time snapshot). Gated
  // on the same selfhosted flag.
  let stopHelloIngestion: (() => void) | undefined;
  // M-AUTH — start the NATS auth-callout responder (the tenancy boundary): it
  // validates an agent's enrollment bearer presented at NATS connect and mints a
  // workspace-scoped user JWT. Gated on the selfhosted flag + a resolvable callout
  // config; without the callout plane it never starts (selfhosted agents simply
  // cannot connect — graceful). It runs on its OWN connection (the callout auth
  // user), separate from the API's own event bus login.
  let authCalloutResponder: ResponderConnection | undefined;
  // Compute sandboxes run the same agent, so their heartbeats and Hellos are
  // ingested whenever the compute gateway serves them.
  if (settings.sandboxSelfhostedEnabled || computeGateway) {
    stopMetricsIngestion = startMetricsIngestion({
      db: dbClient.db,
      bus,
      observability,
      wakeSessionWorkflow: workflowClient.client.wakeSessionWorkflow,
      agentUpdates: createAutomaticAgentUpdater({
        db: dbClient.db,
        bus,
        settings,
        observability,
      }),
      diskGrowth: computeGateway
        ? createComputeDiskGrowth({
            control: computeGateway.control,
            sandboxOf: (agent, bound) => computeSandboxOfEnrollment(dbClient.db, agent, bound),
            maxMib: settings.computeDiskGrowthMaxMib,
            observability,
          })
        : null,
    });
    stopHelloIngestion = startHelloIngestion({
      db: dbClient.db,
      bus,
      observability,
    });
    observability.info("Opengeni machine-metrics + hello ingestion consumers started", {});
  }
  if (settings.sandboxSelfhostedEnabled) {
    const callout = resolveNatsCalloutConfig(settings);
    if (callout) {
      try {
        authCalloutResponder = await startAuthCalloutResponder(
          { db: dbClient.db, settings, callout, observability },
          settings.natsUrl,
        );
      } catch (error) {
        // A responder start failure must not crash the API (other planes work); log
        // loudly — selfhosted agents will fail to connect until it is up.
        observability.error("Opengeni NATS auth-callout responder failed to start", {
          error,
          errorClass: "NatsAuthCalloutOperationError",
          errorCode: "nats_auth_callout_start_failed",
          origin: "api",
        });
      }
    } else {
      observability.warn(
        "Opengeni selfhosted enabled but the NATS auth-callout plane is not configured; selfhosted agents cannot connect",
        {},
      );
    }
  }
  observability.info("Opengeni API listening", {
    host: settings.apiHost,
    port: settings.apiPort,
    ...(metricsServer ? { metricsPort: settings.apiMetricsPort } : {}),
  });
  // A configured default organization that doesn't exist warns; sign-in
  // carries on as if it were unset. Never blocks startup.
  void checkDefaultOrganizationAtStartup(dbClient.db, settings, observability);
  return {
    server,
    close: async () => {
      // Prevent another charge/recovery pass while other shutdown pumps drain.
      const billingAutoTopUpsStopped = stopBillingAutoTopUps();
      // Drain HTTP rather than resetting sockets: a keep-alive client still
      // sending on a pooled socket must get the response its request produced.
      // Requests keep the database, bus and workflow client until they finish,
      // so those close only after the drain.
      const httpDrainDeadline = apiHttpDrainDeadlineMs(settings.apiShutdownGraceMs);
      const httpDrainStartedAt = Date.now();
      const httpDrained = Promise.allSettled([
        httpDrain.stop(server, httpDrainDeadline),
        ...(metricsServer ? [httpDrain.stop(metricsServer, httpDrainDeadline)] : []),
      ]);
      // Start private CLI session cleanup even if another service's drain stalls.
      const vaultProvidersClosed = closeNativeExternalVaultProviders().catch(() => undefined);
      await stopBillingCreditNotificationDelivery?.();
      stopSlackInteractionPump?.();
      await stopSlackAgentUpdatePump?.();
      stopTeamsBotPump();
      await stopMemorySlackPublicationPump();
      stopMetricsIngestion?.();
      stopHelloIngestion?.();
      await stopTemporalScheduleCleanupPump();
      await stopWorkspaceDeletionCleanupPump();
      await stopAccountDeletionDispatch();
      await stopScheduledTaskLifecyclePump();
      await stopEventTriggerDispatchPump();
      await stopAppSyncPump();
      await stopAppPackageExportSweepPump();
      await stopEventIntakePrunePump();
      await stopGitHubWebhookReconcilerPump();
      await stopGitHubWebhookIntake();
      await stopBrowserHoldRenewalPump();
      await stopEventSubscriptionPump();
      await stopWorkspaceWebhookDispatchPump();
      await stopNativePushDispatchPump();
      await billingAutoTopUpsStopped;
      await httpDrained;
      // Slack callbacks answered during the drain may still be recording into
      // the workspaces their bot is shared with, and GitHub deliveries answered
      // over budget may still be recording; both need the pools below.
      await Promise.all([
        settleSlackEventRecordings(httpDrainDeadline),
        githubWebhookIntake?.settle(httpDrainDeadline),
        // Signed-out reset, verification email and email sign-up requests
        // answered during the drain finish after their answer (lookup,
        // account creation, send); they need the database pools below. They
        // get what is left of the drain budget, so the process still exits
        // within its shutdown grace.
        settleDeferredManagedAuthEmails(httpDrainDeadline - (Date.now() - httpDrainStartedAt)),
        // A subscription token refresh outlives the request that started it,
        // and only this process holds the new token until it is stored.
        settleSubscriptionRefreshes(httpDrainDeadline - (Date.now() - httpDrainStartedAt)),
      ]);
      // Write queued presence before the database pool closes.
      await routeDeps.userPresence?.close().catch(() => undefined);
      await Promise.all(
        [routeDeps.decisions, routeDeps.spokenStopDecisions].map((service) =>
          service?.flushUsage().catch(() => {
            observability.error("Decision usage receipts remain pending at shutdown");
          }),
        ),
      );
      await Promise.allSettled([
        vaultProvidersClosed,
        Promise.resolve(editableArtifactComposition?.close()),
        authCalloutResponder?.close(),
        computeGateway?.close(),
        bus.close(),
        workflowClient.close(),
        githubWebhookQueue?.close(),
        dbClient.close(),
        readinessPool.close(),
      ]);
    },
  };
}

if (import.meta.main) {
  const fatalBoundary = installApiFatalProcessBoundary();
  try {
    // Standalone process only: an embedding host owns its own global fetch.
    // Outbound HTTP made while serving a request becomes a child span of it.
    globalThis.fetch = traceFetch(globalThis.fetch);
    const settings = getSettings();
    const observability = createObservability(settings, { component: "api" });
    fatalBoundary.attachObservability(observability);
    // `kill -USR2 <pid>` samples the API for 30 s and logs where the event loop was busy.
    installCpuSamplingSignal({
      log: (message, attributes) => observability.info(message, attributes),
    });
    // A long block of the event loop is logged with the step that was running.
    installEventLoopBlockLog({
      log: (message, attributes) => observability.warn(message, attributes),
    });
    const api = await startApi({ settings, observability });
    installApiShutdownHandlers({
      close: api.close,
      // The time the pod gives the process after SIGTERM.
      timeoutMs: settings.apiShutdownGraceMs,
      onFailure: () =>
        observability.warn("Opengeni API shutdown did not finish cleanly", {
          errorCode: "api_shutdown_failed",
        }),
    });
    fatalBoundary.markRunning();
  } catch (error) {
    await fatalBoundary.reportStartupFailure(error);
  }
}

export function temporalOverlapPolicy(policy: ScheduledTaskOverlapPolicy): ScheduleOverlapPolicy {
  if (policy === "skip") {
    return ScheduleOverlapPolicy.SKIP;
  }
  if (policy === "buffer_one") {
    return ScheduleOverlapPolicy.BUFFER_ONE;
  }
  // Steer is decided in the chat at the running turn's next model step, so
  // every fire must reach the chat.
  return ScheduleOverlapPolicy.ALLOW_ALL;
}

export function shouldCreateScheduleAfterUpdateError(error: unknown): boolean {
  return error instanceof ScheduleNotFoundError;
}

/**
 * How far ahead a calendar schedule's spring-forward fires are written. A fire
 * of a schedule whose spec is a year old asks for it to be written again
 * (`SCHEDULED_TASK_TEMPORAL_SPEC_REFRESH_MS`), so it never runs out.
 */
export const SCHEDULED_TASK_SPEC_HORIZON_MS = 3 * 365 * 24 * 60 * 60 * 1000;

export function temporalScheduleSpec(
  schedule: ScheduledTaskScheduleSpec,
  now: Date = new Date(),
): ScheduleSpec {
  if (schedule.type === "manual") {
    throw new Error("manual scheduled tasks do not have a Temporal Schedule spec");
  }
  if (schedule.type === "interval") {
    return {
      intervals: [temporalIntervalSpec(schedule)],
      ...(schedule.startAt ? { startAt: new Date(schedule.startAt) } : {}),
      ...(schedule.endAt ? { endAt: new Date(schedule.endAt) } : {}),
    };
  }
  if (schedule.type === "calendar") {
    // Temporal matches the local time literally, so a time the clocks skip
    // never fires. Those days run at the first minute after the skip instead
    // (docs/scheduled-task-access.md, "Missed and repeated fires").
    const springForward = scheduledTaskSpringForwardFires(
      schedule,
      now,
      new Date(now.getTime() + SCHEDULED_TASK_SPEC_HORIZON_MS),
    ).map((fire) => ({ ...fire, second: 0 }));
    return {
      calendars: [
        {
          hour: schedule.hour,
          minute: schedule.minute,
          second: 0,
          ...(schedule.daysOfWeek ? { dayOfWeek: schedule.daysOfWeek } : {}),
        },
        ...springForward,
      ],
      timezone: schedule.timeZone,
    };
  }
  const runAt = new Date(schedule.runAt);
  return {
    calendars: [
      {
        year: runAt.getUTCFullYear(),
        month: temporalMonth(runAt.getUTCMonth()),
        dayOfMonth: runAt.getUTCDate(),
        hour: runAt.getUTCHours(),
        minute: runAt.getUTCMinutes(),
        second: runAt.getUTCSeconds(),
      },
    ],
    timezone: "UTC",
  };
}

function temporalIntervalSpec(
  schedule: Extract<ScheduledTaskScheduleSpec, { type: "interval" }>,
): NonNullable<ScheduleSpec["intervals"]>[number] {
  const every = `${schedule.everySeconds}s` as `${number}s`;
  if (!schedule.startAt) {
    return { every };
  }

  // Temporal interval schedules match Epoch + (n * every) + offset. Its
  // top-level startAt only filters matching times before that boundary, so it
  // does not itself anchor the cadence. Derive the phase from startAt to make
  // the stored Opengeni timestamp the first interval boundary rather than the
  // next epoch-aligned match.
  const everyMilliseconds = BigInt(schedule.everySeconds) * 1_000n;
  const startMilliseconds = BigInt(new Date(schedule.startAt).getTime());
  const offsetMilliseconds =
    ((startMilliseconds % everyMilliseconds) + everyMilliseconds) % everyMilliseconds;
  return {
    every,
    ...(offsetMilliseconds === 0n ? {} : { offset: `${offsetMilliseconds}ms` as `${number}ms` }),
  };
}

function temporalMonth(monthIndex: number) {
  return TEMPORAL_MONTHS[monthIndex]!;
}

/**
 * The Temporal schedule a task is written as. A schedule that can't be
 * built as saved (for example a time zone this runtime doesn't know) throws
 * ScheduledTaskScheduleRejectedError: writing it again fails the same way.
 */
export function temporalScheduleOptions(
  task: ScheduledTask,
  taskQueue: string,
  clockRevision: number,
): ScheduleOptions {
  let spec: ScheduleSpec;
  try {
    spec = temporalScheduleSpec(task.schedule);
  } catch (error) {
    throw new ScheduledTaskScheduleRejectedError(error, { scheduleUnbuildable: true });
  }
  return {
    scheduleId: task.temporalScheduleId,
    spec,
    action: {
      type: "startWorkflow",
      workflowType: "scheduledTaskFireWorkflow",
      taskQueue,
      args: [
        {
          accountId: task.accountId,
          workspaceId: task.workspaceId,
          taskId: task.id,
          triggerType: "scheduled",
          clockRevision,
        },
      ],
    },
    policies: {
      overlap: temporalOverlapPolicy(task.overlapPolicy),
      catchupWindow: "24h",
      pauseOnFailure: false,
    },
    state: {
      paused: scheduledTaskEffectivelyPaused(task),
      ...(task.schedule.type === "once" ? { remainingActions: 1 } : {}),
    },
    memo: {
      accountId: task.accountId,
      workspaceId: task.workspaceId,
      scheduledTaskId: task.id,
      name: task.name,
    },
  };
}

function scheduledTaskEffectivelyPaused(task: ScheduledTask): boolean {
  return task.status === "paused";
}

function temporalScheduleUpdateOptions(options: ScheduleOptions): ScheduleUpdateOptions {
  return {
    spec: options.spec,
    action: options.action,
    ...(options.policies ? { policies: options.policies } : {}),
    state: options.state ?? {},
    ...(options.searchAttributes ? { searchAttributes: options.searchAttributes } : {}),
    ...(options.typedSearchAttributes
      ? { typedSearchAttributes: options.typedSearchAttributes }
      : {}),
  };
}
