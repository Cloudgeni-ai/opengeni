// @opengeni/react/session — session state and pure timeline projection.
//
// This entry deliberately excludes styled components, workbench surfaces, CSS,
// and their optional peers. Hosts keep Opengeni's session semantics while
// rendering their own product UI.

export type {
  EmbeddedFileAttachmentClientLike as FileAttachmentClientLike,
  EmbeddedGoalClientLike as GoalClientLike,
  EmbeddedHumanInputSessionClientLike as HumanInputSessionClientLike,
  EmbeddedSessionLineageClientLike as SessionLineageClientLike,
  EmbeddedSessionMcpApprovalPolicyClientLike as SessionMcpApprovalPolicyClientLike,
  EmbeddedSessionReadClientLike as SessionReadClientLike,
  EmbeddedSessionClientLike as SessionClientLike,
} from "./client";
export type {
  EmbeddedFileAttachmentClientOverride as FileAttachmentClientOverride,
  EmbeddedGoalClientOverride as GoalClientOverride,
  EmbeddedHumanInputClientOverride as HumanInputClientOverride,
  EmbeddedSessionLineageClientOverride as SessionLineageClientOverride,
  EmbeddedSessionMcpApprovalPolicyClientOverride as SessionMcpApprovalPolicyClientOverride,
  EmbeddedSessionReadClientOverride as SessionReadClientOverride,
  EmbeddedSessionClientOverride as ClientOverride,
} from "./session-context";
export { createEmbeddedSessionClient } from "./embedded-session-client";
export { conversationTimeline } from "./conversation-timeline";
export { newConversationErrorMessage } from "./lib/format";
export type {
  ComposerDraftMapContext,
  CreateEmbeddedSessionClientOptions,
} from "./embedded-session-client";

export { useSession, isTitleEvent } from "./hooks/use-session";
export { useRetainedReads } from "./hooks/shared-query";
export { readClientConfig } from "./lib/client-config-read";
export { useSessionConversation } from "./hooks/use-session-conversation";
export { useSessionStartupTimeline } from "./lib/session-startup-timeline";
export {
  useSessionReadAcknowledgement,
  type SessionAttentionClientLike,
  type UseSessionReadAcknowledgementInput,
} from "./hooks/use-session-read-acknowledgement";
export { useNewConversation } from "./hooks/use-new-conversation";
export type {
  NewConversationController,
  UseNewConversationOptions,
  NewConversationCreateOptions,
  CreatedConversation,
} from "./hooks/use-new-conversation";
export type {
  PendingPrompt,
  SessionConversationController,
  UseSessionConversationOptions,
} from "./hooks/use-session-conversation";
export type { UseSessionOptions, UseSessionResult } from "./hooks/use-session";
export { useSessionEvents } from "./hooks/use-session-events";
export type {
  SessionEventsConnectionState,
  UseSessionEventsOptions,
  UseSessionEventsResult,
} from "./hooks/use-session-events/types";
export { createOlderHistoryLoadReceipt } from "./older-history";
export type { OlderHistoryLoader, OlderHistoryLoadReceipt } from "./older-history";
export { useComposer } from "./hooks/use-composer";
export {
  composeSendInput,
  shouldSteerOnKey,
  shouldSubmitOnKey,
  FILE_ONLY_MESSAGE_TEXT,
} from "./hooks/use-composer/send-input";
export { listPendingComposerSendTargets } from "./hooks/use-composer/stored-operations";
export { subscribeComposerSends } from "./hooks/use-composer/send-notifications";
export { STOP_SETTLE_TIMEOUT_MS, useSettlingStop } from "./hooks/use-settling-stop";
export type { PendingComposerSendTarget } from "./hooks/use-composer/stored-operations";
export type {
  ComposerBusySend,
  ComposerControllerState,
  ComposerPolicy,
  ComposerSendExtras,
  ComposerSendOptions,
  ComposerState,
  ComposerStopConfirmation,
  UseComposerOptions,
} from "./hooks/use-composer/types";
export type { InitialComposerDraft } from "./hooks/use-composer/draft-shadow";
export { ConversationSendProvider, useConversationSend } from "./lib/conversation-send";
export type { ConversationSend } from "./lib/conversation-send";
export { uploadScopeForSession, useFileAttachments } from "./hooks/use-file-attachments";
export type {
  FileAttachment,
  UseFileAttachmentsOptions,
  UseFileAttachmentsResult,
} from "./hooks/use-file-attachments";
export {
  isStoredImage,
  readStoredFile,
  readStoredFilePreviewUrl,
  useStoredFilePreview,
  useStoredFiles,
} from "./stored-file-preview";
export type {
  StoredFileClientLike,
  StoredFilePreview,
  StoredFileSource,
  StoredFiles,
} from "./stored-file-preview";
export { useTurnQueue, isTurnQueueEvent } from "./hooks/use-turn-queue";
export { useSteerAllQueued } from "./hooks/use-steer-all-queued";
export type {
  QueueMutationKind,
  QueueRecallResult,
  UseTurnQueueOptions,
  UseTurnQueueResult,
} from "./hooks/use-turn-queue";
export {
  latestRecallableQueuedTurn,
  shouldRecallQueuedOnKey,
  useQueuedPromptRecall,
} from "./hooks/use-queued-prompt-recall";
export type {
  ComposerQueuedRecall,
  QueuedPromptRecallOutcome,
} from "./hooks/use-queued-prompt-recall";
export { useGoal, isGoalEvent } from "./hooks/use-goal";
export type { UseGoalOptions, UseGoalResult } from "./hooks/use-goal";
export { useSessionLineage, isLineageRefreshEvent } from "./hooks/use-session-lineage";
export type {
  UseSessionLineageOptions,
  UseSessionLineageResult,
} from "./hooks/use-session-lineage";
export { useSessionControl } from "./hooks/use-session-control";
export type {
  ApprovalDecisionOptions,
  UseSessionControlOptions,
  UseSessionControlResult,
} from "./hooks/use-session-control";
export {
  isSessionMcpApprovalPolicyEvent,
  useSessionMcpApprovalPolicy,
} from "./hooks/use-session-mcp-approval-policy";
export type {
  UseSessionMcpApprovalPolicyOptions,
  UseSessionMcpApprovalPolicyResult,
} from "./hooks/use-session-mcp-approval-policy";

export {
  approvalsDecidable,
  decidableApprovals,
  approvalsFromRequiresAction,
  projectPendingApprovals,
} from "./approvals";
export type { PendingApproval, StandingApproval } from "./approvals";

export { humanInputRequestFromEvent, projectPendingHumanInputRequests } from "./human-input";
export type { PendingHumanInputRequest } from "./human-input";
export { isHumanInputEvent, useHumanInputRequests } from "./hooks/use-human-input";
export { ANSWER_NOT_USED_MESSAGE, AnswerNotUsedError } from "./answer-not-used";
export type {
  UseHumanInputRequestsOptions,
  UseHumanInputRequestsResult,
} from "./hooks/use-human-input";

export { automationRunOutcomesOnly } from "./timeline/projection/quiet-runs";
export { buildTimeline, toolDisplayName } from "./timeline/projection";
export {
  creditExhaustedFromEvents,
  creditRefusalFromEvents,
} from "./timeline/projection/usage-limits";
export { extractSessionRef } from "./timeline/projection/workers";
export { groupTimeline } from "./timeline/projection/grouping";
export { sessionStatusFromEvents } from "./timeline/projection/session-status";
export { timelineLivePause, timelinePauseSpans } from "./timeline/projection/pauses";
export type { GroupTimelineOptions } from "./timeline/projection/grouping";
export type { TimelineLivePause, TimelinePauseSpan } from "./timeline/projection/pauses";
export { useTimelinePauses } from "./timeline/use-timeline-pauses";
export type {
  ActivityItem,
  AgentMessageItem,
  AuthNeededItem,
  GoalItem,
  HumanInputAnswerSummary,
  HumanInputItem,
  MachineInputBatchItem,
  MachineInputMember,
  MemoryItem,
  NoticeItem,
  ReasoningItem,
  SandboxItem,
  SessionStatusItem,
  SessionUsageLimitStop,
  TimelineGroup,
  TimelineItem,
  TurnOutcome,
  ToolCallItem,
  ToolOutputPreview,
  TurnEndItem,
  TurnStepsItem,
  TurnStepsState,
  TimelineAnnotationSourceDescriptor,
  UserMessageItem,
  WorkerCompletionItem,
  WorkerItem,
} from "./timeline/types";

// Why a message can't start (an admission block, or a chat on somebody else's
// personal machine) and the allowed ways forward, for any renderer. Styled web
// surfaces live in `@opengeni/react/session-ui` (`SessionStartNotice`).
export { useSessionStart } from "./hooks/use-session-start";
export type { UseSessionStartOptions, UseSessionStartResult } from "./hooks/use-session-start";
export {
  allowMachineForChat,
  admissionControlNeedsRefresh,
  admissionRecheckControl,
  currentSessionMachineAccess,
  isMachineComputeSelectable,
  personalMachineCopy,
  recheckSessionAdmission,
  runSavedMessageOnMachine,
  savedMessageApprovedMachines,
  savedMessageMachineChoices,
  sessionAdmissionApprovedElsewhere,
  sessionAdmissionApprovedElsewhereCopy,
  sessionAdmissionCopy,
  sessionAdmissionMachineAccessCopy,
  sessionAdmissionMachineChangedCopy,
  sessionAdmissionNeedsDifferentMachine,
  sessionAdmissionNeedsMachineAccess,
  sessionAdmissionReason,
} from "./session-admission-model";
export type {
  AllowMachineClient,
  ApprovedElsewhereCopy,
  ApprovedMachineChoice,
  PersonalMachineCopy,
  SessionAdmissionCopy,
  SessionAdmissionReason,
} from "./session-admission-model";
// A chat's subscription account (every provider), as the web header reads it.
export { useCodexAccounts, isCodexAccountEvent } from "./hooks/use-codex-accounts";
export type {
  CodexAccountsClientLike,
  UseCodexAccountsOptions,
  UseCodexAccountsResult,
} from "./hooks/use-codex-accounts";
export { useSessionModelAccount, isModelAccountEvent } from "./hooks/use-session-model-account";
export type {
  ModelAccountClientLike,
  UseSessionModelAccountOptions,
  UseSessionModelAccountResult,
} from "./hooks/use-session-model-account";
