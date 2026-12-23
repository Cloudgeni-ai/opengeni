// @opengeni/runtime/sandbox — the agent-loop-free sandbox leaf.
//
// This module is the load-bearing pre-req for the API-direct control plane
// (docs/connected-machines.md). It exposes the sandbox client factory plus
// the resume / recovery-envelope helpers that the API needs to touch a box by
// id (resume-by-id, file/exec/port ops) WITHOUT importing the @openai/agents
// agent-loop graph.
//
// IMPORT DISCIPLINE (enforced by packages/runtime/test/sandbox-leaf-no-agent-loop.test.ts):
//   - ALLOWED: the per-provider sandbox SDK build imports
//       `@openai/agents/sandbox`, `@openai/agents/sandbox/local`,
//       `@openai/agents-extensions/sandbox/modal`
//     and the workspace `@opengeni/config` / `@opengeni/contracts` packages.
//   - FORBIDDEN: the agent-loop entrypoints — the bare `@openai/agents`,
//       `@openai/agents-extensions`, or `@openai/agents-core` roots, and the
//       loop symbols (`Agent`, `run`, `Runner`, `RunState`).
// The barrel `packages/runtime/src/index.ts` re-exports everything here via
// `export * from "./sandbox"`, so existing consumers (apps/worker) are
// unchanged.

export type {
  ProviderCommandPersistence,
  ProviderCommandSession,
} from "./provider-command-session";
export {
  ProviderCommandStartOutcomeUnknownError,
  ProviderCommandInputOutcomeUnknownError,
  ProviderCommandObservationUnavailableError,
  isProviderCommandObservationUnavailableError,
} from "./provider-command-session";
export type {
  StoredWorkspaceArchive,
  WorkspaceArchiveSpool,
  VerifiedHostWorkspaceArchive,
} from "./archive-spool";
export {
  sweepOrphanedHostArchiveTemporaryDirectoriesOnce,
  workspaceArchiveDownloadTemporaryDirectory,
} from "./host-archive-temporary";
export type { DockerHostWorkspaceRelease } from "./providers/docker-workspace-drain";
export { reduceModalRawOutputPage } from "./providers/modal-command-raw-page";
export {
  isInSandboxSupervisedProcess,
  SUPERVISED_STOP_KILL_AFTER_SECONDS,
} from "./durable-shell-process";
export type {
  ModalRawOutputPage,
  ModalRawOutputStreams,
  ModalRawOutputExit,
} from "./providers/modal-command-raw-page";
export {
  captureWorkspaceArchiveForStorage,
  disposeWorkspaceArchive,
  findRebuildableWorkspacePaths,
  workspaceCaptureStillRunning,
  probeRemoteWorkspaceSize,
  WORKSPACE_SIZE_PROBE_TIMEOUT_SECONDS,
  REBUILDABLE_WORKSPACE_DIRECTORY_NAMES,
  workspaceArchiveObjectRestoresFromSpool,
  workspaceSizeFromArchiveDescriptor,
  type RebuildableWorkspacePaths,
  type WorkspaceSizeProbe,
  type VerifiedWorkspaceArchivePayload,
} from "./workspace-archive";
export {
  WorkspaceTarStreamValidator,
  workspaceTarStreamSession,
  type WorkspaceTarStreamSession,
} from "./workspace-tar-stream";
export {
  currentSandboxOperationPurpose,
  instrumentSandboxClientSessionOperations,
  instrumentSandboxSessionOperations,
  SANDBOX_OPERATION_PURPOSES,
  sandboxHookOperationPurpose,
  withSandboxOperationPurpose,
  type SandboxOperationPurpose,
  type SandboxSetupOperationObservation,
} from "./operation-purpose";
// Re-export the config-owned environment/port helpers from the leaf so the
// API-direct control plane can pull its full sandbox-construction surface from
// a single agent-loop-free entrypoint. They physically live in @opengeni/config
// (moving them into runtime would create a config→runtime cycle — ledger CR8).
export { collectSandboxEnvironment, parseExposedPorts } from "@opengeni/config";
export {
  SandboxMaterializationVerificationError,
  materializationVerificationDiagnostic,
  type MaterializationFailureReason,
  type MaterializationVerificationDiagnostic,
} from "./materialization-verification-error";
export { sendCommandInput, type CommandInputSession } from "./command-input";
export { OpStreamExecClient } from "./selfhosted/op-stream";
export { type OpStreamOutputFrame } from "./selfhosted/op-stream/types";
export {
  replayConnectedCommandOutput,
  connectedCommandExitProof,
  connectedCommandFailureReason,
  connectedCommandReplayDeadline,
  ConnectedCommandCollectionError,
  type ConnectedCommandCollectionFailure,
} from "./selfhosted/terminal-replay";
// The provider registry surface — the descriptor table self-test, the per-
// provider registrations, selection + capability negotiation, and the typed
// construction errors. All agent-loop-free, so the API-direct control plane
// imports them from this one leaf.
export {
  CAPABILITY_DESCRIPTORS,
  DESKTOP_STREAM_PORT,
  assertDescriptorRegistryInvariants,
  type CapabilityDescriptor,
} from "./capabilities";
export {
  SANDBOX_BACKEND_NOT_SERVED_CODE,
  SandboxBackendNotServedError,
  SandboxConfigError,
  SandboxCreateNotAdmittedError,
  SandboxExactResumeInstanceUnavailableError,
  SandboxExactResumeReplacedError,
  SandboxProviderContinuityUnavailableError,
  SandboxProviderUnavailableError,
  SandboxProviderWorkspaceAbsentError,
  SandboxResumeIdentityMismatchError,
  SandboxResumeIdentityUnavailableError,
  SandboxResumeStateUnavailableError,
} from "./errors";
export {
  PROVIDER_REGISTRY,
  assertProviderRegistryInvariants,
  buildImmutableProviderImage,
  isProviderApiThrottleError,
  prepareProviderForTeardownAfterCapture,
  providerSupportsImmutableImageBuild,
  renewSandboxProviderExpiration,
  providerWorkspaceCapturePolicy,
  providerWorkspaceCaptureIsPointInTime,
  providerDrainCaptureIsPointInTime,
  type ProviderRegistration,
  type ProviderConstructionContext,
  type ProviderExactResumeMode,
  type ProviderImmutableImageBuildInput,
  type ProviderImmutableImageBuildResult,
  type ProviderExpirationRenewalInput,
  type ProviderWorkspaceCapturePolicy,
  type ProviderWorkspaceCaptureTakeover,
} from "./providers";
export {
  classifyProviderSandboxFailure,
  isProviderSandboxGoneDuringRoutedOperation,
  isProviderSandboxNotFoundError,
  isProviderSandboxTransientError,
  type ProviderSandboxFailure,
  type ProviderSandboxFailureKind,
} from "./provider-errors";
export {
  isSandboxProviderCapacityError,
  isSandboxProviderError,
  loadE2BServiceBusyError,
} from "./provider-capacity";
export {
  WORKSPACE_ARCHIVE_DESCRIPTOR_VERSION,
  captureVerifiedWorkspaceArchive,
  decodeNativeSnapshotRef,
  encodeNativeSnapshotRef,
  describeLegacyNativeSnapshotArchive,
  describeNativeSnapshotArchive,
  fingerprintSandboxWorkspace,
  inlineWorkspaceArchiveForRestore,
  parseWorkspaceArchiveDescriptor,
  readVerifiedWorkspaceArchive,
  verifyRestoredWorkspace,
  type NativeSnapshotDescriptor,
  type NativeSnapshotProvider,
  type NativeSnapshotRef,
  type TarWorkspaceArchiveDescriptor,
  type VerifiedWorkspaceArchive,
  type WorkspaceArchiveDescriptor,
  type WorkspaceTreeFingerprint,
} from "./workspace-archive";
export {
  WorkspaceArchiveIntegrityError,
  type WorkspaceArchiveIntegrityCode,
} from "./workspace-archive-integrity";
export {
  ToolCallCommandNotStartedError,
  toolCallCommandNotStartedCallIds,
  withCommandNotStartedCallProof,
} from "./tool-call-command-not-started";
export { ensureModalRegistryImage } from "./providers/modal/registry-images";
export {
  deleteModalCheckpointSnapshot,
  MODAL_CHECKPOINT_BINDING_FENCED_MESSAGE,
  ModalCheckpointBindingFencedError,
  modalSessionMatchesCheckpointProviderBinding,
  resolveModalCheckpointProviderBinding,
  resolveModalCheckpointProviderBindingForLiveSandbox,
  resolveModalCheckpointProviderBindingForSession,
} from "./providers/modal/checkpoint-binding";
export {
  inspectModalSandboxLifecycle,
  findModalProviderCreateReceipt,
  terminateModalSandboxById,
} from "./providers/modal/lifecycle";
export {
  isModalTaskExecStartPreDispatchUnavailableError,
  isModalCommandStartOutcomeUnknownError,
} from "./providers/modal/exec-errors";
export {
  modalSandboxAttributionEnvironment,
  modalSandboxAttributionTags,
  tagModalSandbox,
  type ModalSandboxAttribution,
} from "./providers/modal/attribution";
export { resolveModalTurnProviderBinding } from "./providers/modal/turn-binding";
export {
  modalAppHasRunningSandboxes,
  sweepModalOrphanSandboxes,
  type LiveModalSandboxLeaseAttribution,
  type ModalOrphanSweepResult,
  type ModalOrphanSweepTermination,
  type RevalidateModalOrphanTermination,
} from "./providers/modal/orphan-sweep";
export { type ModalModuleLoader } from "./providers/modal/module";
export { type ModalCheckpointProviderBinding } from "@opengeni/contracts";
export {
  getModalCommandStartInvocation,
  withModalCommandStartSignal,
  type ModalCommandStartInvocation,
} from "./providers/modal-command-start-errors";
// Pure correlation only: these passive exports grant no dispatch authority.
export {
  compileNativeFreshCreate,
  describeNativeFreshCreate,
  type NativeFreshCreateSpec,
  type NativeFreshCreatePreparation,
  type NativeFreshCreateCompilation,
} from "./providers/modal-native-create-preparation";
export {
  isRetiredSandboxBackendError,
  RetiredSandboxBackendError,
  RetiredSandboxClient,
} from "./providers/retired";
export {
  selectBackend,
  sdkBackendIdForSandboxBackend,
  sandboxBackendForSdkBackendId,
  backendSupportsOs,
  desktopCapableBackend,
  negotiateCapabilities,
  type NegotiationContext,
} from "./select";
// Scoped data-plane stream-token mint/verify (P3.1). Agent-loop-free; the API
// pulls these from this leaf to authorize the desktop pixel plane.
export {
  STREAM_TOKEN_DEFAULT_TTL_SECONDS,
  mintStreamToken,
  verifyStreamToken,
  StreamTokenPayload,
  type MintStreamTokenInput,
  type StreamTokenPayloadType,
} from "./stream-token";
// The Channel-B desktop display-stack launcher (P4.1). Exec-launched,
// flock-idempotent; the worker (per-turn) and the API (per viewer op) both drive
// it from this leaf to bring up Xvfb -> XFCE -> x11vnc -viewonly -> websockify:6080.
export {
  STREAM_PORT,
  DISPLAY_STACK_TIMEOUT_MS,
  DEFAULT_DESKTOP_GEOMETRY,
  DisplayStackError,
  DisplayStackUnsupportedError,
  buildDisplayStackScript,
  ensureDisplayStack,
  tearDownDisplayStack,
  type DesktopGeometry,
  type DisplayStackCallerKind,
  type DisplayStackClassification,
  type DisplayStackTelemetryContext,
  type DisplayStackTelemetryEvent,
  type DisplayStackTelemetryStatus,
  type EnsureDisplayStackOptions,
  type EnsureDisplayStackResult,
} from "./display-stack";
export {
  sandboxCommandExitCode,
  sandboxCommandOutput,
  sandboxCommandStdout,
  sandboxCommandStillRunning,
} from "./command-result";
export { createTurnToolCancellationController } from "./turn-tool-cancellation";
export { TurnSandboxCommandCancelledError } from "./turn-tool-cancellation/types";
export type {
  TurnSandboxCommandArgs,
  TurnSandboxCommandSession,
  TurnToolCancellationController,
  TurnToolCancellationFence,
} from "./turn-tool-cancellation/types";
// The Channel-B REAL PTY terminal-server launcher (P5.t). Exec-launched,
// flock-idempotent twin of ensureDisplayStack; brings up ttyd PTY-over-websocket
// (bash -l per ws client) on 7681 over the SAME tunnel the desktop noVNC uses.
export {
  TERMINAL_STREAM_PORT,
  TERMINAL_SERVER_TIMEOUT_MS,
  TerminalServerError,
  TerminalServerUnsupportedError,
  buildTerminalServerScript,
  ensureTerminalServer,
  tearDownTerminalServer,
  type EnsureTerminalServerOptions,
  type EnsureTerminalServerResult,
} from "./terminal-server";
export {
  BROWSER_CONTROL_PORT,
  BROWSER_CONTROL_SERVER_TIMEOUT_MS,
  BrowserControlServerError,
  BrowserControlServerUnsupportedError,
  buildBrowserControlServerScript,
  ensureBrowserControlServer,
  tearDownBrowserControlServer,
  type EnsureBrowserControlServerOptions,
  type EnsureBrowserControlServerResult,
} from "./browser-control-server";
export { BROWSER_CONTROL_ADMIN_TOKEN_FILE } from "./browser-control-client/constants";
export {
  BrowserControlActionDeadlineError,
  BrowserControlDeadlineError,
  BrowserControlProtocolError,
  BrowserControlRequestError,
  BrowserControlTransportError,
  BrowserControlUnsupportedError,
  ComputerFrameEvidenceMismatchError,
  isMissingBrowserControllerSession,
} from "./browser-control-client/errors";
export { BrowserControlClient, provisionBrowserControlClient } from "./browser-control-client";
export { BrowserControlSessionClient } from "./browser-control-client/browser-session";
export {
  decodeComputerControlFrameMetadataHeader,
  validateComputerControlFrameEvidence,
} from "./browser-control-client/frames";
export {
  type BrowserControlPlacementSession,
  type BrowserControlScreenshotOptions,
  type BrowserControlFrame,
  type BrowserStateDownloadGrant,
  type BrowserStateUploadGrant,
  type BrowserViewGrant,
  type CapturePlacementBrowserStateInput,
  type CreatePlacementBrowserSessionInput,
  type PlacementBrowserSession,
  type PlacementBrowserSessionReference,
  type PlacementBrowserNetworkRoute,
  type PlacementBrowserTransport,
  type PlacementBrowserStateCaptureReceipt,
  type PlacementBrowserWorkingCopyAdoption,
  type PlacementBrowserWorkingCopyAuthority,
  type PlacementBrowserWorkingCopyInspection,
  type PlacementBrowserWorkingCopyRefusal,
  type ComputerControlFrame,
  type ComputerControlFrameMetadata,
  type ComputerFrameEvidenceMismatchReason,
  type ControllerRequestTracker,
  type ExpectedComputerFrameEvidence,
  type ProvisionBrowserControlClientInput,
  type ProvisionBrowserControlClientResult,
  type RestorePlacementBrowserStateInput,
} from "./browser-control-client/types";
export { type BrowserFrameHealthValue } from "./browser-control-client/schemas";
// Host-owned rotating run credentials. Material lives outside the persisted
// workspace/manifest and is activated atomically per session generation.
export {
  RunCredentialValidationError,
  RUN_CREDENTIAL_FILES_DIRECTORY,
  RUN_CREDENTIAL_EXPIRY_FILE,
  normalizeRunCredentialsResolution,
  runCredentialRoot,
  runCredentialPointerFile,
  materializeRunCredentials,
  materializeBackgroundRunCredentials,
  renewableRunCredentialMaterial,
  clearRunCredentials,
  clearRunCredentialsForAttempt,
  withRunCredentialEnvironment,
  withRunCredentialsSession,
  withRunCredentialsClient,
  type RunCredentialExpectedScope,
  type NormalizedRunCredentialMaterial,
  type RunCredentialCommandSession,
  type RunCredentialCommandRunner,
  type RunCredentialSessionReady,
  type MaterializeRunCredentialsOptions,
  type RunCredentialKeptDirectory,
} from "./run-credentials";
// Secret references delivered at the physical exec boundary (W1). Values ride
// an in-memory carry to the provider call; recorders keep references.
export {
  SECRET_ENV_TOTAL_MAX_BYTES,
  SECRET_ENV_VALUE_MAX_BYTES,
  SECRET_FILE_ROOT,
  clearSecretFilesCommand,
  prepareSecretExec,
  prepareSecretStdin,
  resolveSecretImagePath,
  resolveSecretLiteralText,
  resolveSecretPatchText,
  runWithSecretCarry,
  secretExecCarryFor,
  secretFilePath,
  secretScopeFor,
  type SecretCarry,
  type SecretExecCarry,
  type SecretStdinCarry,
} from "./secret-delivery";
// Secret leak guard: no git commit or push of a value Opengeni delivered.
export {
  SecretLeakGuard,
  SecretLedgerKey,
  gitLeakPlan,
  secretLedgerKeyFor,
  secretLeakMessage,
  type SecretLeak,
  type SecretLeakGuardRunner,
  type SecretLedgerWriter,
} from "./secret-leak-guard";
// Credential profiles: per-command environment variables resolved from secret
// references at the same exec boundary (docs/secrets.md).
export {
  CREDENTIAL_PROFILE_GIT_HELPER,
  CREDENTIAL_PROFILE_GIT_TOKEN_VARIABLE,
  createCredentialEnvironment,
  credentialProfileGitHelperEnvironment,
  credentialProfileNoteText,
  withCredentialProfileNotes,
  type CreateCredentialEnvironmentInput,
  type CredentialEnvironment,
  type CredentialEnvironmentResult,
} from "./credential-profile-delivery";
export { mergeGitConfigEnvironment } from "./git-config-environment";
export {
  GITHUB_GATEWAY_REQUEST_ENV,
  githubGatewayRequestEnvironment,
  takeGitHubGatewayRequest,
  type GitHubGatewayRequest,
} from "./selfhosted/github-gateway";
// Attempt-specific Codemode token routing. The manifest retains one stable
// legacy pointer for warm-box env parity; every command selects the hashed
// token file of the turn attempt that started it, off-manifest.
export {
  CodemodeTokenPathError,
  NO_CODEMODE_TOKEN_FILE,
  codemodeTokenFileForAttempt,
  codemodeTokenFileFromEnvironment,
  withCodemodeTokenEnvironment,
  withCodemodeTokenSession,
  withCodemodeTokenClient,
  type CodemodeTokenOwner,
} from "./codemode-token";
// The Azure CLI sign-in of the `azure` preparation profile lives outside the
// workspace; the agent's commands select it off-manifest.
export {
  SANDBOX_AZURE_CLI_CONFIG_DIR,
  azureCliConfigEnvironmentLine,
  azureCliLoginCommand,
  withAzureCliConfigClient,
  withAzureCliConfigEnvironment,
  withAzureCliConfigSession,
} from "./azure-cli-config";
// Platform credential files (Git tokens, Codemode bearer) live outside the
// workspace; commands on older boxes select that directory off-manifest.
export {
  SANDBOX_PLATFORM_CREDENTIALS_DIR,
  platformCredentialSelectionLine,
} from "./platform-credentials";
// Per-chat Git credential directories on a shared box: every chat's commands
// select their own broker pass, routes, helper and provider CLI selection.
export {
  GIT_SESSION_CONFIG_LINES,
  gitSessionDirectoryExport,
  gitSessionEnvironmentLines,
  gitSessionKey,
  withGitSessionClient,
  withGitSessionEnvironment,
  withGitSessionSession,
} from "./git-session";
// Exact-attempt Codemode authority. Shared by ordinary turn execution and
// one-off Connected Machine execution so neither surface can drift into a
// second token shape or lifetime.
export {
  CODEMODE_TOKEN_TTL_SECONDS,
  mintSandboxCodemodeToken,
  type CodemodeAuthorityScope,
  type SandboxCodemodeAuthority,
  type MintedSandboxCodemodeToken,
} from "./codemode-authority";
// The Channel-B pixel DATA PLANE (P4.2). Resolves the provider's scoped tunnel
// for port 6080 (client → provider-tunnel direct), assembles the WS URL, and
// mints the scoped stream token. Called API-direct on the resumed handle.
export {
  exposeStreamPort,
  buildStreamUrl,
  exposedPortAllowsHostFetch,
  exposedPortEndpointFromUrl,
  joinExposedPortPath,
  StreamPortUnavailableError,
  type ExposedPortEndpoint,
  type ExposeStreamPortInput,
  type ExposeStreamPortResult,
} from "./stream-port";
// P4.3 recording loop — plain functions over a live session handle (no agent
// loop); finalize uploads box -> object storage without buffering in the worker.
export {
  startRecording,
  stopRecording,
  inspectRecordingArtifact,
  uploadRecordingArtifact,
  deleteRecordingArtifacts,
  recordingStorageKey,
  contentTypeForCodec,
  extForCodec,
  RecordingUnavailableError,
  RecordingError,
  type RecordingCodec,
  type RecordingContentType,
  type StartRecordingInput,
  type RecordingProcess,
  type RecordingArtifactMetadata,
} from "./recording";
// P4.4 Channel-A structured services — the provider-agnostic SandboxChannelAService
// (FileSystem + Git + Terminal) over a live, resumed-by-id session handle. The
// API constructs one per request around the box it just resumed; no ownership.
// Agent-loop-free, so the API-direct control plane imports it from this leaf.
export { SynchronousCommandOutcomeUnknownError } from "./errors";
export { SandboxChannelAService } from "./channel-a";
export {
  parseExecBannerSessionId,
  parseExecBannerExitCode,
  isExecSessionLostBanner,
} from "./exec-banner";
export { type PrivateGitIndexReport, type PrivateGitIndexSkipReason } from "./git-capture-reads";
export {
  WORKSPACE_TRANSFER_DEADLINE_MARGIN_MS,
  WORKSPACE_TRANSFER_LOST_MESSAGE,
  WORKSPACE_TRANSFER_CONNECT_TIMEOUT_SECONDS,
  workspaceTransferStalledMessage,
  workspaceTransferUnreachableMessage,
} from "./channel-a/transfer-messages";
export {
  WORKSPACE_TRANSFER_STALL_SECONDS,
  workspaceFileChangedMessage,
} from "./channel-a/transfer-scripts";
export {
  WorkspaceTransferGoneError,
  ChannelAPartialMutationError,
  ChannelAValidationError,
  ChannelASymlinkPathError,
  ChannelAUnavailableError,
  ChannelAConflictError,
  ChannelAFileSystemRouteChangedError,
  ChannelANotFoundError,
  ChannelAUnsupportedError,
} from "./channel-a/errors";
export { stripExecBanner } from "./channel-a/framing";
export { assertSafeRelPath } from "./channel-a/workspace-paths";
export {
  parsePorcelainV2,
  parseNumstatZ,
  parseUnifiedPatch,
  type NumstatEntry,
} from "./channel-a/git-parsing";
export {
  REPOSITORY_DISCOVERY_LIMIT,
  type RepositoryDiscoveryDegradedReason,
  type RepositoryDiscoveryResult,
  type HostPressure,
  type GitCaptureReadOptions,
  type PrivateGitIndex,
  type GitCaptureStatusResult,
} from "./channel-a/git-types";
export {
  CODE_SEARCH_RG_MAX_BYTES,
  validateCodeSearchRipgrepArgs,
  type CodeSearchRipgrepOutcome,
} from "./channel-a/code-search";
export { MAC_HOME_FILES_DIRS, MAC_HOME_PRIVACY_GUARDED_DIRS } from "./channel-a/mac-home";
export {
  type ChannelASession,
  type ChannelAExecArgs,
  type ChannelAExecResult,
  type ChannelAEmitter,
  type SandboxChannelAServiceOptions,
  type SandboxFilePathOptions,
  type SandboxFilePathScope,
  type WorkspaceTransferRunning,
  type WorkspaceFileImportOptions,
  type WorkspaceFileImportStep,
  type WorkspaceFileExportStep,
  type WorkspaceFileDigestStep,
  type FsWriteFilesRequest,
  type FsWriteFilesResponse,
} from "./channel-a/types";
// Settling an internal file transfer job once its process is gone: the
// reconciler sweeps the box and records any import's result from its receipt.
export {
  WORKSPACE_TRANSFER_RECEIPT_MARKER,
  parseWorkspaceTransferReceipt,
  parseWorkspaceTransferReceipts,
  workspaceDestinationPathSha256,
  workspaceTransferDirectory,
  workspaceTransferRemoveScript,
  workspaceTransferSettleScript,
  type WorkspaceTransferReceipt,
} from "./workspace-transfer-job";
// The selfhosted (bring-your-own-compute) control surface (M3). The NATS-backed
// `SelfhostedSession` presents the SAME structural exec/fs/git surface as Modal
// over a `ControlRpc` seam (request/reply on the exact claimed process subject, encoded via
// `@opengeni/agent-proto`). agent-offline is NEVER a NotFound — the lease never
// cold-creates a rival for a user's real machine. The real NATS transport +
// Accounts land in M4 behind the SAME `ControlRpc`.
export {
  type ControlRpc,
  NatsControlRpc,
  SelfhostedControlError,
  agentErrorToControlError,
  parseAgentRpcSubject,
  subjectFor,
  offlineControlResponse,
  timeoutControlResponse,
  offlineAgentError,
  timeoutAgentError,
  drainingExhaustedError,
  payloadTooLargeMessage,
  drainingMessage,
  execDeadlineHint,
  NEVER_SENT_DETAIL_KEY,
  CONNECTION_REPLACED_DETAIL_KEY,
  AGENT_UNANSWERED_DETAIL_KEY,
  AGENT_UNRESPONSIVE_DETAIL_KEY,
  AGENT_UNRESPONSIVE_MACHINE_DETAIL_KEY,
  AGENT_UNRESPONSIVE_RECOVERY_DETAIL_KEY,
  type UnresponsiveAgentRecovery,
  agentNotAnsweredReason,
  isAgentNotAnswered,
  requestWithoutWaking,
  withoutWaking,
  type NoWakeReply,
  connectionReplacedAgentError,
  type NatsRequestConnection,
  type SelfhostedUnavailableReason,
} from "./selfhosted/control-rpc";
export {
  PROCESS_START_FAILURE_MARKER,
  isMachineProcessStartFailureMessage,
  isProcessStartFailureMessage,
  sanitizeProcessStartFailureMessage,
  MISSING_SHELL_NOTE,
  processStartFailureMachineNote,
} from "./selfhosted/process-start-failure";
export {
  isModalShellStartFailureMessage,
  sanitizeModalShellStartFailureMessage,
} from "./providers/modal-process-start";
export {
  AGENT_LINK_LOST_HEADER,
  AGENT_UNANSWERED_HEADER,
  ANSWER_IF_FULL_HEADER,
  NO_WAKE_HEADER,
} from "./selfhosted/control-replay";
// The transport-agnostic per-op observation seam (out-of-band telemetry — metrics
// + machine.* events; the op-engine's op-stream client emits through this too).
export type { SelfhostedOpObserver, SelfhostedOpObservation } from "./selfhosted/op-observer";
// The four-field in-band fault renderer (the failure-visibility doctrine).
export {
  selfhostedFaultClass,
  SELFHOSTED_INFRASTRUCTURE_FAULT_CLASSES,
  renderSelfhostedFault,
  CONNECTED_MACHINE_OFFLINE_DURING_COMMAND_NOTICE,
  CONNECTED_MACHINE_AGENT_RECONNECTED_DURING_COMMAND_NOTICE,
  type SelfhostedFaultContext,
  FAULT_FIELD_WHAT_HAPPENED,
  FAULT_FIELD_WHICH_LAYER,
  FAULT_FIELD_WHAT_PRESERVED,
  FAULT_FIELD_WHAT_TO_TRY,
} from "./selfhosted/fault-rendering";
// The selfhosted control-op retry policy (the pure decision + the injected clock).
export {
  decideSelfhostedRetry,
  selfhostedRetryBackoffMs,
  defaultSelfhostedRetryClock,
  SELFHOSTED_IDEMPOTENT_READONLY_OPS,
  SELFHOSTED_DRAINING_MAX_RETRIES,
  SELFHOSTED_EXEC_DRAINING_MAX_RETRIES,
  SELFHOSTED_AGENT_UPDATE_DRAIN_REASON,
  SELFHOSTED_UPDATE_DRAINING_MAX_RETRIES,
  SELFHOSTED_TIMEOUT_MAX_RETRIES,
  SELFHOSTED_NEVER_SENT_MAX_RETRIES,
  SELFHOSTED_RETRY_BACKOFF_BASE_MS,
  SELFHOSTED_RETRY_BACKOFF_FACTOR,
  SELFHOSTED_RETRY_BACKOFF_CAP_MS,
  type SelfhostedRetryClock,
  type SelfhostedRetryDecision,
} from "./selfhosted/retry-policy";
export { SelfhostedSession } from "./selfhosted/session";
export {
  SelfhostedWorkspaceRootChangedError,
  SELFHOSTED_RELAY_STREAM_PATH,
  type SelfhostedSessionState,
  type SelfhostedSessionDeps,
  type SelfhostedOperationResourcePolicy,
  type SelfhostedOperationAdmission,
  type SelfhostedRelayConfig,
  type SelfhostedExecArgs,
  type SelfhostedExecResult,
  type SelfhostedEditor,
  type SelfhostedOpStreamDeps,
} from "./selfhosted/session/types";
export {
  SelfhostedSandboxClient,
  buildSelfhostedBackendSession,
  type SelfhostedSessionBuild,
} from "./selfhosted/session/client";
export { setSelfhostedApplyDiff, type SelfhostedApplyDiff } from "./selfhosted/session/apply-diff";
export {
  SELFHOSTED_DEFAULT_TIMEOUT_MS,
  type SelfhostedImageOutput,
} from "./selfhosted/session/constants";
export {
  connectedMachinePathWithinRoot,
  connectedMachineWorkspaceRootsEqual,
  isConnectedMachineAbsolutePath,
  isUnusableConnectedMachineWorkspace,
  isWindowsConnectedMachinePath,
  normalizeConnectedMachineWorkspaceRoot,
  relativeConnectedMachinePath,
  resolveConnectedMachinePath,
  resolveConnectedMachineWorkspaceRoot,
  type ConnectedMachineOs,
} from "./selfhosted/workspace-path";
export type { SelfhostedConnectionBinding } from "./routing/backend-resolver";
// Opengeni compute: managed microVM sandboxes whose provider session is the
// Connected Machine agent inside the box (docs/compute-backend.md).
export {
  ComputeControlClient,
  ComputeControlError,
  isComputeSandboxNotFound,
  isComputeTemplateGone,
  markComputeRefusedSize,
  type ComputeCreateRequest,
  type ComputeSandboxView,
  type ComputeTemplateView,
  type ComputeWokenView,
} from "./compute/control";
export {
  buildComputeEnvironmentTemplate,
  computeEnvironmentTemplateName,
  computeSourceImage,
  deleteComputeTemplate,
  resolveComputeProviderBinding,
  type ComputeProviderBinding,
} from "./providers/compute";
export {
  getComputeAgentPlane,
  setComputeAgentPlane,
  usesAgentTransport,
  type ComputeAgentConnection,
  type ComputeAgentPlane,
} from "./compute/plane";
export {
  COMPUTE_WORKSPACE_ROOT,
  ComputeSandboxClient,
  ComputeSandboxSession,
  ComputeWakeGate,
  ComputeWakingControlRpc,
  computeSandboxSizeOf,
  deleteComputeBox,
  wakeComputeSandboxOnNoResponders,
  type ComputeCreateIdentity,
  type ComputeCreateShape,
  type ComputeSessionState,
  type ComputeTurnDeps,
  type UnresponsiveComputeMachine,
  UNRESPONSIVE_RECOVERY_MS,
} from "./compute/session";
export {
  COMPUTE_METADATA,
  createComputeOrphanSweepProgress,
  reconcileStaleComputeEnrollments,
  sweepComputeOrphans,
  type ComputeOrphanSweepProgress,
  type StaleComputeEnrollment,
  type StaleComputeEnrollmentPage,
  type ComputeOrphanSweepResult,
  type ComputeSandboxIdentity,
} from "./compute/orphans";
// The op-stream exec transport (op-stream protocol v1.1 — streaming exec to a
// Connected Machine runner). The worker injects `NatsOpStreamTransport` (over
// the same bus connection as the control rpc) plus an `OpStreamJournal`
// adapted onto Temporal. Connected Machine exec requires this injection and
// fails closed when it is absent or unsupported.
export {
  NatsOpStreamTransport,
  OpStreamUnavailableError,
  opAckSubject,
  opFrameSubject,
  type NatsOpStreamConnection,
  type OpStreamSubscription,
  type OpStreamTransport,
} from "./selfhosted/op-transport";
export {
  cancelSelfhostedOp,
  querySelfhostedOp,
  releaseSelfhostedOpOutput,
  type ExactSelfhostedOpControlInput,
} from "./selfhosted/op-stream/control";
export { isOpTombstone } from "./selfhosted/op-stream/errors";
export {
  OP_STREAM_ACK_INTERVAL_MS,
  OP_STREAM_DEFAULT_WINDOW_BYTES,
  OP_STREAM_RECONNECT_HOLD_MS,
  OP_STREAM_SILENCE_TIMEOUT_MS,
  OP_START_RESEND_HORIZON_MS,
  OP_START_UNANSWERED_MS,
} from "./selfhosted/op-stream/constants";
export { type OpStreamExecOutcome, type OpStreamJournal } from "./selfhosted/op-stream/types";
// The durable op-id correlation seam (B1): the runtime barrel BINDS it around
// the SDK shell tool; the sandbox leaf READS it when minting op ids.
export { nextDurableOpId, runWithToolCallCorrelation, sanitizeOpIdToken } from "./op-correlation";
export {
  negotiateSelfhostedCapabilities,
  selfhostedLiveness,
  selfhostedHeartbeatLiveness,
  SELFHOSTED_RECONNECT_WINDOW_MS,
  type SelfhostedNegotiationInput,
  type SelfhostedLivenessState,
  type SelfhostedEnrollment,
} from "./selfhosted/capabilities";
export {
  MockAgentResponder,
  type MockAgentResponderOptions,
  type MockExecHandler,
} from "./selfhosted/testing";
export {
  createMockSelfhostedOpStream,
  FakeOpRunner,
  type FakeOpScript,
  InMemoryOpStreamTransport,
} from "./selfhosted/op-testing";
// The hot-swap routing proxy (M7): ONE stable session-shaped object the SDK binds
// to, which re-reads the per-session active pointer per op and dispatches to the
// currently-active backend (Modal or selfhosted) — flippable mid-turn, single
// active at a time, fence-retrying on a swap race.
export {
  isRoutingMutationOutcomeUnknownError,
  isRoutingMutationOutputRejectedError,
  RoutingMutationOutputRejectedError,
  RoutingBackendRecoveryRequiredError,
  RoutingMutationOutcomeUnknownError,
  renderRoutingMutationOutcomeUnknownToolResult,
  RoutingRetainedProcessNotFoundError,
  RoutingWorkspaceRootChangedError,
  RoutingActiveRouteChangedError,
  RoutingUnsupportedError,
  type DefaultBackendLossResult,
  type RoutingTransitionEvent,
} from "./routing/routing-session/errors";
export { withRoutingMutationOutputRejectionFence } from "./routing/routing-session/mutation-outcomes";
export { RoutingSandboxSession } from "./routing/routing-session";
export {
  type ActivePointer,
  type RoutableBackendSession,
  type ResolvedActiveBackend,
  type RoutingMutationSettlementResult,
  type RoutingRetainedProcess,
  type RoutingRetainedProcessAdoption,
  type RoutingRetainedProcessTerminalProof,
  type RoutingSandboxSessionDeps,
} from "./routing/routing-session/types";
export {
  type RoutingSandboxFirstOperationObservation,
  type RoutingSandboxFirstOperationObserver,
  type RoutingSandboxFirstOperationPhase,
  type RoutingSandboxFirstOperationPhaseObservation,
  type RoutingSandboxOperationObservation,
  type RoutingSandboxOperationObserver,
  type RoutingSandboxProviderCallAdmission,
  type RoutingSandboxMutationTracker,
  type RoutingSandboxCaptureWaitObserver,
  type RoutingSandboxPhaseOutcome,
  type RoutingSandboxWaitObservation,
} from "./routing/routing-session/observations";
export {
  runToolCallWithSandboxTiming,
  takeToolCallSandboxTiming,
  type ToolCallSandboxPhase,
  type ToolCallSandboxTiming,
} from "./routing/tool-call-sandbox-timing";
export {
  DIRECT_OPERATION_ABANDONED_SETTLE_CAP_MS,
  DIRECT_OPERATION_MAX_CONSECUTIVE_PROVIDER_FAILURES,
  DirectSandboxOperationBudget,
  SandboxDirectOperationAbandonedError,
  type DirectOperationAbandonReason,
  type DirectOperationBudgetOptions,
} from "./direct-operation-budget";
export {
  makeActiveBackendResolver,
  ActiveBackendUnresolvableError,
  swapTargetEstablishability,
  type ActiveBackendResolverDeps,
  type RoutableSandbox,
  type BackendUnresolvableCode,
  type SwapTargetEstablishability,
} from "./routing/backend-resolver";
export * from "./client-factory";
export { dockerNetworkExposedPortEndpoint } from "./docker-network";
export * from "./envelope-serialization";
export {
  type EstablishedSandboxSession,
  establishedSandboxSizeBilling,
  terminateManagedSandboxSession,
  type SandboxCreatedCallback,
  terminateUnpublishedSandboxSession,
} from "./established-session";
export { resumeExactSandboxSession } from "./exact-resume";
export * from "./exec-readiness";
export { sandboxProviderContinuityForState } from "./provider-continuity";
export {
  sandboxProviderInstanceIdFromEnvelope,
  assertConsistentSandboxProviderIdentity,
  withoutSandboxProviderIdentity,
  hasPersistableSandboxProviderIdentity,
} from "./provider-identity";
export * from "./session-establishment";
export {
  sandboxStateEntryFromRunState,
  sandboxEntryWithConstantEnvironment,
  restoredSandboxSessionStateFromEntry,
  readWorkspaceArchiveFromEnvelopeSessionState,
  decodeModalSnapshotId,
  deserializeSandboxSessionStateEnvelope,
} from "./session-state-entry";
