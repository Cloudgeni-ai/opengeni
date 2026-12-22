/** Versioned persistent discriminator for experimental disposable contexts. */
export { EPHEMERAL_CHROMIUM_DRIVER_ID, browserSessionStorageMode } from "./browser-storage";
export * from "./interaction/attached-browsers";
export {
  BrowserLocator,
  BrowserTargetState,
  BrowserPermission,
  BrowserPermissionSetting,
  BROWSER_WAIT_MAX_MS,
  BrowserAction,
  BrowserActionBatch,
  BrowserActionCommand,
  BrowserActionRequest,
  BROWSER_WAIT_HOLD_MAX_MS,
  BrowserActionResolvedTarget,
  BROWSER_ACTION_RECEIPT_TARGETS_PARAMETER,
  BROWSER_SESSION_NO_OBSERVATION_PARAMETER,
  BrowserActionNote,
  BROWSER_ACTION_RECEIPT_NOTES_PARAMETER,
  BROWSER_ACTION_NOTE_KIND_VERSIONS,
  BROWSER_ACTION_RECEIPT_NOTES_VERSION,
  BROWSER_OBSERVATION_NOTICES_PARAMETER,
  BROWSER_ACTION_RECEIPT_FAILURE_REASON_PARAMETER,
  BrowserActionReceipt,
} from "./interaction/browser-actions";
export * from "./interaction/browser-dom-reads";
export * from "./interaction/browser-downloads";
export * from "./interaction/browser-identities";
export * from "./interaction/browser-recordings";
export * from "./interaction/browser-sessions";
export * from "./interaction/computer-actions";
export * from "./interaction/computer-native";
export * from "./interaction/computer-sessions";
export * from "./interaction/constants";
export * from "./interaction/errors";
export * from "./interaction/frame-streams";
export * from "./interaction/interventions";
export * from "./interaction/network-routes";
export * from "./interaction/passkeys";
export {
  InteractionPlacement,
  InteractionControllerBinding,
  InteractionAssociation,
  InteractionActor,
  InteractionLifecycle,
  InteractionCredentialAuthorityRef,
  interactionPlacementsEqual,
  InteractionRect,
  InteractionRedactedValue,
  type InteractionSemanticNodeValue,
  InteractionSemanticNode,
  InteractionSemanticSnapshot,
  InteractionSemanticDiff,
  InteractionDiagnosticSummary,
  InteractionOperationState,
} from "./interaction/primitives";
export * from "./interaction/revision-event";
export * from "./interaction/secret-values";
export * from "./interaction/sign-ins";
