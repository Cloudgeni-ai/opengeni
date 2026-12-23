/** Browser-console client. Optional SDK surfaces must not enter this eager graph. */
export { OpenGeniClient as OpenGeniBrowserClient } from "./client";
export { createTextChoiceFetch } from "./text-choice-fetch";
export type {
  SessionMessageSearchRequest,
  SessionMessageSearchMatch,
  SessionMessageSearchResponse,
  SessionMessagePreview,
  SessionMessagePreviewReference,
} from "./session-message-search";
export { OpenGeniToolsClient } from "./tools";
export { OpenGeniToolCallError, OpenGeniToolReapprovalRequiredError } from "./tool-readiness";
export type {
  OpenGeniGeneratedTools,
  OpenGeniDynamicToolNode,
  OpenGeniToolCallOptions,
  OpenGeniToolFunction,
  OpenGeniToolsFacade,
  OpenGeniWorkspaceTools,
} from "./tools";
export type {
  FetchLike,
  FetchResponse,
  GetSessionOptions,
  OpenGeniClientOptions,
  ChatClient,
  OpenGeniRequestOptions,
  SendMessageInput,
  SteerMessageResult,
  TranscribeAudioInput,
  WorkspaceControlEventPage,
} from "./client";
export {
  OpenGeniApiContractMismatchError,
  OpenGeniApiError,
  OpenGeniSetupError,
  OpenGeniAllowanceExhaustedError,
  OpenGeniSessionUsageLimitReachedError,
  OpenGeniSessionUsageLimitUnsupportedError,
  OpenGeniSecureContextRequiredError,
  OpenGeniSessionListCursorError,
  OpenGeniStreamError,
  formatErrorMessage,
  describeErrorMessage,
  englishErrorMessages,
  isMaintenanceError,
  isApprovalRequiresAccountOwnerError,
  APPROVAL_REQUIRES_ACCOUNT_OWNER_CODE,
  isRetryableStreamError,
  OPENGENI_MAINTENANCE_ERROR_CODE,
} from "./errors";
export type {
  ErrorMessageDescription,
  ErrorMessageId,
  OpenGeniSecureContextRequiredReason,
} from "./errors";
export { isTransientRequestError } from "./read-retry";
export type { OpenGeniReadRetryOptions } from "./read-retry";
export { resolveWorkspaceVoiceInputEnabled } from "./transcription";
export {
  OPENGENI_API_CONTRACT_HEADER,
  OPENGENI_API_CONTRACT_REVISION,
  OPENGENI_BROWSER_REQUEST_HEADERS,
  OPENGENI_BROWSER_RESPONSE_HEADERS,
  OPENGENI_CORRELATION_HEADER,
  OPENGENI_SDK_VERSION_HEADER,
  OPENGENI_SESSION_CHAT_ACCEPT,
} from "./types";

export type {
  ConnectorToolPermission,
  ConnectorToolPermissionEntry,
  ConnectorToolPermissionsResponse,
  UpdateConnectorToolPermissionsRequest,
  SessionMcpToolPermissionsResponse,
  UpdateSessionMcpToolPermissionsRequest,
} from "./types";
