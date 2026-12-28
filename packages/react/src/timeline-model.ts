// @opengeni/react/timeline-model: the pure presentation model behind the web timeline,
// shared with non-DOM renderers (React Native). No DOM, no CSS, no styled components:
// renderers that consume it make the same decisions the web MessageTimeline makes.
export { displayedUserMessageText, isFileOnlyPlaceholderText } from "./timeline/file-only-message";
export {
  BUILT_IN_TURN_SUMMARY_FACET_IDS,
  BUILT_IN_TURN_SUMMARY_FACETS,
  createTurnSummaryContext,
  formatDurationFacet,
  formatElapsed,
  resolveTurnSummaryFacets,
  turnSummaryLiveMarkState,
} from "./timeline/turn-summary-model";
export type {
  BuiltInTurnSummaryFacetId,
  TurnSummaryContext,
  TurnSummaryFacet,
  TurnSummaryFacetConfiguration,
  TurnSummaryFacetResult,
  TurnSummaryLiveMarkState,
  TurnSummaryOptions,
  TurnSummaryStatus,
} from "./timeline/turn-summary-model";
export {
  clusterIsSettled,
  compactedLandmarkCount,
  durationBetween,
  flattenActivityItems,
  isPreparingWork,
  timelineTurnsWithOutput,
  timelineTurnsWithUnloadedSteps,
  activityHasUnloadedSteps,
  turnGroupHasUnloadedSteps,
  readableWorkDefaultOpen,
  readableWorkIsEmpty,
  readableWorkShowsPreview,
  readableWorkStatus,
  rollingActivityItem,
} from "./timeline/work-presentation";
export type { ActivityGroup, ReadableWorkOptions, TurnGroup } from "./timeline/work-presentation";
export { timelineGroupContainsPresentedImage } from "./timeline/presented-image";
export { mcpToolLeaf, toolDisplayName } from "./timeline/tool-display-name";
export { toolResultPictures, type ToolResultPictures } from "./timeline/tool-pictures";
export {
  createSessionRetainedScreenshotLoader,
  type RetainedScreenshotLoaderClient,
} from "./timeline/retained-loaders";
export { commandStepTitle } from "./timeline/command-step";
export { redactPayload, redactSignedUrls } from "./timeline/credential-redaction";
export type { CredentialContext } from "./timeline/credential-redaction";
export {
  connectorLogo,
  connectorLogoIndex,
  normalizeConnectorDomain,
} from "./timeline/connector-logo-index";
export type { ConnectorLogoSource } from "./timeline/connector-logo-index";
export {
  BUILT_IN_TOOL_STEP_NAMES,
  builtInToolStep,
  builtInToolStepLabel,
  TOOL_STEP_IDS,
  toolStepLabel,
  toolStepPhase,
} from "./timeline/tool-steps";
export type { ToolStepId, ToolStepPhase } from "./timeline/tool-steps";
export { rawTypeOf } from "./timeline/registry";
export {
  applyPatchOpsFromToolItem,
  isApplyPatch,
  parseToolArgs,
  sandboxCommandExitCode,
  stripExecBanner,
  tailPeek,
  unwrapMcpOutput,
} from "./timeline/parsers";
export { formatClockTime } from "./lib/clock-time";
export {
  applyPatchPresentation,
  pathBasename,
  pathDirname,
} from "./timeline/tool-presentation/patches";
export { askPresentation, runOnPresentation } from "./timeline/tool-presentation/coordination";
export { callStepPhase, genericToolPresentation } from "./timeline/tool-presentation/generic";
export { execPresentation, writeStdinPresentation } from "./timeline/tool-presentation/commands";
export { genericToolIconKind } from "./timeline/tool-presentation/step-icons";
export {
  plainToolRow,
  presentedToolKind,
  presentsToolOutputPreview,
  toolRowPresentation,
} from "./timeline/tool-presentation";
export { truncatePreview, withComputePreview } from "./timeline/tool-presentation/text";
export { webSearchPresentation } from "./timeline/tool-presentation/web-search";
export type {
  PresentedToolKind,
  ToolBody,
  ToolChip,
  ToolDetails,
  ToolIconKind,
  ToolIconTone,
  ToolPatchFile,
  ToolPresentationContext,
  ToolPreview,
  ToolRowPresentation,
  WebSearchResult,
} from "./timeline/tool-presentation/types";
export { isStaticToolRow } from "./timeline/tool-rows";
export type { ToolRows } from "./timeline/tool-rows";
export { knownSkillTitles } from "./timeline/tool-presentation/skills";

export {
  namedAgentTitle,
  sandboxRowTitle,
  startupDuration,
  startupPhaseTitle,
  STARTUP_WAIT_TITLES,
  workerRowTitle,
  workerRowTitleParts,
  type AgentTitleParts,
} from "./timeline/platform-activity-presentation";
export { formatBytes, stringifyPayload, tryParseJson } from "./lib/format";
export { selectTurnSummaryFacets, turnSummaryFallbackLabel } from "./timeline/turn-summary-model";
export { GENIE_PREPARING_PHRASES, GENIE_WAITING_PHRASES } from "./timeline/genie-copy";
export {
  answersFromDrafts,
  defaultHumanInputFormMessages,
  mergeHumanInputFormMessages,
  emptyDraft,
  humanInputNothingToSend,
  humanInputSaysNone,
  formatDeadline,
  humanInputAgentMayDecide,
  humanInputHeading,
  initialDrafts,
  resolveSecretSaveTo,
  SECRET_AUTOFILL_OPT_OUT,
  SECRET_SAVE_TO_ORDER,
  secretAnswerFromReading,
  secretAnswerLabel,
  secretAnswerRefusalText,
  secretAutocomplete,
  secretCanGenerate,
  secretConcealed,
  secretFieldLabel,
  secretInputMode,
  secretNewVaultDescriptionText,
  secretNewVaultFor,
  secretNewVaultProblemText,
  secretPatternMismatch,
  secretSaveToChange,
  secretSaveToChangeText,
  secretVaultForTarget,
  secretWebsiteHost,
} from "./human-input-model";
export type {
  HumanInputAnswerDraft,
  HumanInputFormMessages,
  SecretAutocomplete,
  SecretFieldReading,
  SecretSaveToChange,
  SecretSaveToChoice,
} from "./human-input-model";
export { secretReferenceLabel, secretReferenceLabelText } from "./secret-reference-label";
export type { SecretReferenceLabel } from "./secret-reference-label";
export { isActionableHumanInputRequest } from "./human-input";
export {
  SESSION_STATUS_BADGE,
  SESSION_STATUS_PRESENTATION,
  promptSendDestination,
  sessionAdmissionBlocked,
  sessionArchived,
  sessionDisplayStatus,
  sessionStatusItemDisplayStatus,
} from "./session-status-model";
export type { SessionDisplayStatus, SessionStatusTone } from "./session-status-model";
export { formatRelativeTime } from "./lib/format";
export {
  noticeApprovalAnswered,
  noticeDisplayText,
  noticeIsResolvedApproval,
  noticeTone,
  recordedWaitSummaryText,
} from "./timeline/notice-presentation";
export {
  QUESTION_NAV_HIDDEN_PX,
  QUESTION_NAV_MARGIN_PX,
  questionNavTarget,
} from "./timeline/question-nav-model";
export type { QuestionNavPrompt } from "./timeline/question-nav-model";
export { timelineGroupIndexAtSequence, timelineGroupSequences } from "./timeline/focus-sequence";
export {
  notificationPlainText,
  parseNotificationInline,
  parseNotificationText,
} from "./notification-text";
export type { NotificationBlock, NotificationSpan } from "./notification-text";
export {
  ANNOTATION_MAX_NOTE_LENGTH,
  ANNOTATION_MAX_QUOTE_BYTES,
  ANNOTATION_SOURCE_CONTEXT_BYTES,
  annotationDisplayOrdinal,
  annotationFromSelection,
  annotationHasNote,
  annotationQuoteText,
  bestQuoteOccurrence,
  matchingQuoteInSource,
  occurrenceOffsets,
  truncateAnnotationQuote,
} from "./timeline/annotation-model";
export type { AnnotationSelection } from "./timeline/annotation-model";
export { annotationNoteNeedsDisclosure } from "./components/timeline-annotation-layout";
export {
  agentWorkHumanInputSummary,
  isAgentWorkHumanInput,
} from "./timeline/agent-work-human-input";
export {
  agentMemberSessionId,
  agentMemberText,
  agentMemberTitle,
  automationRunLine,
  cleanMachineInputSummary,
  isAgentMember,
  isAutomationRunBatch,
  MACHINE_INPUT_META,
  machineInputBatchLabel,
  machineInputMemberLabel,
  machineInputSummaryIsUseful,
  readableMachineInputSource,
} from "./components/machine-input-display";
export {
  goalLandmarkLabel,
  goalLandmarkText,
  goalLandmarkTone,
  groupMachineInputMembers,
  workerCompletionPresentation,
  workerCompletionSections,
  type GoalLandmarkTone,
  type MachineInputMemberGroup,
  type WorkerCompletionOutcome,
} from "./timeline/landmark-model";
export {
  COMPACTION_TRIMMED_SUBTITLE,
  COMPACTION_TRIMMED_TITLE,
  compactionFailureDetails,
  compactionPresentation,
  compactionSkipSubtitle,
  compactionSkipTitle,
  isTrimmedCompaction,
} from "./timeline/compaction-copy";
export {
  allowanceLabels,
  allowanceResetSentence,
  type AllowanceLabels,
} from "./usage/allowance-copy";
export { DEFAULT_SESSION_USAGE_LIMIT_LABELS } from "./usage/session-usage-limit";
export { DecisionCardLinkProvider, useOpenDecisionCard } from "./timeline/decision-card-link";
export {
  learningRefusalBody,
  learningRefusalTitle,
  type ShownLearningRefusal,
} from "./timeline/learning-refusal-copy";
export { refusedUpdateText } from "./timeline/refused-update-copy";
