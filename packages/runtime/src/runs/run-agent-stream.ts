import {
  type Agent,
  type CallModelInputFilter,
  type ResolveMissingFunctionTool,
  Runner,
  type run,
} from "@openai/agents";
import type {
  Manifest,
  SandboxClient,
  SandboxRunConfig,
  SandboxSessionLike,
} from "@openai/agents/sandbox";
import {
  type Settings,
  collectSandboxEnvironment,
  sandboxLifecycleHookIds,
  unownedSandboxCreateIssue,
} from "@opengeni/config";
import {
  agentActiveSandboxBackend,
  agentCodemodeClientDownload,
  agentInputWaitYields,
  agentInstructionInspection,
  sandboxFileDownloadsForAgent,
} from "../agent/agent-state";
import { commandCompletionModelCallFilter } from "../command-completion-delivery";
import { contentlessModelResponseGuard } from "../contentless-model-response";
import type { InputWaitYieldStream } from "../input-wait-yield";
import { lazyToolRuntimeForAgent } from "../lazy-tool-transport";
import { LazyToolModelProvider } from "../lazy-tool-transport/model";
import {
  baseModelInputFilterForSettings,
  boundModelToolOutputsFilterForSettings,
  composeCallModelInputFilters,
  contextRobustnessFilterForSettings,
} from "../model-input";
import {
  recordModelPreparationManifestInventory,
  withModelPreparationClientDiagnostics,
  withModelPreparationObserver,
  withModelPreparationSessionDiagnostics,
  withModelTransportStartedObserver,
} from "../model-preparation-diagnostics";
import { MultiProviderModelProvider } from "../model-provider";
import { withModelCallLifecycle } from "../model-call-lifecycle";
import {
  ModelRequestCaptureProvider,
  keptToolLookup,
  withModelRequestCapture,
} from "../model-request-capture";
import type { ModelRouteFallback } from "../model-route-fallback";
import { unavailableToolResult } from "../prompt-epoch";
import { withModelStepHandover } from "../model-step-handover";
import {
  deferCompactionToModelBoundary,
  withPreparedCompactionRequest,
} from "../prepared-compaction-request";
import { withPromptCacheFingerprintObserver } from "../prompt-cache-fingerprint";
import {
  createSandboxClient,
  withCodemodeTokenClient,
  withCodemodeTokenSession,
  withGitSessionClient,
  withGitSessionSession,
  withRunCredentialsClient,
  withRunCredentialsSession,
} from "../sandbox";
import {
  codemodeTokenFileForAgent,
  codemodeTokenSeedForAgent,
  codemodeTokenSessionRegistrationHooks,
  gitCredentialBindingsForAgent,
  gitCredentialSessionRegistrationHooks,
  gitSessionKeyForAgent,
  gitTokenSeedsForAgent,
  rigCredentialHooksForAgent,
  rigSetupDescriptorForAgent,
  sandboxArtifactRuntimeHooksForAgent,
  sandboxBackendForAgent,
  sandboxCodemodeTokenHooksForAgent,
  sandboxRepositoryCloneHooksForAgent,
  sandboxRigSetupHooksForAgent,
  unionCredentialHooks,
} from "../sandbox-setup/agent-hooks";
import {
  azureCliLoginAppliesToRun,
  azureCliLoginConfiguredForRun,
  sandboxLifecycleHooksForIds,
  withSandboxLifecycleHooks,
} from "../sandbox-setup/before-agent-start";
import { withSandboxFileDownloads } from "../sandbox-setup/file-downloads";
import type { SandboxLifecycleHookContext } from "../sandbox-setup/lifecycle-hooks";
import { withManifestRefreshOnResume } from "../sandbox-setup/manifest-refresh";
import { runOwnedSandboxSetup } from "../sandbox-setup/owned-setup";
import { withSandboxSessionReady } from "../sandbox-setup/session-ready";
import { withAzureCliConfigClient, withAzureCliConfigSession } from "../sandbox/azure-cli-config";
import {
  loadManagedCodemodeClient,
  managedCodemodeClientDirectory,
} from "../sandbox/codemode-client";
import {
  UNKNOWN_TOOL_NAME,
  recordToolResult,
  toolFailureLoopGuardFor,
} from "../tool-failure-loop-guard";
import { missingToolResolverForAgent } from "../tools/tool-name-resolution";
import {
  bindModelVisibleContextCapture,
  installNonLazyModelRequestCapture,
  measuredModelInputFilter,
  modelModalityProjectionFilterForAgent,
  repositorySkillsInputFilterForRun,
} from "./model-input-filters";
import type { PreparedAgentInput } from "./run-input";
import { type RunAgentStreamOptions, beforeToolExecutionRunOption } from "./run-options";
import {
  type AgentToolCallTimingEvent,
  notifyToolCallTiming,
  observeAgentToolCallTiming,
} from "./tool-call-timing";
import { deliverHeldSandboxSetupNotices, sandboxSetupNoticeSink } from "./turn-notices";

export async function runAgentStream(
  agent: Agent<any, any>,
  input: PreparedAgentInput | string,
  settings: Settings,
  overrides: RunAgentStreamOptions = {},
) {
  const gate = agentInputWaitYields.get(agent);
  const scope = gate?.beginStream(overrides.signal);
  // Discovery cards a search or listing skipped, or failed to show, become
  // session events of this run.
  const onRuntimeEvent = overrides.onRuntimeEvent;
  const discoveryCards = lazyToolRuntimeForAgent(agent);
  const discoveryCardSink = onRuntimeEvent
    ? (event: unknown) => onRuntimeEvent({ type: "tool.discovery_card", payload: event })
    : undefined;
  discoveryCards?.setDiscoveryCardSink(discoveryCardSink);
  // A later event never reaches a finished run's publisher.
  const releaseDiscoveryCards = () => discoveryCards?.releaseDiscoveryCardSink(discoveryCardSink);
  const contentless = contentlessModelResponseGuard(overrides.onContentlessModelResponse);
  try {
    if (scope) agent.toolUseBehavior = scope.toolUseBehavior;
    const stream = await withModelCallLifecycle(
      {
        // The host's admission (a waiting Steer, cancellation) decides first;
        // only then does a contentless previous response end the run.
        beforeModelRequest: async (point) => {
          await overrides.beforeModelRequest?.(point);
          if (point === "model_entry") contentless.check();
        },
        onModelResponse: (event) => {
          contentless.observe(event);
          return overrides.onModelResponse?.(event) ?? Promise.resolve();
        },
        ...(overrides.onUnsuccessfulModelResponse
          ? { onUnsuccessfulModelResponse: overrides.onUnsuccessfulModelResponse }
          : {}),
        // Only with the input-wait gate, whose failure guard answers a
        // cut-off call and limits how often a turn is cut off.
        ...(gate ? { onCutOffToolCall: overrides.onCutOffToolCall ?? (() => {}) } : {}),
        ...(overrides.modelPreemption ? { modelPreemption: overrides.modelPreemption } : {}),
        ...(overrides.onModelRoute ? { onModelRoute: overrides.onModelRoute } : {}),
        stableSystemPrefix: agentInstructionInspection.get(agent)?.stablePrefix,
        ...(overrides.promptEpoch ? { promptEpoch: overrides.promptEpoch } : {}),
      },
      () =>
        withPreparedCompactionRequest(
          agent,
          () => runAgentStreamInternal(agent, input, settings, overrides, scope),
          overrides.onCompactionHandover,
        ),
    );
    // Observe the SDK's own settlement promise before exposing the stream. Do
    // not wrap/replace SDK history, errors, cancellation, or stream iteration.
    // In particular a fatal sibling tool error must not leave admission open
    // throughout the worker's asynchronous failure-persistence path.
    if (scope) {
      const finish = () => scope.endStream(stream.cancelled);
      void stream.completed.then(finish, finish);
    }
    void stream.completed.then(releaseDiscoveryCards, releaseDiscoveryCards);
    return stream;
  } catch (error) {
    scope?.endStream();
    releaseDiscoveryCards();
    throw error;
  }
}

async function runAgentStreamInternal(
  agent: Agent<any, any>,
  input: PreparedAgentInput | string,
  settings: Settings,
  overrides: RunAgentStreamOptions = {},
  inputWaitYield?: InputWaitYieldStream,
) {
  const prepared: PreparedAgentInput =
    typeof input === "string" ? { input, persistedHistoryCount: 0 } : input;
  const environment = overrides.sandboxEnvironment ?? collectSandboxEnvironment(settings);
  const codemodeTokenFile = codemodeTokenFileForAgent(
    agent,
    environment,
    sandboxBackendForAgent(agent, settings),
  );
  const codemodeUrl = environment.OPENGENI_CODEMODE_URL;
  const codemodeClientDirectory =
    codemodeTokenFile && agentActiveSandboxBackend.get(agent) !== "selfhosted"
      ? managedCodemodeClientDirectory(await loadManagedCodemodeClient())
      : undefined;
  const modelRequestCapture = bindModelVisibleContextCapture(
    agent,
    overrides.onModelVisibleContext,
  );
  installNonLazyModelRequestCapture(agent);
  // The agent's commands use the sign-in the azure-cli-login hook keeps
  // outside the workspace.
  const azureCliSignIn = azureCliLoginAppliesToRun(agent, settings, environment);
  // Managed boxes the run creates or resumes are wrapped whenever the hook is
  // configured, even when the turn started on a Connected Machine: a turn can
  // move to a managed box, where the hook runs, and its commands must then
  // find the sign-in instead of signing in again inside the workspace.
  const azureCliSignInOnManagedBoxes = azureCliLoginConfiguredForRun(agent, settings, environment);
  if (overrides.onRunCredentialSessionReady && !overrides.runCredentialSessionId) {
    throw new Error("runCredentialSessionId is required when run credential setup is enabled");
  }

  // OWNED PATH (P1.2 ownership inversion): the per-turn resume path injected a
  // live, externally-owned box. We thread the live `session` straight into
  // runOptions.sandbox so the SDK registers it NON-OWNED and never reaps it on
  // a normal finish (the keystone). We re-apply ONLY the agent-dependent
  // decorators (file-downloads + lifecycle/repo-clone hooks) around the resumed
  // client — the manifest-refresh-on-resume wrap is a no-op when a live
  // `session` is supplied (resume is not re-invoked). This branch is reached
  // ONLY when sandboxOwnershipEnabled gated the activity into resolving a box;
  // with the flag off the activity never sets `ownedSandbox` and this whole
  // block is skipped (byte-for-byte the legacy path).
  if (overrides.ownedSandbox) {
    const { client: ownedClient, session, sessionState } = overrides.ownedSandbox;
    // Platform setup (hooks + file materialization) execs against the UN-PROXIED
    // established box when the caller pinned one — never through the routing proxy,
    // whose per-op pointer re-read could land these execs on a machine swapped in
    // mid-turn.
    const setupSession = (overrides.ownedSandbox.setupSession ?? session) as SandboxSessionLike;
    const chatGitSessionKey = gitSessionKeyForAgent(agent);
    const runCredentialAgentSession = overrides.runCredentialSessionId
      ? withRunCredentialsSession(session as SandboxSessionLike, overrides.runCredentialSessionId)
      : (session as SandboxSessionLike);
    const credentialAgentSession = chatGitSessionKey
      ? withGitSessionSession(runCredentialAgentSession, chatGitSessionKey)
      : runCredentialAgentSession;
    const codemodeAgentSession = codemodeTokenFile
      ? withCodemodeTokenSession(
          credentialAgentSession,
          codemodeTokenFile,
          codemodeUrl,
          codemodeClientDirectory,
        )
      : credentialAgentSession;
    // A routing session adds the selection only to commands it dispatches to a
    // managed box, so a turn that starts on a Connected Machine and moves to a
    // managed box finds the sign-in, and the machine's commands stay as they are.
    const agentSession = azureCliSignInOnManagedBoxes
      ? withAzureCliConfigSession(codemodeAgentSession, { direct: azureCliSignIn })
      : codemodeAgentSession;
    const runCredentialSetupSession = overrides.runCredentialSessionId
      ? withRunCredentialsSession(setupSession, overrides.runCredentialSessionId)
      : setupSession;
    const credentialSetupSession = chatGitSessionKey
      ? withGitSessionSession(runCredentialSetupSession, chatGitSessionKey)
      : runCredentialSetupSession;
    const decoratedSetupSession = codemodeTokenFile
      ? withCodemodeTokenSession(
          credentialSetupSession,
          codemodeTokenFile,
          codemodeUrl,
          codemodeClientDirectory,
        )
      : credentialSetupSession;
    // Platform setup (manifest-env pin + beforeAgentStart hooks + file downloads)
    // against the UN-proxied established box — the ONE-TRUTH helper shared with the
    // lazy provisioner. Eager path: runs here, before the run starts (unchanged).
    if (!overrides.ownedSandbox.deferredSetup) {
      await overrides.onRunCredentialSessionReady?.(session as SandboxSessionLike);
      await runOwnedSandboxSetup(agent, session as SandboxSessionLike, decoratedSetupSession, {
        settings,
        environment,
        preparedInput: prepared,
        ...(overrides.ownedSandbox.fileDownloadsMaterialized
          ? { fileDownloadsMaterialized: true }
          : {}),
        ...(overrides.onRuntimeEvent ? { onRuntimeEvent: overrides.onRuntimeEvent } : {}),
        ...(overrides.turnToolCancellationFence
          ? {
              commandRunner: overrides.turnToolCancellationFence.runSandboxCommand.bind(
                overrides.turnToolCancellationFence,
              ),
            }
          : {}),
      });
      if (codemodeTokenSeedForAgent(agent)) {
        await overrides.onCodemodeTokenSessionReady?.(agentSession);
      }
      await overrides.onGitCredentialSessionReady?.(setupSession);
    }
    const fileDownloads = sandboxFileDownloadsForAgent(agent);
    const resourceClient =
      fileDownloads.length > 0
        ? withSandboxFileDownloads(ownedClient as SandboxClient, fileDownloads, {
            sandboxBackend: agentActiveSandboxBackend.get(agent),
            ...(overrides.onRuntimeEvent ? { onRuntimeEvent: overrides.onRuntimeEvent } : {}),
            ...(overrides.turnToolCancellationFence
              ? {
                  commandRunner: overrides.turnToolCancellationFence.runSandboxCommand.bind(
                    overrides.turnToolCancellationFence,
                  ),
                }
              : {}),
          })
        : (ownedClient as SandboxClient);
    // TOKEN-BROKER (B1): the per-turn git token seed, forwarded OFF-MANIFEST so the
    // repository-clone hook seeds it to the box's token file before the clone.
    const ownedGitTokenSeeds = gitTokenSeedsForAgent(agent);
    const ownedGitCredentialBindings = gitCredentialBindingsForAgent(agent);
    const ownedCodemodeTokenSeed = codemodeTokenSeedForAgent(agent);
    const ownedCodemodeClientDownload = agentCodemodeClientDownload.get(agent);
    const ownedRigSetup = rigSetupDescriptorForAgent(agent);
    const ownedHooks = [
      // M3: rig setup runs FIRST so any tooling it installs is present for the
      // credential / repository-clone hooks below. The rig's credential hooks are
      // unioned into the deployment preparation-profile hooks (deduped by id).
      ...sandboxRigSetupHooksForAgent(agent),
      ...sandboxArtifactRuntimeHooksForAgent(agent),
      ...unionCredentialHooks(
        sandboxLifecycleHooksForIds(sandboxLifecycleHookIds(settings)),
        rigCredentialHooksForAgent(agent),
      ),
      ...sandboxCodemodeTokenHooksForAgent(agent),
      ...codemodeTokenSessionRegistrationHooks(
        ownedCodemodeTokenSeed ? overrides.onCodemodeTokenSessionReady : undefined,
      ),
      ...sandboxRepositoryCloneHooksForAgent(agent),
      ...gitCredentialSessionRegistrationHooks(overrides.onGitCredentialSessionReady),
    ];
    const ownedHookContext: SandboxLifecycleHookContext = {
      environment,
      ...(overrides.onRuntimeEvent ? { onRuntimeEvent: overrides.onRuntimeEvent } : {}),
      ...(ownedGitTokenSeeds ? { gitTokenSeeds: ownedGitTokenSeeds } : {}),
      ...(ownedGitCredentialBindings ? { gitCredentialBindings: ownedGitCredentialBindings } : {}),
      ...(chatGitSessionKey ? { gitSessionKey: chatGitSessionKey } : {}),
      ...(ownedCodemodeTokenSeed ? { codemodeTokenSeed: ownedCodemodeTokenSeed } : {}),
      ...(codemodeTokenFile ? { codemodeTokenFile } : {}),
      sandboxBackend: sandboxBackendForAgent(agent, settings),
      ...(ownedCodemodeClientDownload
        ? { codemodeClientDownload: ownedCodemodeClientDownload }
        : {}),
      ...(ownedRigSetup ? { rigSetup: ownedRigSetup } : {}),
      onSetupNotice: sandboxSetupNoticeSink(agent, undefined),
    };
    // Keep both credential seeding and lifecycle decoration as a safety net for
    // any session the SDK does create/resume during this run. They are inert for
    // the provided session, which remains the normal ownership-inverted path.
    const runCredentialResourceClient = overrides.runCredentialSessionId
      ? withRunCredentialsClient(
          resourceClient,
          overrides.runCredentialSessionId,
          overrides.onRunCredentialSessionReady,
        )
      : resourceClient;
    const credentialResourceClient = chatGitSessionKey
      ? withGitSessionClient(runCredentialResourceClient, chatGitSessionKey)
      : runCredentialResourceClient;
    const codemodeResourceClient = codemodeTokenFile
      ? withCodemodeTokenClient(
          credentialResourceClient,
          codemodeTokenFile,
          codemodeUrl,
          codemodeClientDirectory,
        )
      : credentialResourceClient;
    const decoratedClient = withSandboxLifecycleHooks(
      azureCliSignInOnManagedBoxes
        ? withAzureCliConfigClient(codemodeResourceClient)
        : codemodeResourceClient,
      ownedHooks,
      ownedHookContext,
    );
    const ownedFilter = composeCallModelInputFilters(
      [
        // First, over the SDK's own input: the index takes the place later
        // turns load it from, and every filter below treats it like history.
        repositorySkillsInputFilterForRun(agent, prepared),
        inputWaitYield?.modelInputFilter,
        commandCompletionModelCallFilter(agent),
        measuredModelInputFilter(
          "input_filter_base",
          baseModelInputFilterForSettings(settings, {
            searchRecordForm: overrides.searchRecordForm,
          }),
        ),
        measuredModelInputFilter("input_filter_host", overrides.callModelInputFilter),
        // A caller filter may synthesize model input. Re-apply the idempotent
        // canonical bound at the literal final seam before accounting/provider
        // serialization so no extension can bypass the policy.
        measuredModelInputFilter(
          "input_filter_tool_output",
          boundModelToolOutputsFilterForSettings(settings),
        ),
        measuredModelInputFilter(
          "input_filter_modality",
          modelModalityProjectionFilterForAgent(
            agent,
            prepared.modelInputAlreadyProjected === true,
          ),
        ),
        measuredModelInputFilter(
          "input_filter_context",
          deferCompactionToModelBoundary(
            contextRobustnessFilterForSettings(settings, {
              throwOnCompactionNeeded: Boolean(
                overrides.contextCompactionSignal ||
                overrides.contextCompactionRequested ||
                overrides.contextHistoryFootprint,
              ),
              ...(overrides.contextHistoryFootprint
                ? { historyFootprintCompaction: overrides.contextHistoryFootprint }
                : {}),
              ...(overrides.contextAutomaticCompaction
                ? { automaticCompaction: overrides.contextAutomaticCompaction }
                : {}),
              ...(overrides.contextCompactionSignal
                ? { contextCompactionSignal: overrides.contextCompactionSignal }
                : {}),
              ...(overrides.contextCompactionRequested
                ? {
                    contextCompactionRequested: overrides.contextCompactionRequested,
                  }
                : {}),
            }),
          ),
        ),
        // Seal admission before any provider preparation/transport awaits.
        inputWaitYield?.modelDispatchFilter,
      ].filter((f): f is CallModelInputFilter => Boolean(f)),
    );
    const ownedRunOptions: Parameters<typeof run>[2] = {
      stream: true,
      maxTurns: settings.agentMaxModelCallsPerTurn,
      historyOwnership: "external",
      modelResponseRetention: "last",
      toolExecution: { preApprovalInputGuardrails: true },
      ...toolRunBindings(agent, overrides.onToolCallTiming),
      callModelInputFilter: ownedFilter,
      errorHandlers: withModelStepHandover(inputWaitYield?.errorHandlers),
      ...beforeToolExecutionRunOption(overrides),
      ...(overrides.signal ? { signal: overrides.signal } : {}),
    };
    ownedRunOptions.sandbox = {
      client: decoratedClient,
      session: withModelPreparationSessionDiagnostics(agentSession),
      ...(sessionState ? { sessionState } : {}),
    } as SandboxRunConfig;
    return await withModelRequestCapture(modelRequestCapture, () =>
      withModelPreparationObserver(overrides.onModelPreparationPhase, () =>
        withPromptCacheFingerprintObserver(overrides.onPromptCacheFingerprint, () =>
          withModelTransportStartedObserver(
            overrides.onModelTransportStarted,
            () => {
              recordModelPreparationManifestInventory(
                "sandbox_agent_manifest_inventory",
                (agent as { defaultManifest?: Manifest }).defaultManifest,
              );
              recordModelPreparationManifestInventory(
                "sandbox_session_manifest_inventory",
                (agentSession as { state?: { manifest?: Manifest } }).state?.manifest,
              );
              deliverHeldSandboxSetupNotices(agent, prepared);
              return runScopedRunner(
                settings,
                agent,
                inputWaitYield,
                overrides.onToolCallTiming,
                overrides.modelRouteFallback,
              ).run(agent, prepared.input, ownedRunOptions);
            },
            overrides.onModelTransportDispatched,
          ),
        ),
      ),
    );
  }

  // UNOWNED PATH: the SDK creates this run's box with no lease, so no compute
  // admission applies. Refuse it while the deployment configures compute bounds
  // (getSettings refuses the same configuration at startup).
  if (!overrides.sandboxClient) {
    const unownedCreateIssue = unownedSandboxCreateIssue(settings);
    if (unownedCreateIssue) throw new Error(unownedCreateIssue);
  }
  const rawClient = overrides.sandboxClient ?? createSandboxClient(settings, environment);
  const refreshedClient = rawClient
    ? withManifestRefreshOnResume(
        rawClient as SandboxClient,
        (agent as { defaultManifest?: Manifest }).defaultManifest,
        {
          ...(overrides.onRuntimeEvent ? { onRuntimeEvent: overrides.onRuntimeEvent } : {}),
        },
      )
    : undefined;
  const fileDownloads = sandboxFileDownloadsForAgent(agent);
  const resourceClient =
    refreshedClient && fileDownloads.length > 0
      ? withSandboxFileDownloads(refreshedClient, fileDownloads, {
          sandboxBackend: agentActiveSandboxBackend.get(agent),
          ...(overrides.onRuntimeEvent ? { onRuntimeEvent: overrides.onRuntimeEvent } : {}),
        })
      : refreshedClient;
  const runCredentialClient =
    resourceClient && overrides.runCredentialSessionId
      ? withRunCredentialsClient(
          resourceClient,
          overrides.runCredentialSessionId,
          overrides.onRunCredentialSessionReady,
        )
      : resourceClient;
  const chatGitSessionKey = gitSessionKeyForAgent(agent);
  const credentialClient =
    runCredentialClient && chatGitSessionKey
      ? withGitSessionClient(runCredentialClient, chatGitSessionKey)
      : runCredentialClient;
  const codemodeOnlyClient =
    credentialClient && codemodeTokenFile
      ? withCodemodeTokenClient(
          credentialClient,
          codemodeTokenFile,
          codemodeUrl,
          codemodeClientDirectory,
        )
      : credentialClient;
  const codemodeClient =
    codemodeOnlyClient && azureCliSignInOnManagedBoxes
      ? withAzureCliConfigClient(codemodeOnlyClient)
      : codemodeOnlyClient;
  // TOKEN-BROKER (B1): the per-turn git token seed, forwarded OFF-MANIFEST so the
  // repository-clone hook seeds it to the box's token file before the clone.
  const gitTokenSeeds = gitTokenSeedsForAgent(agent);
  const gitCredentialBindings = gitCredentialBindingsForAgent(agent);
  const codemodeTokenSeed = codemodeTokenSeedForAgent(agent);
  const legacyRigSetup = rigSetupDescriptorForAgent(agent);
  const lifecycleClient = codemodeClient
    ? withSandboxLifecycleHooks(
        codemodeClient,
        [
          // M3: same rig-setup-first ordering + credential-hook union as the owned
          // path (this legacy create/resume decoration path is byte-for-byte today
          // for a rig-less turn — the rig hooks are empty then).
          ...sandboxRigSetupHooksForAgent(agent),
          ...sandboxArtifactRuntimeHooksForAgent(agent),
          ...unionCredentialHooks(
            sandboxLifecycleHooksForIds(sandboxLifecycleHookIds(settings)),
            rigCredentialHooksForAgent(agent),
          ),
          ...sandboxCodemodeTokenHooksForAgent(agent),
          ...codemodeTokenSessionRegistrationHooks(
            codemodeTokenSeed ? overrides.onCodemodeTokenSessionReady : undefined,
          ),
          ...sandboxRepositoryCloneHooksForAgent(agent),
          ...gitCredentialSessionRegistrationHooks(overrides.onGitCredentialSessionReady),
        ],
        {
          environment,
          ...(overrides.onRuntimeEvent ? { onRuntimeEvent: overrides.onRuntimeEvent } : {}),
          ...(gitTokenSeeds ? { gitTokenSeeds } : {}),
          ...(gitCredentialBindings ? { gitCredentialBindings } : {}),
          ...(chatGitSessionKey ? { gitSessionKey: chatGitSessionKey } : {}),
          ...(codemodeTokenSeed ? { codemodeTokenSeed } : {}),
          ...(codemodeTokenFile ? { codemodeTokenFile } : {}),
          ...(legacyRigSetup ? { rigSetup: legacyRigSetup } : {}),
          onSetupNotice: sandboxSetupNoticeSink(agent, undefined),
        },
      )
    : undefined;
  const client =
    lifecycleClient && overrides.onSandboxSessionReady
      ? withSandboxSessionReady(lifecycleClient, overrides.onSandboxSessionReady)
      : lifecycleClient;
  const sandboxSessionState = prepared.sandboxSessionState;
  // Apply the built-in per-call filters (computer-call normalization, optional
  // provider-id stripping, output bounds), then any per-turn filter, the model's
  // modality projection, and finally context accounting over the exact payload
  // that can reach the provider. External ownership gives the SDK a borrowed,
  // immutable history view; every filter below is copy-on-write. Opengeni does not
  // pass an SDK session and reconciles durable truth from the untouched input.
  const callModelInputFilter = composeCallModelInputFilters(
    [
      repositorySkillsInputFilterForRun(agent, prepared),
      inputWaitYield?.modelInputFilter,
      commandCompletionModelCallFilter(agent),
      measuredModelInputFilter(
        "input_filter_base",
        baseModelInputFilterForSettings(settings, {
          searchRecordForm: overrides.searchRecordForm,
        }),
      ),
      measuredModelInputFilter("input_filter_host", overrides.callModelInputFilter),
      measuredModelInputFilter(
        "input_filter_tool_output",
        boundModelToolOutputsFilterForSettings(settings),
      ),
      measuredModelInputFilter(
        "input_filter_modality",
        modelModalityProjectionFilterForAgent(agent, prepared.modelInputAlreadyProjected === true),
      ),
      measuredModelInputFilter(
        "input_filter_context",
        deferCompactionToModelBoundary(
          contextRobustnessFilterForSettings(settings, {
            throwOnCompactionNeeded: Boolean(
              overrides.contextCompactionSignal ||
              overrides.contextCompactionRequested ||
              overrides.contextHistoryFootprint,
            ),
            ...(overrides.contextHistoryFootprint
              ? { historyFootprintCompaction: overrides.contextHistoryFootprint }
              : {}),
            ...(overrides.contextAutomaticCompaction
              ? { automaticCompaction: overrides.contextAutomaticCompaction }
              : {}),
            ...(overrides.contextCompactionSignal
              ? { contextCompactionSignal: overrides.contextCompactionSignal }
              : {}),
            ...(overrides.contextCompactionRequested
              ? {
                  contextCompactionRequested: overrides.contextCompactionRequested,
                }
              : {}),
          }),
        ),
      ),
      inputWaitYield?.modelDispatchFilter,
    ].filter((f): f is CallModelInputFilter => Boolean(f)),
  );
  const runOptions: Parameters<typeof run>[2] = {
    stream: true,
    maxTurns: settings.agentMaxModelCallsPerTurn,
    historyOwnership: "external",
    modelResponseRetention: "last",
    toolExecution: { preApprovalInputGuardrails: true },
    ...toolRunBindings(agent, overrides.onToolCallTiming),
    // Built-in per-call guard chain: normalize computer calls, optionally strip
    // provider ids, trim to the input budget on the client-compaction path, and
    // raise the proactive compaction signal. This runs for turn-start replay AND
    // every mid-turn follow-up.
    callModelInputFilter,
    errorHandlers: withModelStepHandover(inputWaitYield?.errorHandlers),
    ...beforeToolExecutionRunOption(overrides),
    ...(overrides.signal ? { signal: overrides.signal } : {}),
  };
  if (client) {
    runOptions.sandbox = {
      client: withModelPreparationClientDiagnostics(client),
      ...(sandboxSessionState ? { sessionState: sandboxSessionState } : {}),
    } as SandboxRunConfig;
  }
  return await withModelRequestCapture(modelRequestCapture, () =>
    withModelPreparationObserver(overrides.onModelPreparationPhase, () =>
      withPromptCacheFingerprintObserver(overrides.onPromptCacheFingerprint, () =>
        withModelTransportStartedObserver(
          overrides.onModelTransportStarted,
          () => {
            recordModelPreparationManifestInventory(
              "sandbox_agent_manifest_inventory",
              (agent as { defaultManifest?: Manifest }).defaultManifest,
            );
            deliverHeldSandboxSetupNotices(agent, prepared);
            return runScopedRunner(
              settings,
              agent,
              inputWaitYield,
              overrides.onToolCallTiming,
              overrides.modelRouteFallback,
            ).run(agent, prepared.input, runOptions);
          },
          overrides.onModelTransportDispatched,
        ),
      ),
    ),
  );
}

/**
 * A per-run `Runner` whose `modelProvider` is built from THIS turn's settings.
 *
 * The standalone `run()` uses a process-global default Runner whose modelProvider
 * is the lazy global default (whatever the last `configureOpenAI` /
 * `setDefaultModelProvider` installed). The worker runs ~100 activities
 * concurrently in one process, so a concurrently-starting turn for a DIFFERENT
 * workspace can overwrite that global between this turn's `configure` and a
 * per-call `getModel()` during the stream — leaving the global router with no
 * codex provider and throwing CodexSubscriptionUnavailableError on a
 * `codex/<slug>` name re-resolution (the SandboxAgent/Modal path drops the Model
 * instance and re-resolves by NAME). Pinning a run-scoped Runner makes the
 * mutable global irrelevant to correctness: each concurrent turn resolves names
 * against its OWN settings (which carry the codex-subscription provider via
 * withCodexProvider for an active workspace, and the registry providers). The
 * Runner inherits the SDK's default config for everything else, identical to the
 * default runner. setDefaultModelProvider remains only as a boot-time fallback.
 */
function toolRunBindings(
  agent: Agent<any, any>,
  onToolCallTiming?: (event: AgentToolCallTimingEvent) => void,
): {
  toolNotFoundBehavior: "return_error_to_model";
  resolveMissingFunctionTool?: ResolveMissingFunctionTool;
} {
  const resolve = missingToolResolverForAgent(agent);
  return {
    // Every agent can send a tool it no longer has (see `applyPromptEpochPrefix`),
    // so a call without a tool answers the model instead of ending the run.
    toolNotFoundBehavior: "return_error_to_model",
    resolveMissingFunctionTool: onToolCallTiming
      ? async (input) => {
          // Resolution can wait for the remote tool catalog; time it apart.
          notifyToolCallTiming(onToolCallTiming, { kind: "resolve_start" });
          try {
            return await resolve(input);
          } finally {
            notifyToolCallTiming(onToolCallTiming, { kind: "resolve_end" });
          }
        }
      : resolve,
  };
}

function runScopedRunner(
  settings: Settings,
  agent: Agent<any, any>,
  inputWaitYield?: InputWaitYieldStream,
  onToolCallTiming?: (event: AgentToolCallTimingEvent) => void,
  modelRouteFallback?: ModelRouteFallback | null,
): Runner {
  const baseProvider = new MultiProviderModelProvider(settings, modelRouteFallback);
  const lazyRuntime = lazyToolRuntimeForAgent(agent);
  const isKeptTool = keptToolLookup();
  // LazyToolModel already captures the post-hide request. Non-lazy string models
  // resolve through this provider, which is the actual getResponse seam.
  const runner = new Runner({
    modelProvider: lazyRuntime
      ? new LazyToolModelProvider(baseProvider, lazyRuntime)
      : new ModelRequestCaptureProvider(baseProvider),
    // A call to a tool that does not exist is a failed call too, counted as
    // an unknown tool: its name is the model's text. A tool the request
    // still lists but this run no longer has says so; for any other name the
    // SDK's own message is kept.
    toolErrorFormatter: ({ kind, toolName }) => {
      const guard = toolFailureLoopGuardFor(agent);
      if (kind === "tool_not_found" && guard) recordToolResult(guard, UNKNOWN_TOOL_NAME, true);
      if (kind === "tool_not_found" && isKeptTool(toolName)) return unavailableToolResult(toolName);
      return undefined;
    },
  });
  if (inputWaitYield) {
    runner.on("agent_tool_start", inputWaitYield.beginToolExecution);
    runner.on("agent_end", inputWaitYield.closeStream);
  }
  if (onToolCallTiming) observeAgentToolCallTiming(runner, onToolCallTiming);
  return runner;
}
