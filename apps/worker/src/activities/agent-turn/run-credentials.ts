import { resourcesIncludeRepository, type ResourceRef } from "@opengeni/contracts";
import {
  assertTokenRepositoriesAttached,
  attachedRepositoryResources,
} from "./session-repository-authority";
import {
  materializeRunCredentials,
  repositoryHasExplicitGitConnection,
  clearRunCredentials,
  clearRunCredentialsForAttempt,
  refreshGitCredentialBindingTokenFiles,
  gitSessionKey,
  refreshCodemodeTokenFile,
  codemodeTokenFileFromEnvironment,
  type GitCredentialTokenWriterSession,
  type NormalizedRunCredentialMaterial,
  type RunCredentialCommandSession,
  type CodemodeTokenWriterSession,
  RunMcpCredentials,
  selectedSessionRemoteMcpTargets,
  softRunCredentialWriteFailure,
  type SoftSetupFailure,
  withModalCommandStartSignal,
} from "@opengeni/runtime";
import { codemodeWorkspaceUrl, type Settings } from "@opengeni/config";
import {
  assertGitCredentialRenewalTransportUnchanged,
  gitCredentialAuthorityForTurn,
  mintSandboxCodemodeToken,
  mintPersonalGitHubRunGitCredentials,
  mintRunGitCredentials,
  mintRunGitCredentialBinding,
  type RunGitCredentialOptions,
  sandboxEnvironmentForRun,
  type GitHubTokenMintAuthorization,
  type MintedRunGitCredentials,
  type MintedSandboxCodemodeToken,
} from "../environment";
import {
  composeTransientExecEnvironments,
  connectedMachinePersonalGitBrokerOrigin,
  createPersonalGitExecEnvironment,
  personalGitHubSetupUrl,
  personalGitHubGatewayProxyPass,
  personalRepositoryUrisForMachine,
} from "./connected-machine-personal-git";

export { connectedMachinePersonalGitBrokerOrigin };
import type { mergeResourceRefs } from "../common";
import type { withFirstPartyTools } from "../goals";
import { withinDeadline } from "../cloud-identity-resolver";
import { expandMcpAccountRoutes } from "../mcp-account-routes";
import {
  GIT_CREDENTIAL_EXPIRY_LEAD_MS,
  startGitCredentialRenewalLoop,
} from "../git-credential-renewal";
import { credentialRequestWithout, type TurnPersonWhoLeft } from "../host-credential-identity";
import {
  RUN_CREDENTIAL_EXPIRY_LEAD_MS,
  startRunCredentialRenewalLoop,
  runCredentialRenewalExpiry,
} from "../run-credential-renewal";
import {
  CODEMODE_TOKEN_EXPIRY_LEAD_MS,
  startCodemodeTokenRenewalLoop,
} from "../codemode-token-renewal";
import {
  bindRunCredentialResolver,
  CLOUD_IDENTITY_KEEP_MIN_REMAINING_SECONDS,
  runCredentialAuthNeededPayloads,
  runCredentialModelNote,
} from "../run-credentials";
import type { TurnActivityServices as ActivityServices, RunAgentTurnInput } from "../types";
import { type ResumedTurnSandbox } from "../../sandbox-resume/services";
import { lazyProvisionEnabled } from "../../sandbox-routing/enablement";
import { recordTurnSandboxEstablishPolicy } from "../../observability-metrics/sandbox-provision";
import { measureTurnStartupPhase } from "../../observability-metrics/turn-startup";
import {
  withSandboxStartupPhases,
  type sandboxStartupPhaseObserver,
} from "./sandbox-startup-phase";

import {
  assertGitHubResourcesRemainAuthorized,
  assertFileResourcesRemainAuthorized,
  assertGitHubTokenMintSelectionAuthorized,
  requiresSignedFileResourceDownloads,
} from "./file-resources";
import { throwIfTurnOperationCancelled, waitForTurnOperation } from "./sandbox-provision";
import {
  sandboxEstablishPolicyDecision,
  ensureTurnModalRegistryImage,
  sandboxArtifactRuntimeAdmission,
  sandboxSettingsForRoute,
} from "./sandbox-route";
import type { ClaimTurnOk } from "./claim";
import { createEarlierRunCredentialWithdrawal } from "./earlier-run-credentials";
import { createReplacedSandboxRunFiles, createRunFileTargets } from "./replaced-sandbox-run-files";
import { turnCredentialRestriction } from "./credential-restriction";
import type { GovernanceModelOk } from "./governance-model";
import type { SandboxTurnRuntime } from "./sandbox-runtime";
import type {
  AttemptIdentityState,
  EventingState,
  RenewalState,
  SandboxRuntimeState,
} from "./turn-context";

/** The box ends the clean-up of a replacement the turn does not use after this long. */
const REPLACED_SANDBOX_CLEAR_DEADLINE_SECONDS = 30;

/** How long a replacement waits for Git tokens that were about to expire. */
const REPLACED_SANDBOX_GIT_REFRESH_MS = 15_000;

export type PrepareRunCredentialsDeps = {
  localMcpServerIds?: readonly string[];
  turnTools: ReturnType<typeof withFirstPartyTools>;
  input: RunAgentTurnInput;
  settings: Settings;
  db: ActivityServices["db"];
  observability: ActivityServices["observability"];
  cancellationSignal: AbortSignal | undefined;
  connectionCredentials: ActivityServices["connectionCredentials"];
  personalGitHubCredentials: ActivityServices["personalGitHubCredentials"];
  eventing: EventingState;
  attempt: AttemptIdentityState;
  renewals: RenewalState;
  sandboxState: SandboxRuntimeState;
  sandboxRuntime: SandboxTurnRuntime;
  turn: ClaimTurnOk["turn"];
  session: ClaimTurnOk["session"];
  turnExecutionPolicy: ClaimTurnOk["turnExecutionPolicy"];
  fileAuthoritySubjectId: ClaimTurnOk["fileAuthoritySubjectId"];
  personWhoLeft: TurnPersonWhoLeft;
  runSettings: GovernanceModelOk["runSettings"];
  turnResources: ReturnType<typeof mergeResourceRefs>;
  requiredGeneratedVideoFiles: Array<{
    operationId: string;
    artifactId: string;
    fileId: string;
    objectKey: string;
    sizeBytes: number;
    sha256: string;
    filename: string;
  }>;
  machinePrimary: boolean;
  activeSandboxBackend: Settings["sandboxBackend"] | undefined;
  groupBoxBackend: Settings["sandboxBackend"];
  sandboxCreationBackend: Settings["sandboxBackend"];
  effectiveRunCredentialBackend: Settings["sandboxBackend"];
  connectionScope: { accountId: string; workspaceId: string };
  runWorkspaceMutationForSandbox: SandboxTurnRuntime["runWorkspaceMutationForSandbox"];
};

/**
 * The repositories an attempt's Git credentials cover: the turn's own, plus
 * each one a person approved attaching during the turn, kept only once a mint
 * that covers it produced credentials. A failed mint (thrown, or nothing
 * minted) leaves the set as it was, so later renewals don't ask for that
 * repository too and fail for the turn's other repositories.
 */
export function turnGitCredentialResources(base: readonly ResourceRef[]) {
  const attached: ResourceRef[] = [];
  const current = (): ResourceRef[] => [...base, ...attached];
  return {
    current,
    async mintWith<T>(
      resource: Extract<ResourceRef, { kind: "repository" }>,
      mint: (resources: ResourceRef[]) => Promise<T | undefined>,
    ): Promise<T | undefined> {
      const added = !resourcesIncludeRepository(current(), resource.uri);
      const minted = await mint(added ? [...current(), resource] : current());
      if (minted !== undefined && added) attached.push(resource);
      return minted;
    },
  };
}

/**
 * Write a turn's run credential files. The first write of an attempt
 * (`initial`) into a box whose own disk is full, over quota or read-only does
 * not fail the turn: every earlier generation and staging folder is cleared
 * instead (deleting needs no free space), so no older credentials stay active
 * that this turn no longer grants, and the soft failure is returned for the
 * model's notice. A clear that also fails, a renewal write, and any other
 * failure throw the write's error.
 */
export async function writeRunCredentialFilesSoftly(input: {
  initial: boolean;
  write: () => Promise<void>;
  clear: () => Promise<void>;
}): Promise<SoftSetupFailure | null> {
  try {
    await input.write();
    return null;
  } catch (error) {
    const failure = input.initial ? softRunCredentialWriteFailure(error) : null;
    if (!failure) throw error;
    try {
      await input.clear();
    } catch {
      throw error;
    }
    return failure;
  }
}

export async function prepareRunCredentials(deps: PrepareRunCredentialsDeps) {
  return withSandboxStartupPhases(
    {
      observability: deps.observability,
      provider: deps.turnExecutionPolicy.providerId,
      backend: deps.activeSandboxBackend ?? deps.groupBoxBackend,
      publish: deps.eventing.publish,
      publishInBackground: deps.eventing.publishInBackground,
    },
    (measure) => prepareRunCredentialsObserved(deps, measure),
  );
}

async function prepareRunCredentialsObserved(
  deps: PrepareRunCredentialsDeps,
  measure: ReturnType<typeof sandboxStartupPhaseObserver>,
) {
  const {
    input,
    settings,
    db,
    observability,
    cancellationSignal,
    connectionCredentials,
    personalGitHubCredentials,
    eventing,
    attempt,
    renewals,
    sandboxState,
    turn,
    session,
    turnExecutionPolicy,
    fileAuthoritySubjectId,
    personWhoLeft,
    runSettings,
    turnResources,
    requiredGeneratedVideoFiles,
    machinePrimary,
    activeSandboxBackend,
    groupBoxBackend,
    sandboxCreationBackend,
    effectiveRunCredentialBackend,
    connectionScope,
    runWorkspaceMutationForSandbox,
  } = deps;
  // A machine-home row carries selfhosted path defaults, but clearing its
  // pointer explicitly selects the deployment-managed group. Build the stable
  // manifest environment with that effective provider just as Channel-A and
  // viewer readiness do; otherwise the verified managed box and the agent can
  // disagree on backend-aware HOME/token-file paths.
  const sandboxEnvironmentSettings = sandboxSettingsForRoute({
    runSettings,
    machinePrimary,
    groupBoxBackend,
  });
  const platformGitResources = turnResources.filter(
    (resource) => resource.kind !== "repository" || repositoryHasExplicitGitConnection(resource),
  );
  // Plus repositories a person approved attaching during this turn
  // (same-turn-repository-attach.ts). Later mints and renewals of the attempt
  // cover them too; live session membership still narrows every mint.
  const gitCredentialTargets = turnGitCredentialResources(platformGitResources);
  const credentialResources = gitCredentialTargets.current;
  // The newest credentials minted for those repositories; later setups and
  // renewals of the attempt start from them instead of the turn's first mint.
  let latestGitCredentials: MintedRunGitCredentials | undefined;
  // Credential targets follow the same accepted-account narrowing as execution.
  // A canonical connection without an accepted account does not execute, and
  // account-qualified aliases never inherit an attachment's product headers.
  const accountRoutes = expandMcpAccountRoutes({
    settings: runSettings,
    tools: deps.turnTools,
    bindings: turn.mcpAccountBindings,
  });

  // Set when this turn binds no credentials and must withdraw even the Azure
  // and GCP files an earlier turn left for its running background commands
  // (the session switched to a paused identity, for instance).
  let withdrawEarlierCloudFiles = false;
  const runCredentialResolver =
    effectiveRunCredentialBackend === "none" || effectiveRunCredentialBackend === "selfhosted"
      ? null
      : await waitForTurnOperation(
          measureTurnStartupPhase(
            observability,
            {
              phase: "run_credential_binding",
              provider: turnExecutionPolicy.providerId,
              backend: effectiveRunCredentialBackend,
            },
            () =>
              bindRunCredentialResolver({
                db,
                settings: accountRoutes.settings,
                initiatingHumanSubjectId: turn.initiatingHumanSubjectId ?? null,
                personWhoLeft,
                connectionCredentials: connectionCredentials ?? null,
                localMcpServerIds: deps.localMcpServerIds ?? [],
                effectiveTools: accountRoutes.tools,
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                session,
                turn,
                attemptId: input.attemptId,
                effectiveSandboxBackend: effectiveRunCredentialBackend,
                onWithdrawEarlierCloudFiles: () => {
                  withdrawEarlierCloudFiles = true;
                },
              }),
          ),
          cancellationSignal,
          undefined,
        );
  const establishDecision = sandboxEstablishPolicyDecision({
    lazyEnabled: lazyProvisionEnabled(settings),
    machinePrimary,
    sandboxBackend: runSettings.sandboxBackend,
    hasRunCredentialResolver: runCredentialResolver !== null,
    generatedVideoFileCount: requiredGeneratedVideoFiles.length,
    hasSignedFileResources:
      requiresSignedFileResourceDownloads(runSettings, activeSandboxBackend ?? groupBoxBackend) &&
      turn.resources.some((resource) => resource.kind === "file"),
  });
  const establishPolicy = establishDecision.policy;
  recordTurnSandboxEstablishPolicy(observability, {
    policy: establishDecision.policy,
    reason: establishDecision.reason,
    backend: machinePrimary ? "selfhosted" : groupBoxBackend,
  });
  // Resolve once before model preparation so partial/auth-needed host state
  // is available as bounded model context and reconnect UI even when an
  // on-demand turn never provisions a box. Resolution alone performs no
  // sandbox write. The worker-local renewal below supports remote MCPs before
  // discovery; a lazy sandbox materializes the latest resolved material only
  // inside its first-operation single-flight.
  const initialRunCredentialMaterial = runCredentialResolver
    ? await measure("credential_resolution", () =>
        waitForTurnOperation(
          runCredentialResolver.resolve({
            purpose: "provision",
            forceRefresh: false,
          }),
          cancellationSignal,
          undefined,
        ),
      )
    : null;
  const runMcpCredentials = new RunMcpCredentials(
    selectedSessionRemoteMcpTargets(
      accountRoutes.settings,
      session.mcpServers ?? [],
      accountRoutes.tools,
      (deps.localMcpServerIds ?? []).map((id) => ({ id })),
    ),
    {
      ...(cancellationSignal ? { signal: cancellationSignal } : {}),
    },
  );
  renewals.runMcpCredentials = runMcpCredentials;
  if (runCredentialResolver?.backgroundCloudIdentities) {
    renewals.backgroundCloudIdentities = () =>
      runCredentialResolver.backgroundCloudIdentities?.() ?? null;
  }
  runMcpCredentials.replace(initialRunCredentialMaterial);
  let currentRunCredentialMaterial = initialRunCredentialMaterial;
  // Newer than the current one: a renewal got it, but its write did not finish.
  // Null means the credentials were withdrawn, undefined that nothing is waiting.
  let unwrittenRunCredentialMaterial: NormalizedRunCredentialMaterial | null | undefined;
  if (initialRunCredentialMaterial) {
    for (const payload of runCredentialAuthNeededPayloads(initialRunCredentialMaterial)) {
      renewals.publishedRunCredentialNotices.add(JSON.stringify(payload));
      await eventing.publish!([{ type: "credential.auth_needed", payload }], true);
    }
  }
  const runCredentialsNote = initialRunCredentialMaterial
    ? runCredentialModelNote(initialRunCredentialMaterial)
    : undefined;
  throwIfTurnOperationCancelled(cancellationSignal);
  // Session membership is live repository authority. The first, lazy and
  // renewed mints (every Git provider) narrow to the repositories still
  // attached, so removing one repository mid-turn re-mints a token without
  // it; the mint guard below fails closed if a removed repository still
  // reaches a GitHub App token request.
  const liveSession = { db, workspaceId: input.workspaceId, sessionId: input.sessionId };
  const authorizeGitHubTokenMint: GitHubTokenMintAuthorization = async (selection) => {
    await assertTokenRepositoriesAttached(liveSession, selection.repositoryRefs);
    await assertGitHubTokenMintSelectionAuthorized(
      db,
      input.workspaceId,
      selection.installationId,
      selection.repositoryIds,
    );
  };
  await Promise.all([
    waitForTurnOperation(
      ensureTurnModalRegistryImage(runSettings, sandboxCreationBackend),
      cancellationSignal,
      undefined,
    ),
    activeSandboxBackend !== "selfhosted"
      ? assertGitHubResourcesRemainAuthorized(
          db,
          input.workspaceId,
          turnResources,
          authorizeGitHubTokenMint,
        )
      : Promise.resolve(),
    assertFileResourcesRemainAuthorized(
      db,
      input.accountId,
      input.workspaceId,
      fileAuthoritySubjectId,
      turn.resources,
    ),
  ]);
  // Computed exactly ONCE per turn and reused for BOTH the box manifest
  // (resumeBoxForTurn -> establishSandboxSessionFromEnvelope, below) AND the
  // agent (runtime.buildAgent, below). sandboxEnvironmentForRun mints a FRESH
  // run-scoped git provider tokens on every call, so a second call would
  // yield DIFFERENT token values and the agent's manifest would no longer
  // describe the box — the box and the agent MUST share this same object.
  // A machine-primary turn skips the (inert) token mint entirely
  // (the machine uses its own git creds); the SAME base env still feeds the box +
  // the agent, so env-parity holds.
  // TOKEN-BROKER (B1): sandboxEnvironmentForRun now returns the STABLE manifest
  // env (no rotating GH_TOKEN/GITHUB_TOKEN/GIT_CONFIG_* extraheader) PLUS the
  // run-scoped git tokens minted ONCE per turn as provider seeds, with `gitToken`
  // retained as the GitHub alias. The env feeds BOTH the box manifest AND the
  // agent (env-parity, as before); tokens are threaded OFF-MANIFEST as
  // clone-seeds to buildAgent (below) so the box never carries rotating values
  // on its manifest. When a platform token IS minted, the host `gitCredentials`
  // provider may supply it; unset still self-mints GitHub from settings.
  // gitToken/gitTokens are undefined on the selfhosted skip path (the machine
  // uses its own git creds).
  // Git credential providers share one lineage snapshot for this turn.
  // MCP access uses the native accepted connection context independently.
  const needsHostCredentialRoot = Boolean(
    connectionCredentials?.gitCredentials || personalGitHubCredentials,
  );
  // The chat's place in its tree never changes, so the claimed session names its root.
  const hostCredentialRootSessionId = needsHostCredentialRoot ? session.rootSessionId : null;
  /** The host's Git port, which never hears of a person who left. */
  const hostGitCredentials = (when: "start" | "now") => {
    const port = connectionCredentials?.gitCredentials;
    if (!port) return undefined;
    return async (request: Parameters<typeof port>[0]) =>
      await port(credentialRequestWithout(request, await personWhoLeft(when)));
  };
  const gitCredentialAuthority =
    (connectionCredentials?.gitCredentials || personalGitHubCredentials) &&
    hostCredentialRootSessionId
      ? gitCredentialAuthorityForTurn({
          sessionId: input.sessionId,
          rootSessionId: hostCredentialRootSessionId,
          attemptId: input.attemptId,
          turn,
        })
      : undefined;
  const gitCredentialOptions: RunGitCredentialOptions = {
    scope: connectionScope,
    ...(gitCredentialAuthority ? { authority: gitCredentialAuthority } : {}),
    gitCredentials: hostGitCredentials("now"),
    personalGitHubCredentials: personalGitHubCredentials ?? undefined,
    authorizeGitHubTokenMint,
  };
  const machineGitBrokerOrigin = connectedMachinePersonalGitBrokerOrigin(runSettings);
  // Every mint for a managed sandbox. A turn without the person's GitHub
  // access keeps running; Git for those repositories stops with the reason,
  // as it does on a Connected Machine.
  const managedGitCredentialOptions: RunGitCredentialOptions = {
    ...gitCredentialOptions,
    personalGitHubUnavailable: {
      brokerOrigin: machineGitBrokerOrigin,
      setupUrl: personalGitHubSetupUrl(settings, input.workspaceId),
      onUnavailable: (error) => {
        observability.warn("Your GitHub is unavailable for Git in a managed sandbox", {
          sessionId: input.sessionId,
          turnId: attempt.turnId,
          errorClass: error.name,
          reason: error.message,
        });
      },
    },
  };
  const credentialRestriction = turnCredentialRestriction(turnExecutionPolicy, session.metadata);
  const codemodeAuthority = {
    sessionId: input.sessionId,
    turnId: turn.id,
    attemptId: input.attemptId,
    executionGeneration: turn.executionGeneration,
    ...(credentialRestriction ? { credentialRestriction } : {}),
  };
  const sandboxArtifactRuntime = sandboxArtifactRuntimeAdmission(
    settings,
    runSettings,
    activeSandboxBackend ?? groupBoxBackend,
  );
  const {
    environment: baseSandboxEnvironment,
    gitToken: sandboxGitToken,
    gitTokens: sandboxGitTokens,
    gitTokenExpiresAt: sandboxGitTokenExpiresAt,
    gitCredentialBindings: sandboxGitCredentialBindings,
    codemodeToken: sandboxCodemodeToken,
    codemodeTokenExpiresAt: sandboxCodemodeTokenExpiresAt,
  } = await measure("credential_mint", () =>
    waitForTurnOperation(
      attachedRepositoryResources(liveSession, platformGitResources).then((resources) =>
        sandboxEnvironmentForRun(sandboxEnvironmentSettings, resources, {
          skipGitHubToken: activeSandboxBackend === "selfhosted",
          codemodeDelivery:
            activeSandboxBackend === "selfhosted" ? "transient_exec" : "managed_file",
          deferGitHubToken:
            activeSandboxBackend !== "selfhosted" && establishPolicy === "on-demand",
          ...managedGitCredentialOptions,
          gitCredentials: hostGitCredentials("start"),
          codemodeAuthority,
        }),
      ),
      cancellationSignal,
      undefined,
    ),
  );
  // Reserved, image-owned paths win over workspace/session variables. The
  // exact same merged object feeds both box manifest and agent declaration,
  // preserving the no-environment-delta invariant.
  const sandboxEnvironment = sandboxArtifactRuntime.available
    ? { ...baseSandboxEnvironment, ...sandboxArtifactRuntime.environment }
    : baseSandboxEnvironment;

  // One mutable in-memory bearer cell serves every Connected Machine route
  // in this attempt. SelfhostedSession snapshots it into each exact exec
  // request; it never enters the manifest, argv, filesystem, RunState, or
  // serialized session state. Managed renewal updates the same cell so a
  // later mid-turn swap sees the fresh bearer too. The cell always holds the
  // newest bearer this attempt minted, with its signed expiry.
  const codemodeTokenState =
    sandboxCodemodeToken && sandboxCodemodeTokenExpiresAt
      ? { token: sandboxCodemodeToken, expiresAt: sandboxCodemodeTokenExpiresAt }
      : undefined;
  const transientCodemodeEnvironment = codemodeTokenState
    ? (): Readonly<Record<string, string>> => ({
        OPENGENI_CODEMODE_URL: codemodeWorkspaceUrl(runSettings, input.workspaceId),
        OPENGENI_CODEMODE_TOKEN: codemodeTokenState.token,
        ...(runSettings.ogtoolPackageSpec
          ? { OPENGENI_OGTOOL_PACKAGE_SPEC: runSettings.ogtoolPackageSpec }
          : {}),
      })
    : undefined;
  // Git for the chat's Your GitHub repositories on a Connected Machine acts as
  // the person: each command carries this attempt's own short-lived broker
  // pass and routes in its process environment, never on the machine's disk
  // or shared Git config (connected-machine-personal-git.ts). Minted on the
  // first command that runs there, so managed sandboxes never mint it.
  const initialPersonalRepositoryUris = personalRepositoryUrisForMachine(platformGitResources);
  const transientPersonalGitEnvironment =
    initialPersonalRepositoryUris.length > 0
      ? createPersonalGitExecEnvironment({
          mint: async () =>
            await mintPersonalGitHubRunGitCredentials(
              runSettings,
              await attachedRepositoryResources(liveSession, platformGitResources),
              {
                ...gitCredentialOptions,
                ...(machineGitBrokerOrigin
                  ? { personalGitBrokerOrigin: machineGitBrokerOrigin }
                  : {}),
              },
            ),
          repositoryUris: initialPersonalRepositoryUris,
          brokerOrigin: machineGitBrokerOrigin,
          setupUrl: personalGitHubSetupUrl(settings, input.workspaceId),
          // gh acts as the person too, on agents that support it.
          githubGateway: true,
          gatewayProxyPass: personalGitHubGatewayProxyPass(runSettings),
          onError: (error) => {
            observability.warn("Your GitHub is unavailable for Git on a Connected Machine", {
              sessionId: input.sessionId,
              turnId: attempt.turnId,
              errorClass: error instanceof Error ? error.name : typeof error,
            });
          },
        })
      : undefined;
  const transientExecEnvironment = transientPersonalGitEnvironment
    ? composeTransientExecEnvironments(
        transientCodemodeEnvironment,
        transientPersonalGitEnvironment,
      )
    : transientCodemodeEnvironment;

  // This attempt's own file: it seeds and renews only this one, so a process
  // an earlier attempt started keeps that attempt's (now refused) bearer and
  // never reads this attempt's bearer.
  const sandboxCodemodeTokenFile = sandboxCodemodeToken
    ? codemodeTokenFileFromEnvironment(sandboxEnvironment, {
        sessionId: input.sessionId,
        attemptId: input.attemptId,
      })
    : undefined;

  const initialGitCredentials: MintedRunGitCredentials | undefined = sandboxGitCredentialBindings
    ? {
        bindings: sandboxGitCredentialBindings,
        gitTokens: sandboxGitTokens ?? {},
        expiresAt: sandboxGitTokenExpiresAt ?? {},
      }
    : undefined;
  // Lazy cloud provision mints the run-scoped git token while Modal create
  // runs. Chat-only turns never call get(), so this stays unstarted there.
  let runGitCredentialsMint: Promise<MintedRunGitCredentials | undefined> | undefined;
  const startRunGitCredentialsMint = (): Promise<MintedRunGitCredentials | undefined> => {
    if (activeSandboxBackend === "selfhosted") {
      return Promise.resolve(undefined);
    }
    runGitCredentialsMint ??= waitForTurnOperation(
      measureTurnStartupPhase(
        observability,
        {
          phase: "run_git_credential_mint",
          provider: turnExecutionPolicy.providerId,
          backend: effectiveRunCredentialBackend,
        },
        async () => {
          const minted = await mintRunGitCredentials(
            runSettings,
            await attachedRepositoryResources(liveSession, credentialResources()),
            managedGitCredentialOptions,
          );
          return minted;
        },
      ),
      cancellationSignal,
      undefined,
    );
    return runGitCredentialsMint;
  };
  // Bindings this attempt had a pass for. One that is unavailable now keeps its
  // routes and its renewal, which restores the pass when access comes back.
  const heldGitBindings = new Set<string>();
  // What renewals got since `latestGitCredentials` was minted, also when the
  // box they write to did not take it. A new mint starts a new map, so a late
  // renewal of the old one cannot reach it.
  let renewedGitBindings = new Map<string, MintedRunGitCredentials["bindings"][number]>();
  // Where the renewal loops write once the box they started with is replaced.
  const runFileTargets = createRunFileTargets(sandboxState);
  const heldGitBindingKey = (binding: { provider: string; credentialBindingId: string }): string =>
    `${binding.provider}\u0000${binding.credentialBindingId}`;

  /** Stop renewal and wait for its writes, before a setup writes other credentials. */
  const stopGitCredentialRenewal = async (): Promise<void> => {
    // Listed until stopped, so a turn that ends meanwhile waits for them too.
    const previous = renewals.gitCredentialRenewals;
    await Promise.all(previous.map(async (controller) => await controller.stop()));
    if (renewals.gitCredentialRenewals === previous) renewals.gitCredentialRenewals = [];
  };

  const attachGitCredentialRenewal = async (
    tokenSession: GitCredentialTokenWriterSession,
    initial: MintedRunGitCredentials | undefined,
    initialSandbox?: ResumedTurnSandbox,
    /**
     * `refreshNow`: the setup may not have written `initial`, so write it all now.
     * `written`: the box holds exactly `initial`, not the attempt's newest mint.
     */
    options: { refreshNow?: boolean; written?: boolean } = {},
  ): Promise<void> => {
    if (!options.written) initial = latestGitCredentials ?? initial;
    if (!initial || initial.bindings.length === 0) return;
    // Another attach may install its loops while this one waits for a write.
    do await stopGitCredentialRenewal();
    while (renewals.gitCredentialRenewals.length > 0);
    if (renewals.gitCredentialRenewalClosed) return;

    // A binding unavailable since the turn started has nothing to renew; the
    // next turn tries again.
    const renewable = initial.bindings.filter(
      (binding) => !binding.unavailable || heldGitBindings.has(heldGitBindingKey(binding)),
    );
    const newestBindings = renewedGitBindings;
    const expiryLeadMs = (binding: (typeof renewable)[number]): number =>
      binding.transport?.kind === "http_broker" ? 60_000 : GIT_CREDENTIAL_EXPIRY_LEAD_MS;
    const controllers = renewable.map((initialBinding) => {
      let pendingBinding: typeof initialBinding | undefined;
      let writtenUnavailable = options.refreshNow ? undefined : initialBinding.unavailable;
      // Without a pass there is no expiry: try again soon.
      const initialExpiresAt = initialBinding.unavailable
        ? new Date(0).toISOString()
        : initialBinding.expiresAt;
      return startGitCredentialRenewalLoop({
        expectedProviders: [initialBinding.provider],
        expiryLeadMs: expiryLeadMs(initialBinding),
        initialExpiresAt: initialExpiresAt ? { [initialBinding.provider]: initialExpiresAt } : {},
        mint: async () => {
          const binding = await mintRunGitCredentialBinding(
            runSettings,
            await attachedRepositoryResources(liveSession, credentialResources()),
            initialBinding.provider,
            initialBinding.credentialBindingId,
            managedGitCredentialOptions,
          );
          if (binding?.unavailable) {
            // The box keeps its routes; only the pass gives way to the reason.
            const { expiresAt: _expiresAt, ...withoutExpiry } = initialBinding;
            pendingBinding = { ...withoutExpiry, token: "", unavailable: binding.unavailable };
            return { bindings: [pendingBinding], gitTokens: {}, expiresAt: {} };
          }
          if (!binding) {
            pendingBinding = undefined;
            return undefined;
          }
          assertGitCredentialRenewalTransportUnchanged(initialBinding, binding);
          // The box keeps the routes it was set up with. The broker refuses a
          // repository the person lost since; one closed then stays closed
          // until the next turn.
          const { closed: _closed, ...renewed } = binding;
          pendingBinding = {
            ...renewed,
            ...(initialBinding.transport ? { transport: initialBinding.transport } : {}),
            ...(initialBinding.closed ? { closed: initialBinding.closed } : {}),
          };
          return {
            bindings: [pendingBinding],
            gitTokens: { [binding.provider]: binding.token },
            expiresAt: binding.expiresAt ? { [binding.provider]: binding.expiresAt } : {},
          };
        },
        write: async () => {
          if (!pendingBinding) {
            throw new Error("credential renewal produced no binding token");
          }
          const { unavailable } = pendingBinding;
          if (unavailable && unavailable === writtenUnavailable) {
            throw new Error("Your GitHub is still unavailable for this binding");
          }
          const written = pendingBinding;
          const target = runFileTargets.resolve(tokenSession, initialSandbox);
          if (!target.sandbox) {
            throw new Error("Git credential renewal has no exact sandbox lease target");
          }
          const key = heldGitBindingKey(written);
          newestBindings.set(key, written);
          // It had a pass until now: later loops go on asking for one.
          if (unavailable) heldGitBindings.add(key);
          // A write that reports an error may still have landed.
          writtenUnavailable = undefined;
          await runWorkspaceMutationForSandbox(
            target.sandbox,
            "gitCredentialRenewal",
            async () =>
              await refreshGitCredentialBindingTokenFiles(target.session, [written], {
                // Renew into this chat's own directory; other chats on the
                // box keep their own passes.
                gitSessionKey: gitSessionKey(input.sessionId),
                ...(eventing.toolCancellationFenceRef.current
                  ? {
                      commandRunner:
                        eventing.toolCancellationFenceRef.current.runSandboxCommand.bind(
                          eventing.toolCancellationFenceRef.current,
                        ),
                    }
                  : {}),
              }),
          );
          writtenUnavailable = unavailable;
          // Not renewed: the loop retries with its backoff, and a later
          // success replaces the reason with a pass.
          if (unavailable) throw new Error("Your GitHub became unavailable for this binding");
        },
        onSuccess: ({ providers: renewedProviders }) => {
          for (const provider of renewedProviders) {
            observability.incrementCounter({
              name: "opengeni_git_credential_renewals_total",
              help: "Host-managed Git credential renewal attempts by provider and outcome.",
              labels: { provider, outcome: "completed" },
            });
          }
        },
        onFailure: ({ providers: failedProviders, retryDelayMs, errorClass }) => {
          for (const provider of failedProviders) {
            observability.incrementCounter({
              name: "opengeni_git_credential_renewals_total",
              help: "Host-managed Git credential renewal attempts by provider and outcome.",
              labels: { provider, outcome: "error" },
            });
          }
          observability.warn("Sandbox Git credential renewal failed; retry scheduled", {
            sessionId: input.sessionId,
            turnId: attempt.turnId,
            providers: failedProviders.join(","),
            errorClass,
            retryDelayMs,
          });
        },
      });
    });
    if (renewals.gitCredentialRenewalClosed) {
      await Promise.all(controllers.map(async (controller) => await controller.stop()));
      return;
    }
    renewals.gitCredentialRenewals = controllers;
    if (options.refreshNow) {
      for (const controller of controllers) void controller.refreshNow();
    }
    if (options.written) {
      // The loops that kept these fresh may have been failing on a dead box.
      // A pass about to expire is renewed before anything uses it.
      const due = controllers.filter((_, index) => {
        const { unavailable, expiresAt } = renewable[index]!;
        return (
          !unavailable &&
          expiresAt &&
          Date.parse(expiresAt) <= Date.now() + expiryLeadMs(renewable[index]!)
        );
      });
      if (due.length > 0) {
        // Past the limit the refresh goes on, and its loop writes there.
        await withinDeadline(
          Promise.all(due.map(async (controller) => await controller.refreshNow())),
          REPLACED_SANDBOX_GIT_REFRESH_MS,
        ).catch(() => undefined);
      }
    }
  };

  /**
   * Mint this attempt's Git credentials again to cover `resource`, a
   * repository a person approved attaching during the turn. Later lazy
   * setups and renewals use the new credentials. Undefined on a Connected
   * Machine (it uses its own Git credentials) or when nothing needs a token.
   */
  const mintGitCredentialsForAttachedRepository = async (
    resource: Extract<ResourceRef, { kind: "repository" }>,
  ): Promise<MintedRunGitCredentials | undefined> => {
    if (activeSandboxBackend === "selfhosted") return undefined;
    const held =
      latestGitCredentials ??
      (await runGitCredentialsMint?.catch(() => undefined)) ??
      initialGitCredentials;
    const minted = await gitCredentialTargets.mintWith(resource, async (resources) => {
      const credentials = await mintRunGitCredentials(
        runSettings,
        await attachedRepositoryResources(liveSession, resources),
        managedGitCredentialOptions,
      );
      // Without access to this repository the turn keeps what it has.
      const denied = credentials?.bindings.some(
        (binding) =>
          binding.closed?.repositoryUris.includes(resource.uri) ||
          (binding.unavailable &&
            binding.transport?.repositories.some((route) => route.repositoryUri === resource.uri)),
      );
      if (!credentials || denied) return undefined;
      const bindings = credentials.bindings.map((binding) => {
        if (!binding.unavailable && !binding.closed) return binding;
        const key = heldGitBindingKey(binding);
        // One that never had a pass has no real routes to keep.
        const earlier = held?.bindings.find(
          (candidate) =>
            heldGitBindingKey(candidate) === key &&
            (!candidate.unavailable || heldGitBindings.has(key)),
        );
        if (!binding.unavailable) return withEarlierGitRoutes(binding, earlier);
        if (!earlier?.transport) return binding;
        // Its access is gone just now: keep its routes for the renewal, with
        // the ones that were closed.
        heldGitBindings.add(key);
        return {
          ...binding,
          transport: earlier.transport,
          ...(earlier.closed ? { closed: earlier.closed } : {}),
        };
      });
      return { ...credentials, bindings };
    });
    // Nothing minted keeps the credentials this attempt already holds.
    if (!minted) return undefined;
    latestGitCredentials = minted;
    renewedGitBindings = new Map();
    runGitCredentialsMint = Promise.resolve(minted);
    return minted;
  };

  const mintCodemodeToken = async (): Promise<MintedSandboxCodemodeToken | undefined> =>
    await mintSandboxCodemodeToken(runSettings, connectionScope, codemodeAuthority);
  const rememberCodemodeToken = (material: MintedSandboxCodemodeToken): void => {
    if (!codemodeTokenState) return;
    if (material.expiresAt.getTime() < codemodeTokenState.expiresAt.getTime()) return;
    codemodeTokenState.token = material.token;
    codemodeTokenState.expiresAt = material.expiresAt;
  };
  const writeCodemodeTokenFile = async (
    tokenSession: CodemodeTokenWriterSession,
    initialSandbox: ResumedTurnSandbox | undefined,
    token: string,
  ): Promise<void> => {
    const target = runFileTargets.resolve(tokenSession, initialSandbox);
    if (!target.sandbox) {
      throw new Error("Codemode token renewal has no exact sandbox lease target");
    }
    await runWorkspaceMutationForSandbox(
      target.sandbox,
      "codemodeTokenRenewal",
      async () =>
        await refreshCodemodeTokenFile(target.session, token, {
          ...(sandboxCodemodeTokenFile
            ? {
                tokenFile: sandboxCodemodeTokenFile,
                legacyTokenFile: sandboxEnvironment.OPENGENI_CODEMODE_TOKEN_FILE!,
              }
            : {}),
          ...(eventing.toolCancellationFenceRef.current
            ? {
                commandRunner: eventing.toolCancellationFenceRef.current.runSandboxCommand.bind(
                  eventing.toolCancellationFenceRef.current,
                ),
              }
            : {}),
        }),
    );
  };
  const stopCodemodeTokenRenewal = async (): Promise<void> => {
    const previous = renewals.codemodeTokenRenewal;
    renewals.codemodeTokenRenewal = null;
    await previous?.stop();
  };

  /**
   * Choose the bearer a managed setup is about to write into the box's token
   * file: the newest one this attempt holds, freshly minted when it is close
   * to expiry. Renewal stops first so it cannot overwrite the file with a
   * different bearer while the setup runs; the caller restarts it with
   * `attachCodemodeTokenRenewal(session, seed, sandbox)` once the setup has
   * written this exact bearer. Connected Machines receive the bearer per exec,
   * never as a file, so they get no seed.
   */
  const prepareCodemodeTokenSeed = async (): Promise<MintedSandboxCodemodeToken | undefined> => {
    if (!codemodeTokenState || activeSandboxBackend === "selfhosted") return undefined;
    await stopCodemodeTokenRenewal();
    if (codemodeTokenState.expiresAt.getTime() <= Date.now() + CODEMODE_TOKEN_EXPIRY_LEAD_MS) {
      const fresh = await mintCodemodeToken();
      if (!fresh) {
        throw new Error("Codemode token mint became unavailable during sandbox setup");
      }
      rememberCodemodeToken(fresh);
    }
    return { token: codemodeTokenState.token, expiresAt: codemodeTokenState.expiresAt };
  };

  /**
   * Keep the attempt's Codemode bearer alive for the whole attempt. `seeded` is
   * the bearer the caller just delivered (the token file's current content for
   * a managed box); it defaults to the one minted at attempt start, which every
   * agent-built seed carries. Renewal replaces it before it expires.
   */
  const attachCodemodeTokenRenewal = async (
    tokenSession?: CodemodeTokenWriterSession,
    seeded: MintedSandboxCodemodeToken | undefined = sandboxCodemodeToken &&
    sandboxCodemodeTokenExpiresAt
      ? { token: sandboxCodemodeToken, expiresAt: sandboxCodemodeTokenExpiresAt }
      : undefined,
    initialSandbox?: ResumedTurnSandbox,
  ): Promise<void> => {
    if (!codemodeTokenState || !seeded) return;
    await stopCodemodeTokenRenewal();
    if (renewals.codemodeTokenRenewalClosed) return;
    rememberCodemodeToken(seeded);

    const mint = mintCodemodeToken;
    const write = async (material: MintedSandboxCodemodeToken) => {
      if (tokenSession) await writeCodemodeTokenFile(tokenSession, initialSandbox, material.token);
      rememberCodemodeToken(material);
    };
    let renewalExpiresAt = seeded.expiresAt;
    if (renewalExpiresAt.getTime() <= Date.now() + CODEMODE_TOKEN_EXPIRY_LEAD_MS) {
      const fresh = await mint();
      if (!fresh) {
        throw new Error("Codemode token mint became unavailable during sandbox setup");
      }
      await write(fresh);
      renewalExpiresAt = fresh.expiresAt;
    }
    const controller = startCodemodeTokenRenewalLoop({
      initialExpiresAt: renewalExpiresAt,
      mint,
      write,
      onSuccess: () => {
        observability.incrementCounter({
          name: "opengeni_codemode_token_renewals_total",
          help: "Sandbox Codemode token renewal attempts by outcome.",
          labels: { outcome: "completed" },
        });
      },
      onFailure: ({ retryDelayMs, errorClass }) => {
        observability.incrementCounter({
          name: "opengeni_codemode_token_renewals_total",
          help: "Sandbox Codemode token renewal attempts by outcome.",
          labels: { outcome: "error" },
        });
        observability.warn("Sandbox Codemode token renewal failed; retry scheduled", {
          sessionId: input.sessionId,
          turnId: attempt.turnId,
          errorClass,
          retryDelayMs,
        });
      },
    });
    if (renewals.codemodeTokenRenewalClosed) {
      await controller.stop();
      return;
    }
    renewals.codemodeTokenRenewal = controller;
  };

  // A Connected Machine needs renewal, but renewal is purely worker-local:
  // starting this loop performs no control-plane or machine operation.
  if (activeSandboxBackend === "selfhosted") {
    await attachCodemodeTokenRenewal();
  }

  if (!runCredentialResolver && activeSandboxBackend !== "selfhosted") {
    sandboxState.withdrawEarlierRunCredentials = createEarlierRunCredentialWithdrawal({
      db,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      sandboxGroupId: () => sandboxState.sandboxGroupId,
      keepForRunningCommands: !withdrawEarlierCloudFiles,
      runWorkspaceMutation: runWorkspaceMutationForSandbox,
      onOutcome: (outcome) => {
        observability.incrementCounter({
          name: "opengeni_run_credential_leftover_removals_total",
          help: "Credential files an earlier turn left in a sandbox, by what the next turn did with them.",
          labels: { outcome },
        });
        if (outcome === "refused" || outcome === "check_failed") {
          observability.warn(
            "Credential files of an earlier turn could not be checked or removed",
            {
              outcome,
              sessionId: input.sessionId,
              turnId: attempt.turnId,
            },
          );
        }
      },
      commandRunner: () => {
        const fence = eventing.toolCancellationFenceRef.current;
        return fence ? fence.runSandboxCommand.bind(fence) : undefined;
      },
    });
  }

  /** Make what a renewal got, but a box did not take, the turn's credentials. */
  const adoptUnwrittenRunCredentials = (): void => {
    if (unwrittenRunCredentialMaterial === undefined) return;
    currentRunCredentialMaterial = unwrittenRunCredentialMaterial;
    unwrittenRunCredentialMaterial = undefined;
    runMcpCredentials.replace(currentRunCredentialMaterial);
  };

  const attachRunCredentialRenewal = async (
    credentialSession: RunCredentialCommandSession | undefined,
    initialMaterial: NormalizedRunCredentialMaterial | null,
    initialSandbox?: ResumedTurnSandbox,
  ): Promise<SoftSetupFailure | null> => {
    if (!runCredentialResolver) {
      if (credentialSession && !renewals.runCredentialRenewalClosed) {
        const target = runFileTargets.resolve(credentialSession, initialSandbox);
        if (!target.sandbox) {
          throw new Error("Run credential mutation has no exact sandbox lease target");
        }
        await sandboxState.withdrawEarlierRunCredentials?.(target.session, target.sandbox);
      }
      return null;
    }
    const previous = renewals.runCredentialRenewal;
    renewals.runCredentialRenewal = null;
    await previous?.stop();
    if (renewals.runCredentialRenewalClosed) return null;
    adoptUnwrittenRunCredentials();
    // Finalization clears this session's files under the published box's lease,
    // so a replacement becomes it only when it is published.
    if (!credentialSession || !runFileTargets.isBeingPrepared(credentialSession)) {
      renewals.runCredentialSession = credentialSession
        ? runFileTargets.resolve(credentialSession).session
        : null;
    }
    initialMaterial = currentRunCredentialMaterial;

    /** One mutation of the run credential files on the box they belong on now. */
    const mutateRunCredentialFiles = async (
      operation: string,
      mutation: (session: RunCredentialCommandSession) => Promise<void>,
    ): Promise<void> => {
      const target = runFileTargets.resolve(credentialSession!, initialSandbox);
      if (!target.sandbox) {
        throw new Error("Run credential mutation has no exact sandbox lease target");
      }
      await runWorkspaceMutationForSandbox(
        target.sandbox,
        operation,
        async () => await mutation(target.session),
      );
    };

    if (!initialMaterial && credentialSession) {
      await mutateRunCredentialFiles(
        "runCredentialClear",
        async (target) =>
          await clearRunCredentials(
            target,
            input.sessionId,
            eventing.toolCancellationFenceRef.current
              ? eventing.toolCancellationFenceRef.current.runSandboxCommand.bind(
                  eventing.toolCancellationFenceRef.current,
                )
              : undefined,
          ),
      );
      return null;
    }
    if (!initialMaterial) return null;
    // The first write into a box whose own disk is full (or read-only) does
    // not fail the turn: the model is told and can free space, and renewal
    // writes the files again (sandbox-setup-soft-failure.ts).
    let softFailure: SoftSetupFailure | null = null;

    const write = async (
      material: NormalizedRunCredentialMaterial | null,
      pruneOtherAttempts = false,
    ): Promise<void> => {
      throwIfTurnOperationCancelled(cancellationSignal);
      const applyMcpCredentials = runMcpCredentials.prepare(material);
      unwrittenRunCredentialMaterial = material;
      if (!material) {
        if (credentialSession)
          await mutateRunCredentialFiles(
            "runCredentialAttemptClear",
            async (target) =>
              await clearRunCredentialsForAttempt(target, {
                sessionId: input.sessionId,
                attemptId: input.attemptId,
                executionGeneration: attempt.executionGeneration,
              }),
          );
        throwIfTurnOperationCancelled(cancellationSignal);
        applyMcpCredentials();
        currentRunCredentialMaterial = material;
        unwrittenRunCredentialMaterial = undefined;
        return;
      }

      if (credentialSession) {
        const commandRunner = eventing.toolCancellationFenceRef.current
          ? eventing.toolCancellationFenceRef.current.runSandboxCommand.bind(
              eventing.toolCancellationFenceRef.current,
            )
          : undefined;
        // Files of an identity whose renewal failed (a successor's first
        // exchange, say) stay for the background commands using them while
        // they are young enough.
        const keepLiveDirectories = runCredentialResolver.keptCloudDirectories?.() ?? [];
        const failure = await writeRunCredentialFilesSoftly({
          initial: pruneOtherAttempts,
          write: async () =>
            await mutateRunCredentialFiles(
              "runCredentialMaterialization",
              async (target) =>
                await materializeRunCredentials(target, material, {
                  sessionId: input.sessionId,
                  attemptId: input.attemptId,
                  executionGeneration: attempt.executionGeneration,
                  ...(pruneOtherAttempts ? { pruneOtherAttempts: true } : {}),
                  ...(!pruneOtherAttempts ? { pruneSupersededGenerations: true } : {}),
                  ...(material.authNeeded.length > 0 &&
                  Object.keys(material.environment).length === 0 &&
                  material.files.length === 0
                    ? { prunePreviousGenerations: true }
                    : {}),
                  ...(keepLiveDirectories.length > 0
                    ? {
                        keepLiveDirectories,
                        keepLiveMinRemainingSeconds: CLOUD_IDENTITY_KEEP_MIN_REMAINING_SECONDS,
                      }
                    : {}),
                  ...(commandRunner ? { commandRunner } : {}),
                }),
            ),
          clear: async () =>
            await mutateRunCredentialFiles(
              "runCredentialClear",
              async (target) => await clearRunCredentials(target, input.sessionId, commandRunner),
            ),
        });
        if (failure) {
          softFailure = failure;
          observability.warn("Run credential files could not be written; the turn continues", {
            sessionId: input.sessionId,
            turnId: attempt.turnId,
            cause: failure.cause.kind,
          });
        }
      }
      throwIfTurnOperationCancelled(cancellationSignal);
      applyMcpCredentials();
      currentRunCredentialMaterial = material;
      unwrittenRunCredentialMaterial = undefined;
      for (const payload of runCredentialAuthNeededPayloads(material)) {
        const key = JSON.stringify(payload);
        if (renewals.publishedRunCredentialNotices.has(key)) continue;
        renewals.publishedRunCredentialNotices.add(key);
        await eventing.publish!([{ type: "credential.auth_needed", payload }], true);
      }
    };

    // Preserve the last good material even when an early refresh fails. Such
    // refreshes are renewals, not fresh provisions that degrade to empty
    // auth-needed state on a provider transport failure.
    await write(initialMaterial, true);
    if (renewals.runCredentialRenewalClosed) return softFailure;
    const controller = startRunCredentialRenewalLoop({
      initialExpiresAt: runCredentialRenewalExpiry(initialMaterial),
      resolve: async ({ scheduled }) =>
        await runCredentialResolver.resolve({
          purpose: "renewal",
          forceRefresh: true,
          scheduled,
        }),
      write: async (material) => await write(material),
      onSuccess: ({ authNeeded }) => {
        renewals.runCredentialRenewalOutcome = authNeeded ? "auth_needed" : "completed";
        observability.incrementCounter({
          name: "opengeni_run_credential_renewals_total",
          help: "Host-managed run credential renewal attempts by outcome.",
          labels: { outcome: authNeeded ? "auth_needed" : "completed" },
        });
      },
      onFailure: ({ retryDelayMs, errorClass }) => {
        renewals.runCredentialRenewalOutcome = "error";
        observability.incrementCounter({
          name: "opengeni_run_credential_renewals_total",
          help: "Host-managed run credential renewal attempts by outcome.",
          labels: { outcome: "error" },
        });
        observability.warn("Host run credential renewal failed; retry scheduled", {
          sessionId: input.sessionId,
          turnId: attempt.turnId,
          errorClass,
          retryDelayMs,
        });
      },
    });
    if (renewals.runCredentialRenewalClosed) {
      await controller.stop();
      return softFailure;
    }
    renewals.runCredentialRenewal = controller;
    const initialExpiryMs = runCredentialRenewalExpiry(initialMaterial)?.getTime() ?? null;
    if (initialExpiryMs !== null && initialExpiryMs <= Date.now() + RUN_CREDENTIAL_EXPIRY_LEAD_MS) {
      await controller.refreshNow();
      throwIfTurnOperationCancelled(cancellationSignal);
    }
    return softFailure;
  };

  if (activeSandboxBackend !== "selfhosted") {
    const commandRunner = () => {
      const fence = eventing.toolCancellationFenceRef.current;
      return fence ? { commandRunner: fence.runSandboxCommand.bind(fence) } : {};
    };
    sandboxState.runFilesFollowSession = runFileTargets.published;
    // The mint whose bindings the replacement was given.
    let writtenGitCredentials: MintedRunGitCredentials | undefined;
    sandboxState.rewriteRunFilesOnReplacement = createReplacedSandboxRunFiles({
      targets: runFileTargets,
      renewals,
      sandboxState,
      throwIfCancelled: () => throwIfTurnOperationCancelled(cancellationSignal),
      git: {
        stop: stopGitCredentialRenewal,
        write: async (box, sandbox) => {
          const minted = await runGitCredentialsMint?.catch(() => undefined);
          writtenGitCredentials = latestGitCredentials;
          const base = latestGitCredentials ?? minted ?? initialGitCredentials;
          const current = base && {
            ...base,
            bindings: base.bindings.map(
              (binding) => renewedGitBindings.get(heldGitBindingKey(binding)) ?? binding,
            ),
          };
          await runWorkspaceMutationForSandbox(
            sandbox,
            "gitCredentialRenewal",
            async () =>
              await refreshGitCredentialBindingTokenFiles(box, current?.bindings ?? [], {
                gitSessionKey: gitSessionKey(input.sessionId),
                replaceChatTokens: true,
                ...commandRunner(),
              }),
          );
          await attachGitCredentialRenewal(box, current, sandbox, { written: true });
        },
        isCurrent: () => writtenGitCredentials === latestGitCredentials,
      },
      codemode: {
        write: async (box, sandbox) => {
          const seed = await prepareCodemodeTokenSeed();
          if (!seed) return;
          await writeCodemodeTokenFile(box, sandbox, seed.token);
          await attachCodemodeTokenRenewal(box, seed, sandbox);
        },
        detach: async () => await attachCodemodeTokenRenewal(undefined, codemodeTokenState),
      },
      // Without credentials the files the image held are gone already.
      runCredentials: runCredentialResolver
        ? {
            write: async (box, sandbox) => {
              // Stopped first, so a renewal that ends now counts as well.
              await renewals.runCredentialRenewal?.stop();
              adoptUnwrittenRunCredentials();
              if (currentRunCredentialMaterial) {
                await runWorkspaceMutationForSandbox(
                  sandbox,
                  "runCredentialClear",
                  async () =>
                    await clearRunCredentials(box, input.sessionId, commandRunner().commandRunner),
                );
              }
              const failure = await attachRunCredentialRenewal(
                box,
                currentRunCredentialMaterial,
                sandbox,
              );
              if (failure) {
                throw new Error("The replaced sandbox could not hold this turn's files", {
                  cause: failure,
                });
              }
            },
            detach: async () => {
              await attachRunCredentialRenewal(undefined, currentRunCredentialMaterial);
            },
            clear: async (box, sandbox) => {
              let started = false;
              const clearAttempt = async (): Promise<void> => {
                started = true;
                await clearRunCredentialsForAttempt(box, {
                  sessionId: input.sessionId,
                  attemptId: input.attemptId,
                  executionGeneration: attempt.executionGeneration,
                  boxDeadlineSeconds: REPLACED_SANDBOX_CLEAR_DEADLINE_SECONDS,
                });
              };
              try {
                await runWorkspaceMutationForSandbox(
                  sandbox,
                  "runCredentialAttemptClear",
                  clearAttempt,
                ).catch(async (error: unknown) => {
                  if (started) throw error;
                  // A turn that has ended is refused every workspace write.
                  // This removes only its own attempt's files, so it is safe
                  // beside a successor and runs under a signal of its own.
                  await withModalCommandStartSignal(
                    AbortSignal.timeout(REPLACED_SANDBOX_CLEAR_DEADLINE_SECONDS * 1_000),
                    clearAttempt,
                  );
                });
              } catch (error) {
                observability.warn("run credential cleanup on a replaced sandbox failed", {
                  "opengeni.session_id": input.sessionId,
                  "opengeni.attempt_id": input.attemptId,
                  "error.type": error instanceof Error ? error.name : "unknown",
                });
              }
            },
          }
        : null,
    });
  }

  // Remote MCP-only turns may never establish a sandbox. Start the same
  // single-flight, finalization-owned loop before transport discovery; attaching
  // a sandbox later replaces its writer, not its credential authority.
  if (initialRunCredentialMaterial) {
    await attachRunCredentialRenewal(undefined, initialRunCredentialMaterial);
  }

  return {
    runMcpCredentials,
    runCredentialResolver,
    establishPolicy,
    initialRunCredentialMaterial,
    runCredentialsNote,
    authorizeGitHubTokenMint,
    gitCredentialAuthority,
    codemodeAuthority,
    sandboxArtifactRuntime,
    sandboxEnvironment,
    sandboxGitToken,
    sandboxGitTokens,
    sandboxGitTokenExpiresAt,
    sandboxGitCredentialBindings,
    sandboxCodemodeToken,
    sandboxCodemodeTokenExpiresAt,
    sandboxCodemodeTokenFile,
    transientExecEnvironment,
    initialGitCredentials,
    startRunGitCredentialsMint,
    stopGitCredentialRenewal,
    attachGitCredentialRenewal,
    mintGitCredentialsForAttachedRepository,
    prepareCodemodeTokenSeed,
    attachCodemodeTokenRenewal,
    attachRunCredentialRenewal,
  };
}

/**
 * A repository that had a real route earlier in this attempt keeps it when a
 * new mint closes it: the box may already use that route, and the broker
 * refuses it for as long as the person's access is gone.
 */
function withEarlierGitRoutes(
  binding: MintedRunGitCredentials["bindings"][number],
  earlier: MintedRunGitCredentials["bindings"][number] | undefined,
): MintedRunGitCredentials["bindings"][number] {
  if (!binding.closed || !binding.transport || !earlier?.transport) return binding;
  const earlierClosed = new Set(earlier.closed?.repositoryUris);
  const earlierRoutes = new Map(
    earlier.transport.repositories
      .filter((route) => !earlierClosed.has(route.repositoryUri))
      .map((route) => [route.repositoryUri, route]),
  );
  const closedUris = new Set(binding.closed.repositoryUris);
  const stillClosed = binding.closed.repositoryUris.filter((uri) => !earlierRoutes.has(uri));
  const { closed, ...rest } = binding;
  return {
    ...rest,
    transport: {
      ...binding.transport,
      repositories: binding.transport.repositories.map((route) =>
        closedUris.has(route.repositoryUri)
          ? (earlierRoutes.get(route.repositoryUri) ?? route)
          : route,
      ),
    },
    ...(stillClosed.length > 0 ? { closed: { ...closed, repositoryUris: stillClosed } } : {}),
  };
}
