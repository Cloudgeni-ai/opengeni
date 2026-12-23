import type { RetainedArtifactReference } from "../types";
import type {
  InteractionAssociation,
  InteractionControllerBinding,
  InteractionError,
  InteractionFrameStreamAttachment,
  InteractionLifecycle,
  InteractionLifecycleOperationReceipt,
  InteractionOperationState,
  InteractionPlacement,
  InteractionRect,
  InteractionSemanticDiff,
  InteractionSemanticSnapshot,
} from "./common";
import type { INTERACTION_PROTOCOL_VERSION } from "./constants";
import type { ComputerFrameStreamOptions } from "./transport";

export type ComputerFrameStreamAttachment =
  | InteractionFrameStreamAttachment<4>
  | { kind: "direct_rfb"; url: string; protocols: string[]; inputAllowed: boolean };

export type ComputerSessionCapabilities = {
  semanticObservation: boolean;
  appDiscovery: boolean;
  appLaunch: boolean;
  windowCapture: boolean;
  screenCapture: boolean;
  semanticActions: boolean;
  pointerInput: boolean;
  /** Causal count-2 input requires its exact confirmed first operation. Absent means unsupported. */
  pointerClickContinuation?: boolean | undefined;
  keyboardInput: boolean;
  clipboard: boolean;
  backgroundActions: boolean;
  /** Raw window input stays in the background. Absent means foreground-only. */
  backgroundInput?: boolean | undefined;
  /** Accepts a ComputerActionBatch as one operation. Absent means unsupported. */
  actionBatches?: boolean | undefined;
  parallelApps: boolean;
  /** A focus action brings a target's window to the front. Absent means not
   * reported. */
  targetFocus?: boolean | undefined;
};

export type ComputerClipboard = {
  computerSessionId: string;
  controllerGeneration: string;
  text: string | null;
  truncated: boolean;
  observedAt: string;
};

export type ComputerSession = {
  id: string;
  accountId: string;
  workspaceId: string;
  name: string;
  lifecycle: InteractionLifecycle;
  placement: InteractionPlacement;
  controller: InteractionControllerBinding | null;
  platform: "linux" | "macos" | "windows" | null;
  adapter: string | null;
  seatId: string | null;
  displayId: string | null;
  capabilities: ComputerSessionCapabilities | null;
  associations: InteractionAssociation[];
  createdBySubjectId: string;
  createdAt: string;
  lastUsedAt: string;
  failureCode: string | null;
};

export type ComputerTarget = {
  id: string;
  computerSessionId: string;
  controllerGeneration: string;
  targetGeneration: string;
  kind: "app" | "window" | "screen";
  applicationId: string | null;
  processId: number | null;
  title: string;
  bounds: InteractionRect | null;
  focused: boolean;
  /** Present on a window the platform cannot capture or read while it is off
   * screen. */
  offScreen?: true | undefined;
  /** Present on the target this computer was last observed or acted on in,
   * which a call that omits targetId works in. */
  current?: true | undefined;
  /** Present when someone other than Opengeni (a person, or other software)
   * used this computer's keyboard, mouse or trackpad within the last minute,
   * as of the listing or observation that carries it: how many whole seconds
   * before it. Input Opengeni's computer sessions on this computer send does
   * not count. */
  personInputSecondsAgo?: number | undefined;
};

export type ComputerObservation = {
  protocolVersion: typeof INTERACTION_PROTOCOL_VERSION;
  observationId: string;
  computerSessionId: string;
  target: ComputerTarget;
  frameId: string | null;
  semantic: InteractionSemanticSnapshot | InteractionSemanticDiff | null;
  screenshot: RetainedArtifactReference | null;
  focusedRef: string | null;
  changedRegions: InteractionRect[];
  observedAt: string;
};

export type ComputerLocator =
  | { kind: "ref"; ref: string }
  | {
      kind: "role";
      role: string;
      name?: string | undefined;
      exact?: boolean | undefined;
    }
  | { kind: "label"; text: string; exact?: boolean | undefined }
  | { kind: "text"; text: string; exact?: boolean | undefined }
  | { kind: "identifier"; value: string };

export type ComputerAction =
  | {
      type: "semantic";
      locator: ComputerLocator;
      action:
        | "invoke"
        | "focus"
        | "set_value"
        | "increment"
        | "decrement"
        | "select"
        | "deselect"
        | "expand"
        | "collapse"
        | "show_menu"
        | "scroll_into_view";
      value?: string | number | boolean | undefined;
    }
  | {
      type: "pointer";
      frameId: string;
      action: "click" | "double_click" | "move" | "scroll" | "drag";
      x: number;
      y: number;
      endX?: number | undefined;
      endY?: number | undefined;
      deltaX?: number | undefined;
      deltaY?: number | undefined;
      button?: "left" | "right" | "middle" | undefined;
      /** Click only; 2 delivers one second click pair after a completed first click. */
      clickCount?: 1 | 2 | undefined;
      continuationOfOperationId?: string | undefined;
    }
  | { type: "keyboard"; action: "type" | "press"; value: string }
  | {
      type: "clipboard";
      operation: "write" | "clear" | "copy" | "paste";
      text?: string | undefined;
    }
  | { type: "focus"; targetId: string }
  | { type: "launch"; applicationId: string };

/** Semantic and keyboard actions run in order on one target as one operation,
 * stopping at the first failure; the receipt observes the target once, after
 * the last action. A batch stopped part way names how many actions completed
 * in its error's details (`batchActionsCompleted`). Send it only to a session
 * whose capabilities include actionBatches. */
export type ComputerActionBatch = {
  type: "batch";
  actions: Extract<ComputerAction, { type: "semantic" | "keyboard" }>[];
};

export type CreateComputerSessionRequest = {
  operationId: string;
  sessionId: string;
  name?: string | undefined;
  placement?: InteractionPlacement | undefined;
};

export type ComputerSessionListResponse = {
  revision: number;
  sessions: ComputerSession[];
};

export type ComputerSessionMutationResponse = {
  session: ComputerSession;
  operation: InteractionLifecycleOperationReceipt;
};

export type ComputerSessionLifecycleRequest = { operationId: string };

export type ComputerTargetListResponse = {
  computerSessionId: string;
  controllerGeneration: string;
  targets: ComputerTarget[];
};

export type ComputerSessionAttachment = {
  computerSessionId: string;
  controllerGeneration: string;
  targetId: string;
  /** Viewer posture when attached; actions still reauthorize the live source. */
  inputAllowed?: boolean | undefined;
  stream: ComputerFrameStreamAttachment;
  expiresAt: string;
};

/** Caller-specific hint only; every action still requires live authorization. */
export type ComputerSessionInputPosture = {
  computerSessionId: string;
  controllerGeneration: string;
  inputAllowed: boolean;
};

export type ComputerSessionAttachmentRequest = {
  targetId: string;
  expiresInSeconds?: number | undefined;
  stream?: ComputerFrameStreamOptions | undefined;
};

export type ComputerActionRequest = {
  operationId: string;
  targetId: string;
  expectedTargetGeneration: string;
  expectedObservationId: string | null;
  expectedFrameId: string | null;
  action: ComputerAction | ComputerActionBatch;
};

export type ComputerActionReceipt = {
  protocolVersion: typeof INTERACTION_PROTOCOL_VERSION;
  operationId: string;
  computerSessionId: string;
  controllerGeneration: string;
  targetId: string;
  state: InteractionOperationState;
  dispatchedAt: string | null;
  settledAt: string | null;
  observation: ComputerObservation | null;
  error: InteractionError | null;
  /** Actions that acted on an element of another role than the one named. */
  roleStandIns?: ComputerActionRoleStandIn[] | undefined;
  /** The action sent raw input (a click or a key press) that its driver
   * reported as delivered without any confirmation that the app acted on it. */
  unconfirmedInput?: true | undefined;
  /** The action wrote a value or typed text that its driver could not
   * confirm the app took: "not_committed" when the edit could not be ended or
   * the app replaced the value when it ended, "unproven" when nothing but the
   * field reading the value back shows the app took it. */
  valueCommit?: "not_committed" | "unproven" | undefined;
};

/** An action that named a button or link by role and name, when nothing of
 * that role had the name and the one element of the other of the two roles
 * with that exact name was used instead. */
export type ComputerActionRoleStandIn = {
  actionIndex: number;
  requestedRole: string;
  role: string;
  name: string;
};

export type ComputerSessionHeartbeatResponse = {
  computerSessionId: string;
  controllerGeneration: string;
  alive: true;
};
