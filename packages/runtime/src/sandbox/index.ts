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

import type { SandboxCreateAdmission, Settings } from "@opengeni/config";
import {
  collectSandboxEnvironment,
  deploymentSandboxBackend,
  hostSandboxBackendRefused,
  parseExposedPorts,
  sandboxShapeWarmRateFactor,
  sandboxSizeWarmRateFactor,
} from "@opengeni/config";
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
import type { WorkspaceArchiveSpool } from "./archive-spool";
import {
  convertHostWorkspaceArchiveToTar,
  restoreHostWorkspaceArchive,
  type PortableWorkspaceTar,
} from "./host-archive-spool";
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
import {
  hydrateWorkspaceTarStreamFromSpool,
  readWorkspaceArchiveSpool,
  workspaceTarProtectedPaths,
  workspaceTarStreamSession,
} from "./workspace-tar-stream";

import {
  BROWSER_CONTROL_PORT,
  DESKTOP_STREAM_PORT,
  OPENGENI_SANDBOX_PROVIDER_INSTANCE_ID_FIELD,
  TERMINAL_STREAM_PORT,
  omitInlineWorkspaceArchiveWhenObjectRefPresent,
  parseWorkspaceArchiveObjectRef,
  parseWorkspaceArchiveDescriptor,
  type WorkspaceArchiveObjectRef,
  type TarWorkspaceArchiveDescriptor,
  type SandboxBackend,
  type SandboxProviderContinuityRecovery,
} from "@opengeni/contracts";
import type {
  Manifest,
  SandboxClient,
  SandboxSessionLike,
  SandboxSessionState,
} from "@openai/agents/sandbox";
import { serializeManifestRecord } from "@openai/agents-core/sandbox/internal";
import { isProviderApiThrottleError, PROVIDER_REGISTRY } from "./providers";
import { ensureModalRegistryImage } from "./providers/modal";
import { ModalExecReadinessProbeLostError } from "./providers/modal-command-control";
import type { ModalCreateIntent } from "./providers/modal-create-boundary";
import type { ProviderRegistration } from "./providers/types";
import { sandboxBackendForSdkBackendId } from "./select";
import {
  SandboxBackendNotServedError,
  SandboxConfigError,
  SandboxCreateNotAdmittedError,
  SandboxExactResumeReplacedError,
  SandboxProviderContinuityUnavailableError,
  SandboxResumeIdentityMismatchError,
  SandboxResumeIdentityUnavailableError,
  SandboxResumeStateUnavailableError,
} from "./errors";
import { isProviderSandboxNotFoundError } from "./provider-errors";
import {
  decodeNativeSnapshotRef,
  readVerifiedWorkspaceArchive,
  verifyRestoredWorkspace,
  verifyRestoredWorkspaceContents,
  workspaceArchiveExcludedPaths,
  workspaceArchiveHydrationFailureSummary,
  WorkspaceArchiveIntegrityError,
  type VerifiedWorkspaceArchive,
  type WorkspaceArchiveDescriptor,
} from "./workspace-archive";
import type { RuntimeMetricsHooks } from "../metrics";
import { instrumentSandboxClientSessionOperations } from "./operation-purpose";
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
import { normalizeProtocolJsonValue } from "../protocol-json";
import { sandboxCommandExitCode, sandboxCommandStillRunning } from "./command-result";
import { parseExecBannerSessionId } from "./exec-banner";
import type { ExposedPortEndpoint } from "./stream-port";
import {
  computeSandboxShapeOf,
  computeSandboxSizeOf,
  type ComputeCreateIdentity,
} from "./compute/session";
import { errorMessage, isRecord } from "@opengeni/contracts/values";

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
export { OpStreamExecClient, type OpStreamOutputFrame } from "./selfhosted/op-stream";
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
  WorkspaceArchiveIntegrityError,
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
  type WorkspaceArchiveIntegrityCode,
  type WorkspaceTreeFingerprint,
} from "./workspace-archive";
export {
  ToolCallCommandNotStartedError,
  toolCallCommandNotStartedCallIds,
  withCommandNotStartedCallProof,
} from "./tool-call-command-not-started";
export {
  ensureModalRegistryImage,
  deleteModalCheckpointSnapshot,
  MODAL_CHECKPOINT_BINDING_FENCED_MESSAGE,
  ModalCheckpointBindingFencedError,
  inspectModalSandboxLifecycle,
  isModalTaskExecStartPreDispatchUnavailableError,
  isModalCommandStartOutcomeUnknownError,
  modalSessionMatchesCheckpointProviderBinding,
  modalSandboxAttributionEnvironment,
  modalSandboxAttributionTags,
  resolveModalCheckpointProviderBinding,
  resolveModalTurnProviderBinding,
  findModalProviderCreateReceipt,
  resolveModalCheckpointProviderBindingForLiveSandbox,
  resolveModalCheckpointProviderBindingForSession,
  modalAppHasRunningSandboxes,
  sweepModalOrphanSandboxes,
  tagModalSandbox,
  terminateModalSandboxById,
  type LiveModalSandboxLeaseAttribution,
  type ModalModuleLoader,
  type ModalCheckpointProviderBinding,
  type ModalOrphanSweepResult,
  type ModalOrphanSweepTermination,
  type ModalSandboxAttribution,
  type RevalidateModalOrphanTermination,
} from "./providers/modal";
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

export {
  createTurnToolCancellationController,
  TurnSandboxCommandCancelledError,
} from "./turn-tool-cancellation";
export type {
  TurnSandboxCommandArgs,
  TurnSandboxCommandSession,
  TurnToolCancellationController,
  TurnToolCancellationFence,
} from "./turn-tool-cancellation";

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

export {
  BROWSER_CONTROL_ADMIN_TOKEN_FILE,
  BrowserControlActionDeadlineError,
  BrowserControlClient,
  BrowserControlDeadlineError,
  BrowserControlProtocolError,
  BrowserControlRequestError,
  BrowserControlSessionClient,
  BrowserControlTransportError,
  BrowserControlUnsupportedError,
  ComputerFrameEvidenceMismatchError,
  decodeComputerControlFrameMetadataHeader,
  isMissingBrowserControllerSession,
  provisionBrowserControlClient,
  validateComputerControlFrameEvidence,
  type BrowserControlPlacementSession,
  type BrowserControlScreenshotOptions,
  type BrowserControlFrame,
  type BrowserFrameHealthValue,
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
} from "./browser-control-client";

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
export { SynchronousCommandOutcomeUnknownError } from "./synchronous-command";
export {
  SandboxChannelAService,
  WORKSPACE_TRANSFER_DEADLINE_MARGIN_MS,
  WORKSPACE_TRANSFER_LOST_MESSAGE,
  WORKSPACE_TRANSFER_STALL_SECONDS,
  WORKSPACE_TRANSFER_CONNECT_TIMEOUT_SECONDS,
  workspaceTransferStalledMessage,
  workspaceTransferUnreachableMessage,
  workspaceFileChangedMessage,
  WorkspaceTransferGoneError,
  ChannelAPartialMutationError,
  ChannelAValidationError,
  ChannelASymlinkPathError,
  ChannelAUnavailableError,
  ChannelAConflictError,
  ChannelAFileSystemRouteChangedError,
  ChannelANotFoundError,
  ChannelAUnsupportedError,
  stripExecBanner,
  parseExecBannerSessionId,
  parseExecBannerExitCode,
  isExecSessionLostBanner,
  assertSafeRelPath,
  parsePorcelainV2,
  parseNumstatZ,
  parseUnifiedPatch,
  REPOSITORY_DISCOVERY_LIMIT,
  CODE_SEARCH_RG_MAX_BYTES,
  MAC_HOME_FILES_DIRS,
  MAC_HOME_PRIVACY_GUARDED_DIRS,
  validateCodeSearchRipgrepArgs,
  type CodeSearchRipgrepOutcome,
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
  type RepositoryDiscoveryDegradedReason,
  type RepositoryDiscoveryResult,
  type HostPressure,
  type GitCaptureReadOptions,
  type PrivateGitIndex,
  type PrivateGitIndexOpenResult,
  type PrivateGitIndexReport,
  type PrivateGitIndexSkipReason,
  type NumstatEntry,
} from "./channel-a";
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
export {
  SelfhostedSession,
  SelfhostedWorkspaceRootChangedError,
  SelfhostedSandboxClient,
  buildSelfhostedBackendSession,
  setSelfhostedApplyDiff,
  SELFHOSTED_DEFAULT_TIMEOUT_MS,
  SELFHOSTED_RELAY_STREAM_PATH,
  type SelfhostedSessionState,
  type SelfhostedSessionDeps,
  type SelfhostedSessionBuild,
  type SelfhostedOperationResourcePolicy,
  type SelfhostedOperationAdmission,
  type SelfhostedRelayConfig,
  type SelfhostedExecArgs,
  type SelfhostedExecResult,
  type SelfhostedApplyDiff,
  type SelfhostedEditor,
  type SelfhostedImageOutput,
  type SelfhostedOpStreamDeps,
} from "./selfhosted/session";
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
  isOpTombstone,
  OP_STREAM_ACK_INTERVAL_MS,
  OP_STREAM_DEFAULT_WINDOW_BYTES,
  OP_STREAM_RECONNECT_HOLD_MS,
  OP_STREAM_SILENCE_TIMEOUT_MS,
  OP_START_RESEND_HORIZON_MS,
  OP_START_UNANSWERED_MS,
  querySelfhostedOp,
  releaseSelfhostedOpOutput,
  type ExactSelfhostedOpControlInput,
  type OpStreamExecOutcome,
  type OpStreamJournal,
} from "./selfhosted/op-stream";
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
  withRoutingMutationOutputRejectionFence,
  RoutingBackendRecoveryRequiredError,
  RoutingMutationOutcomeUnknownError,
  renderRoutingMutationOutcomeUnknownToolResult,
  RoutingRetainedProcessNotFoundError,
  RoutingSandboxSession,
  RoutingWorkspaceRootChangedError,
  RoutingActiveRouteChangedError,
  RoutingUnsupportedError,
  type ActivePointer,
  type DefaultBackendLossResult,
  type RoutableBackendSession,
  type ResolvedActiveBackend,
  type RoutingMutationSettlementResult,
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
  type RoutingRetainedProcess,
  type RoutingRetainedProcessAdoption,
  type RoutingRetainedProcessTerminalProof,
  type RoutingSandboxSessionDeps,
  type RoutingTransitionEvent,
} from "./routing/routing-session";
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

/**
 * Construct the raw provider SandboxClient for the configured backend. Registry-
 * driven (the old flat if/else is gone): the backend's ProviderRegistration owns
 * validateCredentials + build, with per-provider units/field-names. Returns
 * undefined for "none".
 *
 * The desktop stream port (6080) is merged into exposedPorts for every desktop-
 * capable (backend, os) when desktop is enabled AND the provider cannot expose
 * ports on demand (modal/runloop/e2b pre-declare; blaxel resolves on demand).
 * Existing modal/docker/local construction is behavior-preserved.
 */
export function createSandboxClient(
  settings: Settings,
  environment = collectSandboxEnvironment(settings),
): unknown {
  return createSandboxClientForBackend(
    settings.sandboxBackend as SandboxBackend,
    settings,
    environment,
  );
}

/**
 * Refuse a host-backed box (`local`, `docker`) unless the deployment serves it,
 * which for a host backend means it is the deployment's configured default
 * (`sandboxBackendServed`, the same rule session creation applies). The
 * deployment default is read from `settings.deploymentSandboxBackend`, which
 * survives the per-session `{...settings, sandboxBackend}` rebinds, so a
 * session's stored backend can never serve itself. A host box runs as
 * processes on this worker or API host, so whether it is allowed is a
 * deployment choice, never a consequence of what happens to be installed on
 * the host image. Remote providers keep their own credential validation.
 */
export function assertHostSandboxBackendServed(settings: Settings, backend: SandboxBackend): void {
  if (hostSandboxBackendRefused(settings, backend)) {
    throw new SandboxBackendNotServedError(backend, deploymentSandboxBackend(settings));
  }
}

/**
 * Construct the raw provider SandboxClient for an EXPLICIT backend, independent
 * of settings.sandboxBackend. This is the resume-by-id builder the per-turn
 * resume path (and the API-direct control plane) call: a lease's box was created
 * on a specific backend (the envelope's backendId / the lease's
 * resume_backend_id), and the client that reattaches to it must be built for
 * THAT backend, not the process's currently-configured default. When the backend
 * equals settings.sandboxBackend this is identical to createSandboxClient
 * (behavior-preserved). Returns undefined for "none". A host backend (`local`,
 * `docker`) that is not the default of `settings` is refused before anything is
 * built (assertHostSandboxBackendServed).
 */
export function createSandboxClientForBackend(
  backend: SandboxBackend,
  settings: Settings,
  environment = collectSandboxEnvironment(settings),
  metrics?: RuntimeMetricsHooks,
): unknown {
  const registration = PROVIDER_REGISTRY[backend];
  if (!registration) {
    throw new SandboxConfigError(backend, `Unknown sandbox backend "${backend}"`);
  }
  if (registration.backend === "none") {
    return undefined;
  }
  assertHostSandboxBackendServed(settings, registration.backend);
  registration.validateCredentials(settings); // fail-fast, typed

  const exposedPorts = parseExposedPorts(settings.dockerExposedPorts);
  // 6080 port-merge: a desktop-capable backend that pre-declares ports (not
  // on-demand) must carry the desktop port at construction so resolveExposedPort
  // (6080) succeeds later. runloop is included (it is desktop-capable but NOT
  // on-demand → must pre-declare). blaxel is on-demand → skipped here.
  const desktop = registration.descriptor.capabilities.DesktopStream;
  if (
    desktop.available &&
    settings.sandboxDesktopEnabled &&
    !registration.descriptor.portExposure.supportsOnDemandPorts &&
    !exposedPorts.includes(DESKTOP_STREAM_PORT)
  ) {
    exposedPorts.push(DESKTOP_STREAM_PORT);
  }
  // 7681 port-merge: the REAL PTY terminal (ttyd) rides the SAME tunnel as the
  // desktop, so a desktop-capable pre-declared-port backend must ALSO carry 7681
  // at construction for resolveExposedPort(7681) to succeed later on a fresh box.
  // Same condition as the 6080 merge (a desktop-capable image bakes ttyd too).
  if (
    desktop.available &&
    settings.sandboxTerminalEnabled &&
    !registration.descriptor.portExposure.supportsOnDemandPorts &&
    !exposedPorts.includes(TERMINAL_STREAM_PORT)
  ) {
    exposedPorts.push(TERMINAL_STREAM_PORT);
  }
  // The browser controller is a placement service baked into both canonical
  // images. Providers that require port declaration must receive its fixed
  // port when the box is created; on-demand providers resolve it lazily.
  if (
    !registration.descriptor.portExposure.supportsOnDemandPorts &&
    !exposedPorts.includes(BROWSER_CONTROL_PORT)
  ) {
    exposedPorts.push(BROWSER_CONTROL_PORT);
  }

  const built = registration.build({
    settings,
    environment,
    exposedPorts,
    ...(metrics ? { metrics } : {}),
  });
  if (metrics?.onSandboxSetupOperation) {
    instrumentSandboxClientSessionOperations(
      built,
      registration.backend,
      metrics.onSandboxSetupOperation,
    );
  }
  const raw = withProviderExactResumeContract(registration, built);
  // Docker network decoration stays backend-specific (only docker).
  return registration.backend === "docker"
    ? withDockerNetwork(raw as SandboxClient, settings.dockerNetwork)
    : raw;
}

function withProviderExactResumeContract(
  registration: ProviderRegistration,
  raw: unknown,
): unknown {
  if (!raw || typeof raw !== "object") {
    throw new SandboxConfigError(
      registration.backend,
      `Sandbox backend "${registration.backend}" returned no client`,
    );
  }
  const client = raw as {
    resume?: (state: unknown, options?: unknown) => Promise<unknown>;
    resumeExact?: (state: unknown) => Promise<unknown>;
  };
  if (typeof client.resume !== "function") {
    throw new SandboxConfigError(
      registration.backend,
      `Sandbox backend "${registration.backend}" does not support resume()`,
    );
  }
  if (registration.exactResumeMode === "custom") {
    if (typeof client.resumeExact !== "function") {
      throw new SandboxConfigError(
        registration.backend,
        `Sandbox backend "${registration.backend}" has no non-replacing resumeExact()`,
      );
    }
    return client;
  }
  if (registration.exactResumeMode !== "ordinary") {
    throw new SandboxConfigError(
      registration.backend,
      `Sandbox backend "${registration.backend}" has an invalid exact-resume contract`,
    );
  }
  const resume = client.resume;
  Object.defineProperty(client, "resumeExact", {
    configurable: false,
    enumerable: false,
    writable: false,
    value: async (state: unknown) => await resume.call(client, state),
  });
  return client;
}

function withDockerNetwork(client: SandboxClient, network: string | undefined): SandboxClient {
  const trimmed = network?.trim();
  if (!trimmed) {
    return client;
  }
  const exactResume = (
    client as SandboxClient & {
      resumeExact?: (state: SandboxSessionState) => Promise<SandboxSessionLike>;
    }
  ).resumeExact;
  const wrapSession = async <T extends SandboxSessionLike>(session: T): Promise<T> => {
    const containerId = (session as { state?: { containerId?: unknown } }).state?.containerId;
    if (typeof containerId === "string" && containerId.length > 0) {
      await connectDockerNetwork(trimmed, containerId);
      const portResolver = (
        session as T & {
          resolveExposedPort?: (port: number) => Promise<ExposedPortEndpoint>;
        }
      ).resolveExposedPort;
      if (typeof portResolver === "function") {
        Object.defineProperty(session, "resolveExposedPort", {
          configurable: true,
          enumerable: true,
          writable: true,
          value: async (port: number) =>
            dockerNetworkExposedPortEndpoint(
              containerId,
              port,
              await portResolver.call(session, port),
            ),
        });
      }
    }
    return session;
  };
  return {
    backendId: client.backendId,
    ...(client.supportsDefaultOptions !== undefined
      ? { supportsDefaultOptions: client.supportsDefaultOptions }
      : {}),
    ...(client.create
      ? {
          create: async (...args: any[]) =>
            await wrapSession(await (client.create as any)(...args)),
        }
      : {}),
    ...(client.resume
      ? {
          resume: async (state: SandboxSessionState) =>
            await wrapSession(await client.resume!(state)),
        }
      : {}),
    ...(exactResume
      ? {
          // Docker's ordinary SDK resume creates a replacement when the exact
          // container is absent. Preserve Opengeni's non-replacing attach path
          // through the network decorator; dropping it would turn an exact
          // recovery probe into a provider mutation.
          resumeExact: async (state: SandboxSessionState) =>
            await wrapSession(await exactResume.call(client, state)),
        }
      : {}),
    ...("attachWorkspaceForDrain" in client && typeof client.attachWorkspaceForDrain === "function"
      ? {
          // A drain handle has no networking or normal execution capability.
          attachWorkspaceForDrain: client.attachWorkspaceForDrain.bind(client),
        }
      : {}),
    ...(client.delete
      ? {
          delete: async (state: SandboxSessionState) => await client.delete!(state),
        }
      : {}),
    ...(client.serializeSessionState
      ? {
          serializeSessionState: async (state: SandboxSessionState, options) =>
            await client.serializeSessionState!(state, options),
        }
      : {}),
    ...(client.canPersistOwnedSessionState
      ? {
          canPersistOwnedSessionState: async (state: SandboxSessionState) =>
            await client.canPersistOwnedSessionState!(state),
        }
      : {}),
    ...(client.canReusePreservedOwnedSession
      ? {
          canReusePreservedOwnedSession: async (state: SandboxSessionState) =>
            await client.canReusePreservedOwnedSession!(state),
        }
      : {}),
    ...(client.deserializeSessionState
      ? {
          deserializeSessionState: async (state: Record<string, unknown>) =>
            await client.deserializeSessionState!(state),
        }
      : {}),
  };
}

/**
 * Once a Docker sandbox joins the API's network, server-side traffic must use
 * the container's network identity and original port. The SDK's published
 * 127.0.0.1 host port is meaningful only to the Docker host, not to an API
 * process running in another container. Calling the provider resolver first
 * preserves its exposed-port validation.
 */
export function dockerNetworkExposedPortEndpoint(
  containerId: string,
  containerPort: number,
  endpoint: ExposedPortEndpoint,
): ExposedPortEndpoint {
  const host = /^[a-f0-9]{64}$/i.test(containerId) ? containerId.slice(0, 12) : containerId;
  return {
    ...endpoint,
    host,
    port: containerPort,
  };
}

async function connectDockerNetwork(network: string, containerId: string): Promise<void> {
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync("docker", ["network", "connect", network, containerId], {
    encoding: "utf8",
  });
  if (result.status === 0) {
    return;
  }
  const stderr = result.stderr ?? result.error?.message ?? "";
  if (stderr.includes("already exists")) {
    return;
  }
  throw new Error(
    `Failed to connect Docker sandbox container to network ${network}: ${stderr.trim()}`,
  );
}

/**
 * Extract the sandbox recovery entry from a run state as a plain JSON record,
 * for storage decoupled from the RunState blob (issue #35). Encapsulates the
 * underscore-internal `_sandbox` read in exactly one place.
 */
export function sandboxStateEntryFromRunState(
  state: unknown,
  options: {
    /** W1 defensive strip: when set, persisted manifest/state env keeps only
     *  names this predicate accepts (deployment constants), so a legacy box
     *  whose live state still carries user values never re-persists them. */
    keepEnvironmentName?: (name: string) => boolean;
  } = {},
): Record<string, unknown> | null {
  const sandboxState = (state as any)?._sandbox;
  if (!sandboxState) {
    return null;
  }
  const entry =
    sandboxState.sessionsByAgent?.[sandboxState.currentAgentKey] ??
    (sandboxState.currentAgentKey && sandboxState.sessionState
      ? {
          backendId: sandboxState.backendId,
          currentAgentKey: sandboxState.currentAgentKey,
          currentAgentName: sandboxState.currentAgentName,
          sessionState: sandboxState.sessionState,
        }
      : null);
  if (!entry || !entry.sessionState) {
    return null;
  }
  const persisted = sandboxEntryForPersistence(entry as Record<string, unknown>);
  return normalizeProtocolJsonValue(
    options.keepEnvironmentName
      ? sandboxEntryWithConstantEnvironment(persisted, options.keepEnvironmentName)
      : persisted,
    '$["sandboxSessionEnvelope"]',
  ) as Record<string, unknown>;
}

function filterEnvironmentRecord(value: unknown, keep: (name: string) => boolean): unknown {
  if (!isObjectRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([name]) => keep(name)));
}

/** Copy of a persisted entry whose `sessionState.manifest.environment`,
 *  `sessionState.environment` and `sessionState.providerState.environment` keep
 *  only accepted names. Values are never inspected. */
export function sandboxEntryWithConstantEnvironment(
  entry: Record<string, unknown>,
  keep: (name: string) => boolean,
): Record<string, unknown> {
  const sessionState = entry.sessionState;
  if (!isObjectRecord(sessionState)) return entry;
  const next: Record<string, unknown> = { ...sessionState };
  const manifest = sessionState.manifest;
  if (isObjectRecord(manifest) && Object.hasOwn(manifest, "environment")) {
    const plain =
      Object.getPrototypeOf(manifest) === Object.prototype ||
      Object.getPrototypeOf(manifest) === null
        ? manifest
        : (serializeSdkManifestForEnvelope(manifest) as Record<string, unknown>);
    next.manifest = { ...plain, environment: filterEnvironmentRecord(plain.environment, keep) };
  }
  if (Object.hasOwn(sessionState, "environment")) {
    next.environment = filterEnvironmentRecord(sessionState.environment, keep);
  }
  const providerState = sessionState.providerState;
  if (isObjectRecord(providerState) && Object.hasOwn(providerState, "environment")) {
    next.providerState = {
      ...providerState,
      environment: filterEnvironmentRecord(providerState.environment, keep),
    };
  }
  return { ...entry, sessionState: next };
}

/**
 * The Agents SDK session envelope carries its canonical serialized manifest at
 * `sessionState.manifest`. Some provider serializers also repeat a hydrated
 * `Manifest` instance at `sessionState.providerState.manifest`; the SDK restore
 * path always overlays the canonical outer value, so the duplicate is neither
 * read nor JSON-protocol-safe. Remove only that known redundant field before the
 * envelope crosses Opengeni's durable canonical-JSON boundary.
 */
function sandboxEntryForPersistence(entry: Record<string, unknown>): Record<string, unknown> {
  const sessionState = entry.sessionState;
  if (!isObjectRecord(sessionState) || !Object.hasOwn(sessionState, "manifest")) {
    return entry;
  }
  const providerState = sessionState.providerState;
  if (!isObjectRecord(providerState) || !Object.hasOwn(providerState, "manifest")) {
    return entry;
  }
  const { manifest: _redundantManifest, ...canonicalProviderState } = providerState;
  return {
    ...entry,
    sessionState: {
      ...sessionState,
      providerState: canonicalProviderState,
    },
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function providerStateWithoutDuplicateManifest(value: object): Record<string, unknown> {
  const { manifest: _manifest, ...providerState } = value as Record<string, unknown>;
  return providerState;
}

function serializeSdkManifestForEnvelope(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype === Object.prototype || prototype === null) return value;
  return serializeManifestRecord(value as Manifest);
}

/**
 * Items-mode counterpart of restoredSandboxSessionState: rebuild the live
 * sandbox session state from a stored entry (as produced by
 * sandboxStateEntryFromRunState) instead of from a RunState blob.
 */
export async function restoredSandboxSessionStateFromEntry(
  entry: Record<string, unknown>,
  client: unknown,
): Promise<SandboxSessionState | undefined> {
  if (!client || !entry || typeof entry !== "object" || !("sessionState" in entry)) {
    return undefined;
  }
  if (entry.backendId && (client as SandboxClient).backendId !== entry.backendId) {
    throw new Error("Stored sandbox envelope backend does not match the configured sandbox client");
  }
  return await deserializeSandboxSessionStateEnvelope(client as SandboxClient, entry.sessionState);
}

/**
 * Read the persisted /workspace snapshot archive off a lease envelope's
 * `sessionState` (sandbox-file-persistence). The reaper (persistDrainSnapshot)
 * folds the base64 archive — a Modal native snapshot-ref or a tar archive, the
 * exact bytes `session.persistWorkspace()` returned — at
 * `sessionState.workspaceArchive`. Cold-restore decodes it and replays it via
 * `session.hydrateWorkspace(archive)` on the freshly-created box so /workspace is
 * restored. Returns undefined when the envelope carries no archive (a box that
 * was never drain-persisted, or a non-persistence config that stored none).
 *
 * It is deliberately read SEPARATELY from deserializeSandboxSessionStateEnvelope:
 * the archive does NOT ride serializeSessionState (it originates at reaper time),
 * and the SDK's deserializeSessionState must NOT receive it (it is an opaque
 * runtime-level field, not provider state).
 */
export function readWorkspaceArchiveFromEnvelopeSessionState(
  sessionState: unknown,
): Uint8Array | undefined {
  if (!sessionState || typeof sessionState !== "object") {
    return undefined;
  }
  const b64 = (sessionState as { workspaceArchive?: unknown }).workspaceArchive;
  if (typeof b64 !== "string" || b64.length === 0) {
    return undefined;
  }
  try {
    const decoded = Buffer.from(b64, "base64");
    return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
  } catch {
    return undefined;
  }
}

/** Decode the Modal snapshot id out of a persisted base64 archive ref, or
 *  undefined when the archive is a tar payload or is unparseable. */
export function decodeModalSnapshotId(archive: Uint8Array): string | undefined {
  const ref = decodeNativeSnapshotRef(archive);
  return ref?.provider === "modal_snapshot_filesystem" ||
    ref?.provider === "modal_snapshot_directory"
    ? ref.snapshotId
    : undefined;
}

/** RunState owns `exposedPorts` as a port-keyed endpoint record; provider
 * clients keep their configured port arrays in provider state. */
function runStateExposedPortsRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? structuredClone(value) : undefined;
}

export async function deserializeSandboxSessionStateEnvelope(
  client: SandboxClient,
  envelope: unknown,
  expectedInstanceId?: string,
): Promise<SandboxSessionState | undefined> {
  if (!envelope || typeof envelope !== "object") {
    return undefined;
  }
  if (!client.deserializeSessionState) {
    throw new Error(
      "Sandbox client must implement deserializeSessionState() to resume RunState sandbox state",
    );
  }
  const state = envelope as {
    providerState?: Record<string, unknown>;
    manifest?: unknown;
    snapshot?: unknown;
    snapshotFingerprint?: unknown;
    snapshotFingerprintVersion?: unknown;
    workspaceReady?: unknown;
    exposedPorts?: unknown;
  };
  const providerState = { ...(state.providerState ?? {}) };
  if (expectedInstanceId) {
    const backend = sandboxBackendForSdkBackendId(client.backendId) ?? client.backendId;
    const observedInstanceId = liveProviderInstanceIdFromState(backend, providerState);
    if (observedInstanceId && observedInstanceId !== expectedInstanceId) {
      throw new SandboxResumeIdentityMismatchError(backend, expectedInstanceId, observedInstanceId);
    }
    if (!observedInstanceId) {
      const instanceIdField = PROVIDER_REGISTRY[backend as SandboxBackend]?.instanceIdFields[0];
      if (instanceIdField) {
        // New envelopes persist one provider-neutral Opengeni identity. SDK
        // deserializers still require their legacy provider-specific address,
        // so materialize it into a cloned payload at this adapter boundary.
        // The live resumed handle is independently identity-checked before use.
        providerState[instanceIdField] = expectedInstanceId;
      }
    }
  }
  const exposedPorts = runStateExposedPortsRecord(state.exposedPorts);
  return await client.deserializeSessionState({
    ...providerState,
    manifest: state.manifest,
    ...(state.snapshot !== undefined ? { snapshot: state.snapshot } : {}),
    ...(state.snapshotFingerprint !== undefined
      ? { snapshotFingerprint: state.snapshotFingerprint }
      : {}),
    ...(state.snapshotFingerprintVersion !== undefined
      ? { snapshotFingerprintVersion: state.snapshotFingerprintVersion }
      : {}),
    workspaceReady: state.workspaceReady,
    ...(exposedPorts !== undefined ? { exposedPorts } : {}),
  });
}

// ============================================================================
// The ONE resume / recovery primitive (P1.2).
//
// establishSandboxSessionFromEnvelope is the single re-establish-from-envelope
// path the stateless model leans on. Creation authority is explicit:
//
//   - `create-or-restore` is reserved for the caller that won the durable
//     cold->warming lease transition. It may create a cold box, or replace a
//     resumable box that the provider proves is gone.
//   - `resume-only` is for attached turns and API-direct operations. It may
//     resume the leased box by id, but a provider NotFound propagates to the
//     caller so the lease can be atomically marked cold. It NEVER creates.
//
// This ownership boundary is the double-spawn guard. A provider NotFound alone
// is not creation authority: many attached callers can observe the same dead id
// concurrently, while only one caller may own cold->warming.
// ============================================================================

/** A live, externally-owned sandbox session re-established from the group lease
 *  envelope. The caller injects `{client, session, sessionState}` NON-OWNED into
 *  the run (or drives session.exec/readFile/resolveExposedPort directly) and
 *  drops the handle when done — the lease, not this handle, owns the box. */
export type EstablishedSandboxSession = {
  client: unknown;
  session: unknown;
  sessionState: unknown;
  instanceId: string;
  backendId: string;
  /** How this establish reached a live box: warm reattach by id ("resumed"),
   *  fresh create ("created"), or fresh create + archive hydration
   *  ("restored"). Callers use it to emit the durable sandbox.box.* lifecycle
   *  events — box transitions were previously unrecorded, which made both
   *  2026-07-06 incidents near-unattributable. Optional so external/legacy
   *  constructors of this shape stay valid. */
  origin?: "resumed" | "created" | "restored";
  /** Set when a create-authorized reattach found the envelope's box GONE
   *  (provider NotFound) and fell through to cold-restore. */
  lostInstanceId?: string;
  /** Durable authorization used when an elected recovery owner adopted a new
   * execution wrapper over the same provider-owned workspace. Unpublished
   * failure cleanup must preserve that workspace for the next recovery owner. */
  providerContinuity?: SandboxProviderContinuityRecovery;
  /** Exact durable archive revision verified byte-for-byte after hydration. */
  restoredArchive?: WorkspaceArchiveDescriptor;
};

/** The size of the box a spawner established, and how its warm time is
 * metered and priced: a large compute box counts as `warmRateFactor` standard
 * boxes, from the shape it was created with (so it keeps its factor if the
 * large size is switched off while it runs). Every other box, including a
 * large request that fell back, is standard. */
export function establishedSandboxSizeBilling(
  settings: Parameters<typeof sandboxShapeWarmRateFactor>[0],
  established: Pick<EstablishedSandboxSession, "backendId" | "sessionState" | "session">,
): { size: "standard" | "large"; warmRateFactor: number } {
  if (established.backendId !== "compute") return { size: "standard", warmRateFactor: 1 };
  const states = [
    established.sessionState,
    (established.session as { state?: unknown } | null)?.state,
  ];
  if (!states.some((state) => computeSandboxSizeOf(state) === "large")) {
    return { size: "standard", warmRateFactor: 1 };
  }
  const shape = states.map(computeSandboxShapeOf).find((found) => found !== null) ?? null;
  return {
    size: "large",
    warmRateFactor: shape
      ? sandboxShapeWarmRateFactor(settings, shape)
      : sandboxSizeWarmRateFactor(settings),
  };
}

/**
 * Terminate an SDK-managed provider session through the declared sandbox
 * lifecycle surface. The reaper must never guess non-standard `kill` or
 * `terminate` method names: every supported SDK provider exposes one of these
 * standard operations, while provider-specific by-id rescue stays in its
 * adapter.
 */
export async function terminateManagedSandboxSession(
  client: unknown,
  sessionState: unknown,
  session: unknown,
): Promise<void> {
  const lifecycleClient = client as {
    backendId?: unknown;
    delete?: (state: never) => Promise<void>;
  };
  const lifecycleSession = session as Partial<SandboxSessionLike>;
  const options = { reason: "cleanup" };
  let firstError: unknown;
  const attempt = async (operation: (() => Promise<void>) | undefined): Promise<void> => {
    if (!operation) return;
    try {
      await operation();
    } catch (error) {
      firstError ??= error;
    }
  };
  const runPreStopHooks =
    typeof lifecycleSession.runPreStopHooks === "function"
      ? lifecycleSession.runPreStopHooks.bind(lifecycleSession)
      : undefined;
  const preStop =
    typeof lifecycleSession.preStop === "function"
      ? lifecycleSession.preStop.bind(lifecycleSession)
      : undefined;
  const stop =
    typeof lifecycleSession.stop === "function"
      ? lifecycleSession.stop.bind(lifecycleSession)
      : undefined;
  const shutdown =
    typeof lifecycleSession.shutdown === "function"
      ? lifecycleSession.shutdown.bind(lifecycleSession)
      : undefined;
  const deleteSession =
    typeof lifecycleSession.delete === "function"
      ? lifecycleSession.delete.bind(lifecycleSession)
      : undefined;
  const close =
    typeof lifecycleSession.close === "function"
      ? lifecycleSession.close.bind(lifecycleSession)
      : undefined;

  // Mirror the Agents SDK's provider-neutral cleanupSandboxSession contract.
  // Agents SDK 0.14.3 does not publicly export that helper, so this agent-loop-free leaf
  // keeps the same small sequence locally. Prefer the live session lifecycle:
  // it owns registered pre-stop hooks and provider cleanup semantics. The
  // state-only client.delete contract is a fallback when no session teardown
  // operation exists.
  await attempt(runPreStopHooks);
  await attempt(preStop ? async () => await preStop(options) : undefined);
  await attempt(stop ? async () => await stop(options) : undefined);
  await attempt(shutdown ? async () => await shutdown(options) : undefined);
  await attempt(deleteSession ? async () => await deleteSession(options) : undefined);
  const hasProviderTeardown = Boolean(stop || shutdown || deleteSession);
  if (!hasProviderTeardown && close) {
    await attempt(close);
  } else if (
    !hasProviderTeardown &&
    !close &&
    typeof lifecycleClient.delete === "function" &&
    sessionState !== undefined &&
    sessionState !== null
  ) {
    await attempt(async () => await lifecycleClient.delete!(sessionState as never));
  }
  if (firstError) throw firstError;
  if (
    hasProviderTeardown ||
    close ||
    (typeof lifecycleClient.delete === "function" &&
      sessionState !== undefined &&
      sessionState !== null)
  ) {
    return;
  }

  const backendId =
    typeof lifecycleClient.backendId === "string" ? lifecycleClient.backendId : "unknown";
  throw new Error(`Sandbox backend ${backendId} exposes no teardown lifecycle operation`);
}

export class SandboxExecReadinessError extends Error {
  readonly name = "SandboxExecReadinessError";

  constructor(
    public readonly backend: string,
    /** `exec_probe_lost`: the provider no longer tracks the exact readiness
     * probe exec (Modal router FAILED_PRECONDITION "exec not found"). The box
     * has not proved command readiness; it is not probe replay authority. */
    public readonly code:
      | "exec_probe_unavailable"
      | "exec_probe_timeout"
      | "exec_probe_failed"
      | "exec_probe_lost",
    public readonly timeoutMs: number,
    public readonly exitCode: number | null = null,
    public readonly instanceId: string | null = null,
    options?: { cause?: unknown },
  ) {
    const target = instanceId ? `${backend} sandbox ${instanceId}` : `${backend} sandbox`;
    super(
      code === "exec_probe_timeout"
        ? `${target} timed out waiting for command readiness after ${timeoutMs}ms`
        : code === "exec_probe_unavailable"
          ? `${target} session does not expose an exec readiness probe`
          : code === "exec_probe_lost"
            ? `${target} lost its command-readiness probe: the provider no longer tracks the probe command`
            : exitCode === null
              ? `${target} exec readiness probe did not return a command exit code`
              : `${target} exec readiness probe failed with exit code ${exitCode}`,
      options && "cause" in options ? { cause: options.cause } : undefined,
    );
  }
}

/** A fresh-box readiness probe whose exact exec the provider lost. */
export function isSandboxExecReadinessProbeLostError(
  error: unknown,
): error is SandboxExecReadinessError & { code: "exec_probe_lost" } {
  return error instanceof SandboxExecReadinessError && error.code === "exec_probe_lost";
}

/** A remote provider may return a sandbox handle before its command router
 * accepts exec. Allow cold restores to absorb provider tail latency without
 * publishing the lease warm before command execution is possible. */
export const MODAL_EXEC_READINESS_TIMEOUT_MS = 60_000;

function sandboxExecProbeSessionId(result: unknown): number | null {
  if (typeof result === "string") return parseExecBannerSessionId(result);
  if (!result || typeof result !== "object") return null;
  const candidate = result as { sessionId?: unknown; session_id?: unknown };
  for (const value of [candidate.sessionId, candidate.session_id]) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  }
  return null;
}

/** A provider handle is not workspace readiness. Providers with asynchronous
 * startup must pass this bounded command probe before a caller publishes the
 * lease warm/ready. */
export async function verifySandboxExecReadiness(
  established: EstablishedSandboxSession,
  timeoutMs = MODAL_EXEC_READINESS_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (established.backendId !== "modal") return;
  const session = established.session as {
    verifyExecReadiness?: (signal: AbortSignal) => Promise<number>;
    exec?: (args: {
      cmd: string;
      yieldTimeMs?: number;
      maxOutputTokens?: number;
    }) => Promise<unknown>;
    execCommand?: (args: {
      cmd: string;
      yieldTimeMs?: number;
      maxOutputTokens?: number;
    }) => Promise<unknown>;
    writeStdin?: (args: {
      sessionId: number;
      chars?: string;
      yieldTimeMs?: number;
      maxOutputTokens?: number;
    }) => Promise<unknown>;
  };
  const run = session.exec ?? session.execCommand;
  const nativeModalProbe =
    established.backendId === "modal" ? session.verifyExecReadiness : undefined;
  if (!run && !nativeModalProbe) {
    throw new SandboxExecReadinessError(
      established.backendId,
      "exec_probe_unavailable",
      timeoutMs,
      null,
      established.instanceId,
    );
  }
  const timeoutError = () =>
    new SandboxExecReadinessError(
      established.backendId,
      "exec_probe_timeout",
      timeoutMs,
      null,
      established.instanceId,
    );
  const deadline = Date.now() + timeoutMs;
  const withinDeadline = async <T>(operation: () => Promise<T>): Promise<T> => {
    signal?.throwIfAborted();
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw timeoutError();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      const interrupted = new Promise<never>((_, reject) => {
        abort = () => reject(signal?.reason);
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
        timer = setTimeout(() => reject(timeoutError()), remainingMs);
        if (timer && "unref" in timer && typeof timer.unref === "function") timer.unref();
      });
      const result = await Promise.race([operation(), interrupted]);
      signal?.throwIfAborted();
      return result;
    } finally {
      if (timer) clearTimeout(timer);
      if (abort) signal?.removeEventListener("abort", abort);
    }
  };
  if (nativeModalProbe) {
    const cancellation = new AbortController();
    const abort = () => cancellation.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
      let exitCode: number;
      try {
        exitCode = await withinDeadline(() => nativeModalProbe.call(session, cancellation.signal));
      } catch (error) {
        if (!(error instanceof ModalExecReadinessProbeLostError)) throw error;
        throw new SandboxExecReadinessError(
          established.backendId,
          "exec_probe_lost",
          timeoutMs,
          null,
          established.instanceId,
          { cause: error },
        );
      }
      if (exitCode !== 0)
        throw new SandboxExecReadinessError(
          established.backendId,
          "exec_probe_failed",
          timeoutMs,
          exitCode,
          established.instanceId,
        );
      return;
    } finally {
      signal?.removeEventListener("abort", abort);
      cancellation.abort(new Error("Sandbox readiness observation finished"));
    }
  }
  const execProbe = () =>
    withinDeadline(() =>
      run!.call(session, {
        cmd: "true",
        yieldTimeMs: Math.min(1_000, Math.max(1, deadline - Date.now())),
        maxOutputTokens: 1_000,
      }),
    );

  let result = await execProbe();
  while (true) {
    const exitCode = sandboxCommandExitCode(result);
    if (exitCode !== null) {
      if (exitCode === 0) return;
      throw new SandboxExecReadinessError(
        established.backendId,
        "exec_probe_failed",
        timeoutMs,
        exitCode,
        established.instanceId,
      );
    }

    const sessionId = sandboxCommandStillRunning(result) ? sandboxExecProbeSessionId(result) : null;
    const writeStdin = session.writeStdin;
    if (sessionId !== null && writeStdin) {
      result = await withinDeadline(() =>
        writeStdin.call(session, {
          sessionId,
          chars: "",
          yieldTimeMs: Math.min(1_000, Math.max(1, deadline - Date.now())),
          maxOutputTokens: 1_000,
        }),
      );
      continue;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw timeoutError();
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, remainingMs)));
    result = await execProbe();
  }
}

export type SandboxCreatedCallback = (established: EstablishedSandboxSession) => Promise<void>;

// The structural slice we need from a provider SandboxClient to resume by id and
// cold-restore. Narrowed (not the full agent-loop SandboxClient) so the leaf
// stays agent-loop-free.
type ResumeCapableClient = {
  backendId: string;
  deserializeSessionState?: (state: Record<string, unknown>) => Promise<unknown>;
  resume?: (state: unknown, options?: unknown) => Promise<unknown>;
  /** Opengeni extension implemented by providers whose ordinary SDK resume may
   * create a replacement. This method must either return the addressed wrapper
   * or prove it unavailable without creating anything. */
  resumeExact?: (state: unknown) => Promise<unknown>;
  create?: (manifest?: unknown, options?: unknown) => Promise<unknown>;
  createWithLifecycle?: (
    args: { manifest: unknown },
    lifecycle: {
      beforeDispatch: (intent: ModalCreateIntent, providerContext: unknown) => Promise<void>;
      onCreated: (session: unknown, intent: ModalCreateIntent) => Promise<void>;
    },
  ) => Promise<unknown>;
};

/**
 * Per-provider NotFound discriminator. The @openai/agents-extensions
 * `isProviderSandboxNotFoundError` / `assertResumeRecreateAllowed` helpers live
 * under `@openai/agents-extensions/sandbox/shared`, which is NOT an exported
 * subpath (the package `exports` map only exposes `./sandbox/<provider>`), so we
 * re-implement the discrimination here by inspecting the thrown error shape.
 *
 * "Box no longer running" (the box was reaped / idled out / 24h-ceiling) is the
 * ONLY error that licenses a cold-restore via create(). Every other resume
 * failure (transient provider error, auth, network) must propagate so the caller
 * backs off — never spawns a rival box. We err on the side of NOT recreating:
 * an unrecognized error is treated as "not NotFound" (propagate), because a
 * false-positive recreate is the dangerous direction (double-spawn).
 */
function liveProviderInstanceIdFromState(
  backend: SandboxBackend | string,
  state: unknown,
): string | null {
  if (!state || typeof state !== "object" || Array.isArray(state)) return null;
  const registration = PROVIDER_REGISTRY[backend as SandboxBackend];
  if (!registration || registration.backend !== backend) return null;
  const record = state as Record<string, unknown>;
  for (const field of registration.instanceIdFields) {
    const value = record[field];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function legacySandboxProviderInstanceIdFromEnvelope(
  envelope: Record<string, unknown> | null | undefined,
  backend?: SandboxBackend | string,
): string | null {
  const sessionState =
    envelope?.sessionState && typeof envelope.sessionState === "object"
      ? (envelope.sessionState as Record<string, unknown>)
      : null;
  const providerState =
    sessionState?.providerState && typeof sessionState.providerState === "object"
      ? sessionState.providerState
      : envelope?.providerState;
  const envelopeBackendId =
    typeof envelope?.backendId === "string" && envelope.backendId.length > 0
      ? envelope.backendId
      : null;
  const resolvedBackend =
    backend ??
    (envelopeBackendId
      ? (sandboxBackendForSdkBackendId(envelopeBackendId) ?? envelopeBackendId)
      : null);
  return resolvedBackend ? liveProviderInstanceIdFromState(resolvedBackend, providerState) : null;
}

/** Resolve the stable Opengeni identity first, then legacy SDK provider keys.
 * The fallback is compatibility-only: new envelopes always persist the stable
 * top-level identity, so downstream lease/reaper code remains provider-neutral. */
export function sandboxProviderInstanceIdFromEnvelope(
  envelope: Record<string, unknown> | null | undefined,
  backend?: SandboxBackend | string,
): string | null {
  const declared = envelope?.[OPENGENI_SANDBOX_PROVIDER_INSTANCE_ID_FIELD];
  if (typeof declared === "string" && declared.length > 0) return declared;
  return legacySandboxProviderInstanceIdFromEnvelope(envelope, backend);
}

/** Validate rolling-format envelopes before addressing a provider. The stable
 * Opengeni identity is authoritative, but a disagreeing legacy SDK address is
 * corruption/staleness—not evidence that the provider disappeared. */
export function assertConsistentSandboxProviderIdentity(
  backend: SandboxBackend | string,
  envelope: Record<string, unknown> | null | undefined,
): string | null {
  const declared = envelope?.[OPENGENI_SANDBOX_PROVIDER_INSTANCE_ID_FIELD];
  const stable = typeof declared === "string" && declared.length > 0 ? declared : null;
  const legacy = legacySandboxProviderInstanceIdFromEnvelope(envelope, backend);
  if (stable && legacy && stable !== legacy) {
    throw new SandboxResumeIdentityMismatchError(backend, stable, legacy);
  }
  return stable ?? legacy;
}

function exactResumeStateForBackend(backend: string, state: unknown): unknown {
  if (backend !== "vercel" || !state || typeof state !== "object" || Array.isArray(state)) {
    return state;
  }
  // Vercel's ordinary resume intentionally creates a replacement whenever the
  // serialized state carries a fresh snapshot. Exact attach/reaper recovery
  // must address sandboxId instead; clearing only this freshness marker makes
  // the SDK use Sandbox.get while retaining the snapshot as recovery data.
  const exactState = { ...(state as Record<string, unknown>) };
  delete exactState.snapshotSandboxId;
  return exactState;
}

function providerContinuityRegistration(backend: SandboxBackend | string) {
  const registration = PROVIDER_REGISTRY[backend as SandboxBackend];
  return registration?.backend === backend ? registration.continuity : undefined;
}

export function sandboxProviderContinuityForState(
  backend: SandboxBackend | string,
  state: unknown,
  sourceInstanceId: string,
): SandboxProviderContinuityRecovery | null {
  const continuity = providerContinuityRegistration(backend);
  const continuityKey = continuity?.keyFromState(state) ?? null;
  if (!continuity || !continuityKey || sourceInstanceId.length === 0) return null;
  return {
    version: 1,
    backend: backend as SandboxBackend,
    kind: continuity.kind,
    sourceInstanceId,
    continuityKey,
  };
}

function parsedEnvelopeContinuity(
  backend: SandboxBackend | string,
  envelope: Record<string, unknown> | null,
  state: unknown,
  expectedInstanceId: string,
): SandboxProviderContinuityRecovery | null {
  const recovery =
    envelope?.opengeniRecovery && typeof envelope.opengeniRecovery === "object"
      ? (envelope.opengeniRecovery as { continuity?: unknown })
      : null;
  const value = recovery?.continuity;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Partial<SandboxProviderContinuityRecovery>;
  const derived = sandboxProviderContinuityForState(backend, state, expectedInstanceId);
  return derived &&
    candidate.version === derived.version &&
    candidate.backend === derived.backend &&
    candidate.kind === derived.kind &&
    candidate.sourceInstanceId === derived.sourceInstanceId &&
    candidate.continuityKey === derived.continuityKey
    ? derived
    : null;
}

function continuityMatchesState(
  receipt: SandboxProviderContinuityRecovery,
  state: unknown,
): boolean {
  const continuity = providerContinuityRegistration(receipt.backend);
  return (
    continuity?.kind === receipt.kind && continuity.keyFromState(state) === receipt.continuityKey
  );
}

function preserveContinuityWorkspaceForDiscard(
  backend: SandboxBackend | string,
  requestedState: unknown,
  session: unknown,
  sessionState: unknown,
): boolean {
  const continuity = providerContinuityRegistration(backend);
  if (!continuity) return false;
  const requestedKey = continuity.keyFromState(requestedState);
  const replacementKey = continuity.keyFromState(sessionState);
  if (!requestedKey || requestedKey !== replacementKey) return false;
  continuity.preserveWorkspaceForDiscard(session, sessionState);
  return true;
}

export async function resumeExactSandboxSession(
  clientInput: unknown,
  backend: SandboxBackend | string,
  state: unknown,
  expectedInstanceId: string,
  options?: { continuity?: SandboxProviderContinuityRecovery },
): Promise<{
  session: unknown;
  sessionState: unknown;
  instanceId: string;
  providerContinuity?: SandboxProviderContinuityRecovery;
}> {
  const client = clientInput as ResumeCapableClient;
  if (!client.resume) {
    throw new SandboxConfigError(backend, `Sandbox backend "${backend}" does not support resume()`);
  }
  const exactState = exactResumeStateForBackend(client.backendId, state);
  const continuity = options?.continuity;
  if (
    continuity &&
    (continuity.backend !== backend ||
      continuity.sourceInstanceId !== expectedInstanceId ||
      !continuityMatchesState(continuity, exactState))
  ) {
    throw new SandboxResumeIdentityMismatchError(
      backend,
      expectedInstanceId,
      continuity.sourceInstanceId,
    );
  }
  if (!continuity && !client.resumeExact) {
    throw new SandboxConfigError(
      backend,
      `Sandbox backend "${backend}" has no non-replacing resumeExact()`,
    );
  }
  // A durable continuity receipt is creation authority owned by either the
  // unique cold->warming winner or a durable teardown claim. Ordinary attached
  // callers use resumeExact so an SDK cannot silently create a rival wrapper.
  const session = continuity
    ? await client.resume(exactState)
    : await client.resumeExact!(exactState);
  const actualInstanceId = readInstanceId(backend, session);
  if (!actualInstanceId) {
    // Do not tear down an unidentifiable handle: it may be the requested live
    // provider. The adapter must expose a stable identity before Opengeni can
    // safely command, publish, snapshot, or delete it.
    throw new SandboxResumeIdentityUnavailableError(backend, expectedInstanceId);
  }
  if (actualInstanceId !== expectedInstanceId) {
    const replacementState = (session as { state?: unknown }).state ?? exactState;
    if (continuity && continuityMatchesState(continuity, replacementState)) {
      return {
        session,
        sessionState: replacementState,
        instanceId: actualInstanceId,
        providerContinuity: continuity,
      };
    }
    // A provider may race from running to absent between an exact preflight and
    // its SDK resume. If that produced a same-workspace wrapper, discard only
    // the wrapper; deleting the shared workspace would destroy recovery truth.
    preserveContinuityWorkspaceForDiscard(backend, exactState, session, replacementState);
    try {
      await terminateManagedSandboxSession(client, replacementState, session);
    } catch (cleanupError) {
      throw new SandboxResumeIdentityMismatchError(backend, expectedInstanceId, actualInstanceId, {
        cause: cleanupError,
      });
    }
    throw new SandboxExactResumeReplacedError(backend, expectedInstanceId, actualInstanceId);
  }
  return {
    session,
    sessionState: (session as { state?: unknown }).state ?? exactState,
    instanceId: actualInstanceId,
    ...(continuity ? { providerContinuity: continuity } : {}),
  };
}

/** Terminate a provider handle that never became durable warm ownership. A
 * continuity-adopted Docker wrapper is removed while its durable host
 * workspace remains available to the next elected recovery owner. */
export async function terminateUnpublishedSandboxSession(
  established: EstablishedSandboxSession,
): Promise<void> {
  if (established.providerContinuity) {
    const continuity = providerContinuityRegistration(established.providerContinuity.backend);
    if (
      continuity?.kind === established.providerContinuity.kind &&
      continuity.keyFromState(established.sessionState) ===
        established.providerContinuity.continuityKey
    ) {
      continuity.preserveWorkspaceForDiscard(established.session, established.sessionState);
    }
  }
  await terminateManagedSandboxSession(
    established.client,
    established.sessionState,
    established.session,
  );
}

/** Remove every live-provider address while retaining backend-independent
 * archive/config state for a safe cold rematerialization. */
export function withoutSandboxProviderIdentity(
  envelope: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!envelope) return null;
  const providerIndependentEnvelope = { ...envelope };
  delete providerIndependentEnvelope[OPENGENI_SANDBOX_PROVIDER_INSTANCE_ID_FIELD];
  // Some rolling/legacy envelopes contain both a top-level providerState and
  // the newer nested sessionState. Strip both representations; retaining the
  // top-level fallback would make the compatibility reader rediscover a dead
  // provider after we deliberately converted the envelope to archive-only.
  delete providerIndependentEnvelope.providerState;
  const sessionState =
    envelope.sessionState && typeof envelope.sessionState === "object"
      ? (envelope.sessionState as Record<string, unknown>)
      : null;
  if (!sessionState) {
    return providerIndependentEnvelope;
  }
  const { providerState: _providerState, ...providerIndependentState } = sessionState;
  return {
    ...providerIndependentEnvelope,
    sessionState: providerIndependentState,
  };
}

function readInstanceId(backend: SandboxBackend | string, session: unknown): string {
  return liveProviderInstanceIdFromState(backend, (session as { state?: unknown }).state) ?? "";
}

async function terminateCreatedSandbox(
  client: ResumeCapableClient,
  session: unknown,
  sessionState: unknown,
): Promise<void> {
  try {
    await terminateManagedSandboxSession(client, sessionState, session);
  } catch {
    /* best-effort */
  }
}

type ModalNativeWorkspacePersistence = "snapshot_filesystem" | "snapshot_directory";
type RestoreWorkspaceArchive =
  | VerifiedWorkspaceArchive
  | {
      kind: "host_spool";
      descriptor: TarWorkspaceArchiveDescriptor;
      ref: WorkspaceArchiveObjectRef;
    };

function modalWorkspacePersistenceForRestore(
  archive: RestoreWorkspaceArchive | null,
): ModalNativeWorkspacePersistence | null {
  if (archive?.kind !== "provider_snapshot") return null;
  const snapshot = archive.nativeSnapshot;
  if (!snapshot) {
    throw new WorkspaceArchiveIntegrityError(
      "native_snapshot_reference_invalid",
      `selected native snapshot archive revision ${archive.descriptor.revision} has no decoded provider receipt`,
    );
  }
  const expected =
    snapshot.provider === "modal_snapshot_filesystem"
      ? "snapshot_filesystem"
      : snapshot.provider === "modal_snapshot_directory"
        ? "snapshot_directory"
        : null;
  if (!expected) return null;
  if (snapshot.workspacePersistence !== undefined && snapshot.workspacePersistence !== expected) {
    throw new WorkspaceArchiveIntegrityError(
      "native_snapshot_reference_invalid",
      `selected Modal snapshot archive revision ${archive.descriptor.revision} has inconsistent persistence metadata`,
    );
  }
  return expected;
}

function settingsForWorkspaceArchiveRestore(
  backend: SandboxBackend,
  settings: Settings,
  archive: RestoreWorkspaceArchive | null,
): Settings {
  if (backend !== "modal") return settings;
  const workspacePersistence = modalWorkspacePersistenceForRestore(archive);
  if (workspacePersistence === "snapshot_filesystem" && archive?.kind === "provider_snapshot") {
    // Boot the selected filesystem image directly. SDK hydrateWorkspace would
    // create a second box and expose its identity only after old-box teardown.
    // The ordinary create callback must own the only destination before verify.
    return {
      ...settings,
      modalWorkspacePersistence: workspacePersistence,
      modalImageId: archive.nativeSnapshot!.snapshotId,
    };
  }
  if (
    workspacePersistence === "snapshot_directory" &&
    settings.modalWorkspacePersistence === "tar"
  ) {
    // An operator who configures tar keeps every save in their own object
    // storage. A directory snapshot only has to be mounted over the fresh
    // workspace, which the Modal session does whatever mode it saves in, so
    // the destination is created in tar mode and never writes another native
    // snapshot. A filesystem snapshot holds the whole machine, which a tar of
    // the workspace would not, so those sessions stay as they are.
    return settings;
  }
  return workspacePersistence && settings.modalWorkspacePersistence !== workspacePersistence
    ? { ...settings, modalWorkspacePersistence: workspacePersistence }
    : settings;
}

/**
 * Establish from one recovery envelope under an explicit creation policy. The
 * envelope is the lease's box-identity descriptor (the same per-turn `_sandbox`
 * envelope upserted by the turn activity).
 *
 *  - `opts.backendOverride ?? envelope.backendId ?? settings.sandboxBackend`
 *    selects the backend; the client is built for THAT backend (resume-by-id is
 *    fenced to the original provider).
 *  - warm reattach: deserialize the envelope sessionState → client.resume(state)
 *    (no lock; R4-safe). `resume-only` propagates provider NotFound.
 *  - `create-or-restore`: the elected owner may replace a missing warm instance,
 *    or create directly from a cold/null envelope. Only the holder lease
 *    admission elected may create, so this mode requires its
 *    SandboxCreateAdmission.
 */
export async function establishSandboxSessionFromEnvelope(
  settings: Settings,
  envelope: Record<string, unknown> | null,
  opts: EstablishSandboxSessionOptions,
): Promise<EstablishedSandboxSession> {
  const admission = opts.recovery === "create-or-restore" ? opts.admission : null;
  // Checked at run time too: an untyped caller must not create unadmitted.
  if (opts.recovery === "create-or-restore" && !admission) {
    throw new SandboxCreateNotAdmittedError(
      opts.backendOverride ??
        (envelope?.backendId as string | undefined) ??
        settings.sandboxBackend,
    );
  }
  return await establishAdmittedSandboxSession(settings, envelope, { ...opts, admission });
}

/** How establishSandboxSessionFromEnvelope may reach a box: `resume-only`
 * never creates one; `create-or-restore` may, and requires the
 * SandboxCreateAdmission lease admission issued to the elected spawner. */
export type EstablishSandboxSessionOptions = EstablishSandboxSessionCommonOptions &
  (
    | { recovery: "resume-only" }
    | {
        recovery: "create-or-restore";
        /** The permission to create this box (AcquireLeaseResult spawner's
         * createAdmission). A compute sandbox's agent is enrolled under its
         * lease identity. */
        admission: SandboxCreateAdmission;
      }
  );

type EstablishSandboxSessionCommonOptions = {
  sessionId: string;
  loadHostWorkspaceArchive?: (ref: WorkspaceArchiveObjectRef) => Promise<WorkspaceArchiveSpool>;
  backendOverride?: SandboxBackend;
  environment?: Record<string, string>;
  onSandboxCreated?: SandboxCreatedCallback;
  /** Durable lease owners fence the attempt before invoking a provider create.
   * Called for each physical attempt, including logical-image fallback. A
   * rejected hook prevents dispatch; a lost create reply is never permission
   * to invoke the fallback under the same unresolved operation. */
  onBeforeSandboxCreate?: (
    settings: Settings,
    intent?: ModalCreateIntent,
    providerContext?: unknown,
  ) => Promise<void>;
  /** Called after archive hydration but immediately before the exact workspace
   * fingerprint probe. Lease-aware callers persist `verifying` here so a box
   * is never observable as ready while verification is in flight. */
  onWorkspaceRestoreVerifying?: (descriptor: WorkspaceArchiveDescriptor) => Promise<void>;
  metrics?: RuntimeMetricsHooks;
  /** Exact pre-optimization sandbox settings. When a provider-immutable rig
   * image is missing, retry from this logical image identity rather than
   * guessing from a possibly absent tag or falling through to provider
   * defaults. */
  logicalFallbackSettings?: Settings;
  /** Isolated conformance-test/embedding seam. Ordinary runtime callers use
   * the validated provider registry. */
  clientFactory?: (
    backend: SandboxBackend,
    settings: Settings,
    environment: Record<string, string>,
  ) => unknown;
};

/** The lease a created compute box's agent is enrolled under. */
function computeCreateIdentity(admission: SandboxCreateAdmission): ComputeCreateIdentity {
  return {
    accountId: admission.accountId,
    workspaceId: admission.workspaceId,
    sandboxGroupId: admission.sandboxGroupId,
  };
}

async function establishAdmittedSandboxSession(
  settings: Settings,
  envelope: Record<string, unknown> | null,
  opts: EstablishSandboxSessionCommonOptions & {
    recovery: "create-or-restore" | "resume-only";
    admission: SandboxCreateAdmission | null;
  },
): Promise<EstablishedSandboxSession> {
  const envelopeBackend =
    typeof envelope?.backendId === "string" ? (envelope.backendId as SandboxBackend) : undefined;
  const backend =
    opts.backendOverride ?? envelopeBackend ?? (settings.sandboxBackend as SandboxBackend);
  const createImageSource =
    backend === "modal" && settings.modalImageId ? "provider_immutable" : "logical";
  const environment = opts.environment ?? collectSandboxEnvironment(settings);
  const client = (
    opts.clientFactory
      ? opts.clientFactory(backend, settings, environment)
      : createSandboxClientForBackend(backend, settings, environment, opts.metrics)
  ) as ResumeCapableClient | undefined;
  if (!client) {
    throw new SandboxConfigError(
      backend,
      `Cannot establish a sandbox session for backend "${backend}" (no client; sandboxBackend=none?)`,
    );
  }
  if (opts.recovery === "create-or-restore" && !client.create) {
    throw new SandboxConfigError(backend, `Sandbox backend "${backend}" does not support create()`);
  }

  // The manifest the box is CREATED with. Its `environment` must equal the
  // environment the agent declares for this run (buildManifest's `environment`),
  // because the SDK injects this box NON-OWNED and a live box keeps the
  // environment it was created with (the SDK never applies an environment delta
  // to a provided session; Opengeni's agents-core patch keeps the live one
  // instead of refusing the run), so the agent's manifest describes the box only
  // when they match. Lazy directory recording also needs them equal. The client's
  // constructor `env` materializes the RUNTIME env but does NOT populate
  // `manifest.environment` (a bare create() yields `new Manifest()` with an empty
  // environment), so the manifest env must be set here explicitly. `root` is left
  // to default to "/workspace" to match buildManifest's declared root (the
  // root-delta guard). The caller threads `opts.environment` = the SAME object
  // passed to runtime.buildAgent, so current==target.
  const createManifest = { environment };

  // The serialized provider state the box was last persisted as. The envelope
  // shape is the per-turn `_sandbox` entry; its `sessionState` is the provider
  // payload deserializeSandboxSessionStateEnvelope re-hydrates.
  const envelopeSessionState =
    envelope && typeof envelope === "object"
      ? (envelope as { sessionState?: unknown }).sessionState
      : undefined;

  // The persisted /workspace snapshot the reaper folded onto the lease envelope
  // (sandbox-file-persistence). Present on a re-warm whose box was drain-persisted:
  //   - WARM reattach NotFound path (box gone, full envelope still has sandboxId);
  //   - COLD lease re-warm (confirmDrainCold preserved a MINIMAL archive-only
  //     envelope `{ sessionState: { workspaceArchive } }` — NO sandboxId, so the
  //     warm-reattach branch must NOT try resume()-by-id; it cold-creates+hydrates).
  const archiveState =
    envelopeSessionState && typeof envelopeSessionState === "object"
      ? (envelopeSessionState as {
          workspaceArchive?: unknown;
          workspaceArchiveRef?: unknown;
          workspaceArchiveMeta?: unknown;
        })
      : undefined;
  // Exactly one selected revision is restored. A present archive without its
  // revision/hash/tree descriptor is not recoverable truth and fails before any
  // provider create. `workspaceArchivePrev` is retained for explicit future
  // operator selection, never silently substituted in this attempt.
  const workspaceArchiveBase64 = archiveState?.workspaceArchive;
  const workspaceArchiveMetadata = archiveState?.workspaceArchiveMeta;

  // Create one destination directly from a Modal filesystem snapshot; other
  // archive protocols hydrate the fresh destination. No archive is valid only
  // for a genuinely new workspace; callers select and verify an exact archive before
  // entering this seam. This is the SOLE archive-replay path, shared by the
  // NotFound warm-reattach path and the cold-restore branch (b) below.
  const coldRestore = async (resumeFallbackState?: unknown): Promise<EstablishedSandboxSession> => {
    // Only the holder lease admission elected may create a box.
    const admission = opts.admission;
    if (!admission) throw new SandboxCreateNotAdmittedError(backend);
    // Parse/verify lazily: a warm resume-by-id does not consume its retained
    // archive, so a legacy live box remains resumable. Creation/restoration is
    // the boundary that requires complete durable metadata.
    let workspaceArchive: RestoreWorkspaceArchive | null = readVerifiedWorkspaceArchive(
      workspaceArchiveBase64,
      workspaceArchiveMetadata,
    );
    const objectRef = parseWorkspaceArchiveObjectRef(archiveState?.workspaceArchiveRef);
    const objectDescriptor = parseWorkspaceArchiveDescriptor(workspaceArchiveMetadata);
    const hostProjection =
      objectDescriptor?.version === 1 &&
      objectDescriptor.workspace.projection === "sdk_local_archive_v1";
    if (
      objectRef &&
      objectDescriptor?.version === 1 &&
      (!hostProjection || process.platform === "linux") &&
      opts.loadHostWorkspaceArchive
    ) {
      // Every object-storage tar is read through a verified disk spool, never
      // one in-memory buffer. Local/Docker restore a host-backed archive
      // natively. Any other backend hydrates a portable tar converted from it,
      // so a deployment that changes sandbox backend can still continue chats
      // archived before the change. A portable tar streams from the spool into
      // a session that can extract a stream.
      if (
        objectRef.sha256 !== objectDescriptor.archiveSha256 ||
        objectRef.bytes !== objectDescriptor.archiveBytes
      ) {
        throw new WorkspaceArchiveIntegrityError(
          hostProjection ? "archive_metadata_invalid" : "archive_hash_mismatch",
          "Workspace archive object reference does not match its descriptor",
        );
      }
      workspaceArchive = { kind: "host_spool", descriptor: objectDescriptor, ref: objectRef };
    }
    const hostBackedBackend = backend === "local" || backend === "docker";
    if (objectRef && !workspaceArchive) {
      throw new WorkspaceArchiveIntegrityError(
        "archive_hydration_failed",
        "Selected workspace archive object has no supported restore loader",
      );
    }
    let hostSpool: WorkspaceArchiveSpool | undefined;
    try {
      // Preserve the pre-create integrity boundary used by inline archives.
      // A missing/corrupt object must not create a provider just to delete it.
      if (workspaceArchive?.kind === "host_spool") {
        hostSpool = await opts.loadHostWorkspaceArchive!(workspaceArchive.ref);
        if (
          hostSpool.sha256 !== workspaceArchive.descriptor.archiveSha256 ||
          hostSpool.byteSize !== workspaceArchive.descriptor.archiveBytes
        ) {
          throw new WorkspaceArchiveIntegrityError(
            "archive_hash_mismatch",
            "Downloaded workspace archive does not match its descriptor",
          );
        }
      }
      // The selected native artifact is the durable authority for its restore
      // protocol: a mode rollout must not make an older, verified Modal
      // snapshot impossible to hydrate. The process setting governs what the
      // destination saves from then on only where that is safe (tar after a
      // directory snapshot); otherwise the destination keeps the artifact's mode.
      const restoreSettings = settingsForWorkspaceArchiveRestore(
        backend,
        settings,
        workspaceArchive,
      );
      const createdFromFilesystemSnapshot =
        backend === "modal" &&
        workspaceArchive?.kind === "provider_snapshot" &&
        workspaceArchive.nativeSnapshot?.provider === "modal_snapshot_filesystem";
      const restoreImageSource = createdFromFilesystemSnapshot
        ? "provider_immutable"
        : createImageSource;
      // Resolve only the image this create will use. A retained filesystem
      // snapshot must not depend on the availability of today's registry image
      // or its secret. Rebuild the Modal client after registry resolution so
      // fresh/directory creates receive the resolved private-image selector.
      if (backend === "modal" && !opts.clientFactory) {
        await ensureModalRegistryImage(restoreSettings);
      }
      const restoreClient =
        restoreSettings === settings && (backend !== "modal" || opts.clientFactory)
          ? client
          : ((opts.clientFactory
              ? opts.clientFactory(backend, restoreSettings, environment)
              : createSandboxClientForBackend(
                  backend,
                  restoreSettings,
                  environment,
                  opts.metrics,
                )) as ResumeCapableClient | undefined);
      if (!restoreClient?.create) {
        throw new SandboxConfigError(
          backend,
          `Sandbox backend "${backend}" does not support fresh archive restoration`,
        );
      }
      let createdClient = restoreClient;
      let attributedDuringCreate = false;
      let providerDispatchAttempted = false;
      const createWithAttribution = async (
        candidate: ResumeCapableClient,
        createSettings: Settings,
      ) => {
        if (candidate.createWithLifecycle && opts.onBeforeSandboxCreate) {
          return await candidate.createWithLifecycle(
            { manifest: createManifest },
            {
              beforeDispatch: async (intent, providerContext) => {
                providerDispatchAttempted = true;
                await opts.onBeforeSandboxCreate!(createSettings, intent, providerContext);
              },
              onCreated: async (session) => {
                const instanceId = readInstanceId(backend, session);
                if (!instanceId) throw new Error("Modal provider receipt has no physical identity");
                await opts.onSandboxCreated?.({
                  client: candidate,
                  session,
                  sessionState: (session as { state?: unknown }).state ?? resumeFallbackState,
                  instanceId,
                  backendId: candidate.backendId,
                });
                attributedDuringCreate = true;
              },
            },
          );
        }
        // Non-Modal providers and isolated client-factory fixtures retain their
        // ordinary admission hook. Production Modal requires the wire intent.
        await opts.onBeforeSandboxCreate?.(createSettings);
        if (backend === "compute") {
          return await candidate.create!(
            { manifest: createManifest },
            { opengeniCreateIdentity: computeCreateIdentity(admission) },
          );
        }
        return await candidate.create!({ manifest: createManifest });
      };
      const createStarted = Date.now();
      let restored: Awaited<ReturnType<NonNullable<typeof restoreClient.create>>>;
      try {
        restored = await createWithAttribution(restoreClient, restoreSettings);
        recordSandboxCreateMetric(
          opts.metrics,
          restoreClient.backendId,
          restoreImageSource,
          "completed",
          createStarted,
        );
      } catch (error) {
        recordSandboxCreateMetric(
          opts.metrics,
          restoreClient.backendId,
          restoreImageSource,
          "failed",
          createStarted,
        );
        recordSandboxProviderApiThrottleMetric(
          opts.metrics,
          restoreClient.backendId,
          "create",
          error,
        );
        if (providerDispatchAttempted) {
          // Preserve the actual failure (including a known cleanup/setup
          // failure); the durable receipt decides whether outcome is unknown.
          throw error;
        }
        if (
          createdFromFilesystemSnapshot ||
          createImageSource !== "provider_immutable" ||
          backend !== "modal" ||
          !isProviderSandboxNotFoundError(restoreClient.backendId, error)
        ) {
          throw error;
        }
        const fallbackBaseSettings =
          opts.logicalFallbackSettings ??
          (settings.modalImageRef ? { ...settings, modalImageId: undefined } : null);
        if (!fallbackBaseSettings) {
          // An ID-only logical base is supported. Without the exact pre-selection
          // settings, clearing the optimized ID would silently boot Modal's
          // default image, so fail closed instead of changing the rig base.
          throw error;
        }
        const fallbackSettings = settingsForWorkspaceArchiveRestore(
          backend,
          fallbackBaseSettings,
          workspaceArchive,
        );
        await ensureModalRegistryImage(fallbackSettings);
        const fallbackClient = (
          opts.clientFactory
            ? opts.clientFactory(backend, fallbackSettings, environment)
            : createSandboxClientForBackend(backend, fallbackSettings, environment, opts.metrics)
        ) as ResumeCapableClient | undefined;
        if (!fallbackClient?.create) {
          throw new SandboxConfigError(
            backend,
            "Modal logical-image fallback does not support fresh creation",
          );
        }
        const fallbackStarted = Date.now();
        try {
          restored = await createWithAttribution(fallbackClient, fallbackSettings);
          recordSandboxCreateMetric(
            opts.metrics,
            fallbackClient.backendId,
            "logical",
            "completed",
            fallbackStarted,
          );
          createdClient = fallbackClient;
        } catch (fallbackError) {
          recordSandboxCreateMetric(
            opts.metrics,
            fallbackClient.backendId,
            "logical",
            "failed",
            fallbackStarted,
          );
          recordSandboxProviderApiThrottleMetric(
            opts.metrics,
            fallbackClient.backendId,
            "create",
            fallbackError,
          );
          throw fallbackError;
        }
      }
      let restoredState = (restored as { state?: unknown }).state;
      const restoredInstanceId = readInstanceId(backend, restored);
      if (!restoredInstanceId) {
        await terminateCreatedSandbox(createdClient, restored, restoredState);
        throw new SandboxConfigError(
          backend,
          `Sandbox backend "${backend}" created a handle without its declared provider identity`,
        );
      }
      let established: EstablishedSandboxSession = {
        client: createdClient,
        session: restored,
        sessionState: restoredState ?? resumeFallbackState,
        instanceId: restoredInstanceId,
        backendId: createdClient.backendId,
      };
      if (opts.onSandboxCreated && !attributedDuringCreate) {
        try {
          await opts.onSandboxCreated(established);
        } catch (createCallbackError) {
          await terminateCreatedSandbox(createdClient, restored, restoredState);
          throw createCallbackError;
        }
      }
      let hydrationApplied = false;
      // A host-backed archive hydrated into a remote sandbox: what the converted
      // tar materializes, verified after hydration instead of the archive's
      // host-only fingerprint projection.
      let portableContents: PortableWorkspaceTar["contents"] | null = null;
      if (workspaceArchive) {
        const hydrate = (restored as { hydrateWorkspace?: (data: Uint8Array) => Promise<void> })
          .hydrateWorkspace;
        const spooledHostProjection =
          workspaceArchive.kind === "host_spool" &&
          workspaceArchive.descriptor.workspace.projection === "sdk_local_archive_v1";
        // A portable tar read from object storage streams into a session that
        // can extract a stream; any other session hydrates it from memory.
        const tarStream =
          workspaceArchive.kind === "host_spool" && !spooledHostProjection
            ? workspaceTarStreamSession(restored)
            : null;
        if (
          !createdFromFilesystemSnapshot &&
          !(spooledHostProjection && hostBackedBackend) &&
          !tarStream &&
          typeof hydrate !== "function"
        ) {
          await terminateCreatedSandbox(createdClient, restored, restoredState);
          throw new WorkspaceArchiveIntegrityError(
            "archive_hydration_failed",
            `sandbox backend ${createdClient.backendId} cannot hydrate selected archive revision ${workspaceArchive.descriptor.revision}`,
          );
        }
        try {
          if (
            createdFromFilesystemSnapshot &&
            (restoredState as { imageId?: unknown } | undefined)?.imageId !==
              restoreSettings.modalImageId
          ) {
            throw new WorkspaceArchiveIntegrityError(
              "archive_hydration_failed",
              "Modal destination did not boot the selected filesystem snapshot",
            );
          }
          // Directory/tar hydration operates on the attributed destination.
          if (spooledHostProjection && hostBackedBackend) {
            // This is the exact newly-created, unpublished destination. The lease
            // restore fence must exclude admitted writers until verification ends;
            // descriptor-relative filesystem access alone is not writer isolation.
            const root = (restored as { state?: { workspaceRootPath?: unknown } }).state
              ?.workspaceRootPath;
            if (typeof root !== "string")
              throw new WorkspaceArchiveIntegrityError(
                "archive_hydration_failed",
                "Host archive restore has no exact workspace root",
              );
            await restoreHostWorkspaceArchive(root, hostSpool!, {
              archiveLimits: Reflect.get(restored as object, "archiveLimits"),
            });
          } else if (workspaceArchive.kind === "host_spool" && spooledHostProjection) {
            const portable = await convertHostWorkspaceArchiveToTar(hostSpool!, {
              excludedPaths: workspaceArchiveExcludedPaths(restored),
              mtimeSeconds: Date.parse(workspaceArchive.descriptor.capturedAt) / 1000,
            });
            // The descriptor was fingerprinted from the source tree when it was
            // captured; the archive must still be exactly that tree.
            const expected = workspaceArchive.descriptor.workspace;
            if (
              portable.fingerprint.sha256 !== expected.sha256 ||
              portable.fingerprint.entryCount !== expected.entryCount ||
              portable.fingerprint.fileCount !== expected.fileCount ||
              portable.fingerprint.totalFileBytes !== expected.totalFileBytes
            ) {
              throw new WorkspaceArchiveIntegrityError(
                "archive_hash_mismatch",
                `workspace archive revision ${workspaceArchive.descriptor.revision} does not match its recorded fingerprint`,
              );
            }
            await hydrate!.call(restored, portable.bytes);
            portableContents = portable.contents;
          } else if (workspaceArchive.kind === "host_spool") {
            // A portable tar from object storage: the spool was verified
            // against the descriptor before create, and the stream re-hashes
            // what it forwards, so a changed spool still fails closed.
            if (tarStream) {
              await hydrateWorkspaceTarStreamFromSpool(
                tarStream,
                hostSpool!,
                workspaceArchive.descriptor,
                {
                  rejectRelPaths: workspaceTarProtectedPaths(restored),
                  archiveLimits: Reflect.get(restored as object, "archiveLimits"),
                },
              );
            } else {
              await hydrate!.call(restored, await readWorkspaceArchiveSpool(hostSpool!));
            }
          } else if (!createdFromFilesystemSnapshot) {
            await hydrate!.call(restored, workspaceArchive.bytes);
          }
        } catch (error) {
          await terminateCreatedSandbox(
            createdClient,
            restored,
            (restored as { state?: unknown }).state,
          );
          if (error instanceof WorkspaceArchiveIntegrityError) throw error;
          // The caller only sees the wrapped code; say here why it failed.
          console.warn(
            `[sandbox] cold-restore hydration failed for revision ${workspaceArchive.descriptor.revision}: ${workspaceArchiveHydrationFailureSummary(error)}`,
          );
          throw new WorkspaceArchiveIntegrityError(
            "archive_hydration_failed",
            `failed to hydrate selected workspace archive revision ${workspaceArchive.descriptor.revision}`,
            { retryable: true, cause: error },
          );
        }
        // Defend against a backend replacing its provider during hydration.
        // Attribute the newly-active identity immediately,
        // before restore-state marking, fingerprint verification, or any caller
        // can publish the box warm. The callback is the durable lease/tagging
        // boundary; if it cannot persist the replacement, the caller fails closed
        // and this exact replacement is terminated below.
        const hydratedState = (restored as { state?: unknown }).state;
        const hydratedInstanceId = readInstanceId(backend, restored);
        if (!hydratedInstanceId) {
          await terminateCreatedSandbox(createdClient, restored, hydratedState);
          throw new SandboxConfigError(
            backend,
            `Sandbox backend "${backend}" hydrated a handle without its declared provider identity`,
          );
        }
        if (hydratedInstanceId !== established.instanceId) {
          established = {
            client: createdClient,
            session: restored,
            sessionState: hydratedState ?? resumeFallbackState,
            instanceId: hydratedInstanceId,
            backendId: createdClient.backendId,
          };
          if (opts.onSandboxCreated) {
            try {
              await opts.onSandboxCreated(established);
            } catch (createCallbackError) {
              await terminateCreatedSandbox(createdClient, restored, hydratedState);
              throw createCallbackError;
            }
          }
        }
        if (opts.onWorkspaceRestoreVerifying) {
          try {
            await opts.onWorkspaceRestoreVerifying(workspaceArchive.descriptor);
          } catch (error) {
            await terminateCreatedSandbox(
              createdClient,
              restored,
              (restored as { state?: unknown }).state,
            );
            throw error;
          }
        }
        // Native provider snapshots are restored by their exact opaque receipt.
        // Opengeni verifies receipt identity/hash before hydration, but it must not
        // impose a tar/inode equivalence contract on the provider's filesystem
        // image. Tar archives remain content-verified after hydration.
        if (workspaceArchive.kind === "tar" || workspaceArchive.kind === "host_spool") {
          try {
            if (portableContents) {
              await verifyRestoredWorkspaceContents(
                restored,
                portableContents,
                workspaceArchive.descriptor.revision,
              );
            } else {
              await verifyRestoredWorkspace(restored, workspaceArchive.descriptor);
            }
          } catch (error) {
            await terminateCreatedSandbox(
              createdClient,
              restored,
              (restored as { state?: unknown }).state,
            );
            if (error instanceof WorkspaceArchiveIntegrityError) throw error;
            throw new WorkspaceArchiveIntegrityError(
              "workspace_fingerprint_unavailable",
              `failed to verify selected workspace archive revision ${workspaceArchive.descriptor.revision}`,
              { retryable: true },
            );
          }
        }
        hydrationApplied = true;
        console.info(
          `[sandbox] cold-restore applied ${workspaceArchive.kind === "provider_snapshot" ? "native snapshot receipt" : "verified tar archive"} revision ${workspaceArchive.descriptor.revision}`,
        );
      }
      restoredState = (restored as { state?: unknown }).state;
      const finalInstanceId = readInstanceId(backend, restored);
      if (!finalInstanceId) {
        await terminateCreatedSandbox(createdClient, restored, restoredState);
        throw new SandboxConfigError(
          backend,
          `Sandbox backend "${backend}" returned a handle without its declared provider identity`,
        );
      }
      return {
        client: createdClient,
        session: restored,
        sessionState: restoredState ?? resumeFallbackState,
        instanceId: finalInstanceId,
        backendId: createdClient.backendId,
        origin: hydrationApplied ? ("restored" as const) : ("created" as const),
        ...(workspaceArchive ? { restoredArchive: workspaceArchive.descriptor } : {}),
      };
    } finally {
      await hostSpool?.dispose().catch(() => {
        // Cleanup must not discard a successfully established provider handle
        // or replace the authoritative restore failure with a filesystem error.
        console.warn("workspace archive download spool cleanup failed");
      });
    }
  };

  // Does the envelope carry a RESUMABLE box id (warm reattach), or only a
  // restorable archive (cold lease)? Archive-only state is not resumable: the
  // provider's deserialize/resume path would reject it before Opengeni could
  // cold-restore. New envelopes use the stable Opengeni identity; legacy SDK
  // provider keys remain readable during rollout.
  const persistedInstanceId = assertConsistentSandboxProviderIdentity(backend, envelope);
  const hasResumableInstance = persistedInstanceId !== null;

  // (a) WARM REATTACH BY ID — only when the envelope carries a resumable box id.
  if (
    hasResumableInstance &&
    envelopeSessionState &&
    client.resume &&
    client.deserializeSessionState
  ) {
    let resumedState: unknown;
    try {
      resumedState = await deserializeSandboxSessionStateEnvelope(
        client as unknown as SandboxClient,
        envelopeSessionState,
        persistedInstanceId,
      );
    } catch (error) {
      throw new SandboxConfigError(
        backend,
        `Failed to deserialize sandbox resume envelope for backend "${backend}": ${errorMessage(error)}`,
      );
    }
    if (resumedState !== undefined) {
      const providerContinuity =
        opts.recovery === "create-or-restore"
          ? parsedEnvelopeContinuity(backend, envelope, resumedState, persistedInstanceId)
          : null;
      try {
        const resumed = await resumeExactSandboxSession(
          client,
          backend,
          resumedState,
          persistedInstanceId,
          providerContinuity ? { continuity: providerContinuity } : undefined,
        );
        const established: EstablishedSandboxSession = {
          client,
          session: resumed.session,
          sessionState: resumed.sessionState,
          instanceId: resumed.instanceId,
          backendId: client.backendId,
          origin: "resumed",
          ...(resumed.providerContinuity ? { providerContinuity: resumed.providerContinuity } : {}),
          ...(resumed.instanceId !== persistedInstanceId
            ? { lostInstanceId: persistedInstanceId }
            : {}),
        };
        // A continuity resume occurs only on a lease's unique warming owner.
        // Attribute the restarted/adopted wrapper before returning exactly as
        // for a fresh create; failure discards the wrapper but preserves the
        // durable workspace for the next owner.
        if (resumed.providerContinuity && opts.onSandboxCreated) {
          try {
            await opts.onSandboxCreated(established);
          } catch (error) {
            await terminateUnpublishedSandboxSession(established).catch(() => undefined);
            throw error;
          }
        }
        return established;
      } catch (error) {
        // Attached callers never own replacement. Propagate the provider
        // NotFound so their lease-aware caller can atomically mark this exact
        // warm epoch/instance cold and re-enter normal admission. Only the
        // cold->warming winner may replace the missing box.
        if (
          !isProviderSandboxNotFoundError(client.backendId, error) ||
          opts.recovery === "resume-only"
        ) {
          throw error;
        }
        // COLD-RESTORE: the box is genuinely gone. Modal does NOT restore via
        // create({ snapshot }) — passing `snapshot` to ModalSandboxClient.create()
        // THROWS (assertCoreSnapshotUnsupported). Modal's real persistence is an
        // OPAQUE ARCHIVE captured by session.persistWorkspace() at drain/turn-
        // snapshot time and folded onto the lease envelope
        // (sandbox-file-persistence). The shared coldRestore() seam creates a
        // fresh box and replays that archive. `lostInstanceId` carries the gone
        // box's id so the caller can emit the durable sandbox.box.lost event.
        if (
          providerContinuity &&
          (typeof workspaceArchiveBase64 !== "string" || workspaceArchiveBase64.length === 0)
        ) {
          throw new SandboxProviderContinuityUnavailableError(backend, persistedInstanceId, false, {
            cause: error,
          });
        }
        let restoredSession: EstablishedSandboxSession;
        try {
          restoredSession = await coldRestore(resumedState);
        } catch (restoreError) {
          if (!providerContinuity) throw restoreError;
          throw new SandboxProviderContinuityUnavailableError(
            backend,
            persistedInstanceId,
            restoreError instanceof WorkspaceArchiveIntegrityError ? restoreError.retryable : true,
            { cause: restoreError },
          );
        }
        return persistedInstanceId
          ? { ...restoredSession, lostInstanceId: persistedInstanceId }
          : restoredSession;
      }
    }
  }

  // (b) COLD SESSION / COLD LEASE — no resumable box id. create() a fresh box, and
  // if the envelope carries a persisted /workspace snapshot (the archive-only
  // envelope confirmDrainCold preserves across draining->cold), replay it so
  // /workspace survives the box churn (sandbox-file-persistence). No archive -> a
  // clean empty box (a never-warmed session).
  if (opts.recovery === "resume-only") {
    throw new SandboxResumeStateUnavailableError(backend);
  }
  return await coldRestore();
}

function recordSandboxCreateMetric(
  metrics: RuntimeMetricsHooks | undefined,
  backend: string,
  imageSource: "logical" | "provider_immutable",
  outcome: "completed" | "failed",
  startedMs: number,
): void {
  try {
    metrics?.onSandboxCreate?.({
      backend,
      imageSource,
      outcome,
      durationSeconds: Math.max(0, (Date.now() - startedMs) / 1000),
    });
  } catch {
    // Metrics emission must not affect sandbox lifecycle.
  }
}

function recordSandboxProviderApiThrottleMetric(
  metrics: RuntimeMetricsHooks | undefined,
  backend: string,
  operation: "create" | "renew",
  error: unknown,
): void {
  if (!isProviderApiThrottleError(error)) return;
  try {
    metrics?.onSandboxProviderApiThrottle?.({ backend, operation });
  } catch {
    // Metrics emission must not affect sandbox lifecycle.
  }
}

// A client that can SERIALIZE a live session state back to the persistable
// envelope form (the inverse of deserializeSessionState). Narrowed so the leaf
// stays agent-loop-free.
type SerializeCapableClient = {
  backendId: string;
  serializeSessionState?: (state: unknown, options?: unknown) => Promise<Record<string, unknown>>;
};

/**
 * Fold a freshly-established (or resumed) sandbox session into the persistable
 * `resume_state` envelope the lease stores — the SAME `{ backendId, sessionState }`
 * shape `establishSandboxSessionFromEnvelope` consumes to RESUME BY ID. The
 * API-direct control plane (viewer attach / Channel-A) MUST persist this onto the
 * lease at warm-commit time, or a later op (which reads the lease's resume_state)
 * has nothing to resume from and COLD-CREATES A RIVAL BOX — the box-churn the
 * prove-it surfaced (fs.write then fs.read 404'd on a different box; N Channel-A
 * ops leaked N boxes). Returns null when the client cannot serialize (the caller
 * stores null and the box rides the provider idle-timeout — no rival spawn, just
 * no warm-reattach).
 */
export async function serializeEstablishedSandboxEnvelope(
  established: EstablishedSandboxSession,
): Promise<Record<string, unknown> | null> {
  const client = established.client as SerializeCapableClient | undefined;
  if (!client || typeof client.serializeSessionState !== "function") {
    return null;
  }
  if (established.sessionState === undefined || established.sessionState === null) {
    return null;
  }
  try {
    // serializeSessionState returns the PERSISTABLE FLAT provider state — for
    // Modal `{ sandboxId, appName, imageTag, manifest(serialized),
    // configuredExposedPorts, ... }` (sandboxId preserved via `...state`).
    const serialized = await client.serializeSessionState(established.sessionState);

    // deserializeSandboxSessionStateEnvelope expects the lease-envelope shape
    // `{ providerState, manifest, snapshot?, exposedPorts?, workspaceReady }` and
    // rehydrates `{ ...providerState, manifest, snapshot?, exposedPorts?,
    // workspaceReady }`. So the FLAT serialized state must be nested under
    // `providerState` (and manifest/ports lifted), or sandboxId is dropped on the
    // round-trip and resume() throws "requires a persisted sandboxId". SDK-owned
    // envelope fields are removed from providerState after lifting; providers can
    // return live Manifest instances there, and deserialization overlays the
    // authoritative manifest anyway. configuredExposedPorts is provider
    // configuration/state, not the SDK's port-keyed endpoint record, so it must
    // never be lifted.
    const flat = serialized as Record<string, unknown>;
    const backend = sandboxBackendForSdkBackendId(established.backendId) ?? established.backendId;
    const serializedInstanceId = liveProviderInstanceIdFromState(backend, flat);
    if (!serializedInstanceId || serializedInstanceId !== established.instanceId) {
      return null;
    }
    const manifest = serializeSdkManifestForEnvelope(flat.manifest);
    const exposedPorts = runStateExposedPortsRecord(flat.exposedPorts);
    const sessionState: Record<string, unknown> = {
      providerState: providerStateWithoutDuplicateManifest(flat),
      ...(manifest !== undefined ? { manifest } : {}),
      ...(exposedPorts !== undefined ? { exposedPorts } : {}),
      workspaceReady: true,
    };
    return {
      backendId: established.backendId,
      [OPENGENI_SANDBOX_PROVIDER_INSTANCE_ID_FIELD]: established.instanceId,
      sessionState,
    };
  } catch {
    // A serialize failure must NOT fail the attach/op; we just lose warm-reattach
    // for this box (it stays resumable-by-instance only via the next cold path).
    return null;
  }
}

/**
 * Whether a replacement envelope contains a provider-resumable identity. An
 * archive-only envelope is intentionally valid recovery metadata, but it is
 * never proof that the newly-created provider box can be resumed or attached.
 */
export function hasPersistableSandboxProviderIdentity(
  envelope: Record<string, unknown> | null | undefined,
  backend?: SandboxBackend | string,
): envelope is Record<string, unknown> {
  try {
    const resolvedBackend =
      backend ??
      (typeof envelope?.backendId === "string"
        ? (sandboxBackendForSdkBackendId(envelope.backendId) ?? envelope.backendId)
        : undefined);
    return resolvedBackend
      ? assertConsistentSandboxProviderIdentity(resolvedBackend, envelope) !== null
      : sandboxProviderInstanceIdFromEnvelope(envelope) !== null;
  } catch {
    return false;
  }
}

/** A replacement provider may not be published warm without a resumable
 * identity. Archive-only state is retained only when the caller rolls back to
 * cold and needs the verified workspace bytes for the next attempt. */
export class SandboxReplacementProviderStateError extends Error {
  readonly code = "replacement_provider_state_unpersistable" as const;

  constructor(public readonly backend: string) {
    super(
      `sandbox backend "${backend}" replacement provider state could not be serialized; refusing to publish an attachable lease`,
    );
    this.name = "SandboxReplacementProviderStateError";
  }
}

export function requirePersistableReplacementSandboxEnvelope(
  envelope: Record<string, unknown> | null,
  backend: string,
): Record<string, unknown> {
  const providerInstanceId = assertConsistentSandboxProviderIdentity(backend, envelope);
  if (!envelope || !providerInstanceId) {
    throw new SandboxReplacementProviderStateError(backend);
  }
  return envelope;
}

const DURABLE_WORKSPACE_ARCHIVE_FIELDS = [
  "workspaceArchive",
  "workspaceArchiveMeta",
  "workspaceArchiveRef",
  "workspaceArchivePrev",
  "workspaceArchivePrevMeta",
  "workspaceArchivePrevRef",
  "workspaceArchiveAt",
] as const;

function durableWorkspaceArchiveFields(
  envelope: Record<string, unknown> | null,
): Record<string, unknown> | null {
  const sessionState =
    envelope?.sessionState && typeof envelope.sessionState === "object"
      ? (envelope.sessionState as Record<string, unknown>)
      : null;
  if (!sessionState) return null;
  const archiveRef = parseWorkspaceArchiveObjectRef(sessionState.workspaceArchiveRef);
  const previousRef = parseWorkspaceArchiveObjectRef(sessionState.workspaceArchivePrevRef);
  const hasInline =
    typeof sessionState.workspaceArchive === "string" && sessionState.workspaceArchive.length > 0;
  const hasPreviousInline =
    typeof sessionState.workspaceArchivePrev === "string" &&
    sessionState.workspaceArchivePrev.length > 0;
  if (!hasInline && !archiveRef && !hasPreviousInline && !previousRef) {
    return null;
  }
  const fields: Record<string, unknown> = {};
  for (const key of DURABLE_WORKSPACE_ARCHIVE_FIELDS) {
    if (sessionState[key] !== undefined && sessionState[key] !== null) {
      fields[key] = sessionState[key];
    }
  }
  return omitInlineWorkspaceArchiveWhenObjectRefPresent(fields);
}

/**
 * Build the only resume envelope that may be published for a newly-created
 * replacement sandbox. Historical state contributes durable archive pointers
 * only; it can never substitute for serialization of the replacement's provider
 * identity. If replacement serialization is unavailable or fails, publication
 * keeps an archive-only envelope (when one exists) or null. The new instance id
 * remains separately fenced on the lease, while later attach/resume fails closed
 * rather than targeting the dead provider that initiated rematerialization.
 */
export async function serializeReplacementSandboxEnvelope(
  established: EstablishedSandboxSession,
  archiveSource: Record<string, unknown> | null,
): Promise<Record<string, unknown> | null> {
  const serialized = await serializeEstablishedSandboxEnvelope(established);
  const archiveFields = durableWorkspaceArchiveFields(archiveSource);
  if (!serialized && !archiveFields) {
    return null;
  }
  const serializedSessionState =
    serialized?.sessionState && typeof serialized.sessionState === "object"
      ? (serialized.sessionState as Record<string, unknown>)
      : {};
  const sessionState: Record<string, unknown> = {
    ...serializedSessionState,
    ...(archiveFields ?? {}),
  };
  // Spread cannot delete keys. Restore inlines that leaked into serialized
  // replacement state must not survive a durable object-storage ref.
  if (parseWorkspaceArchiveObjectRef(sessionState.workspaceArchiveRef)) {
    delete sessionState.workspaceArchive;
  }
  if (parseWorkspaceArchiveObjectRef(sessionState.workspaceArchivePrevRef)) {
    delete sessionState.workspaceArchivePrev;
  }
  return {
    ...(serialized ?? {}),
    // Never inherit a historical backend marker when the replacement could not
    // serialize. The separately-persisted resume_backend_id and this envelope
    // must both describe the replacement.
    backendId: established.backendId,
    sessionState,
  };
}
