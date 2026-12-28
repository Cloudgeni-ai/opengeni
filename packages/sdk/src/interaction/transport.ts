import type {
  BrowserDomReadRequest,
  BrowserDomReadResponse,
  BrowserTargetState,
  ComputerNativeCallRequest,
  ComputerNativeReceipt,
} from "@opengeni/contracts";
import type { InteractionSessionListOptions, OpenGeniRequestOptions } from "../client";
import type {
  AttachedBrowserDevice,
  AttachedBrowserDeviceListResponse,
} from "./attached-browser-types";
import type {
  BrowserIdentity,
  BrowserIdentityListResponse,
  BrowserIdentityMutationResponse,
  BrowserRevisionListResponse,
  CreateBrowserIdentityRequest,
  PublishBrowserRevisionRequest,
  PublishBrowserRevisionResponse,
  UpdateBrowserIdentityRequest,
} from "./browser-identity-types";
import type {
  BrowserActionReceipt,
  BrowserActionRequest,
  BrowserClipboard,
  BrowserDiagnosticBatch,
  BrowserDiagnosticKind,
  BrowserDownload,
  BrowserDownloadListResponse,
  BrowserDownloadSaveRequest,
  BrowserDownloadSaveResponse,
  BrowserObservation,
  BrowserOpenTargetRequest,
  BrowserSession,
  BrowserSessionAttachment,
  BrowserSessionAttachmentRequest,
  BrowserSessionHeartbeatResponse,
  BrowserSessionLifecycleRequest,
  BrowserSessionListResponse,
  BrowserSessionMutationResponse,
  BrowserTargetListResponse,
  CreateBrowserSessionRequest,
} from "./browser-types";
import type { InteractionPlacement } from "./common";
import type {
  ComputerActionReceipt,
  ComputerActionRequest,
  ComputerClipboard,
  ComputerObservation,
  ComputerSession,
  ComputerSessionAttachment,
  ComputerSessionAttachmentRequest,
  ComputerSessionHeartbeatResponse,
  ComputerSessionInputPosture,
  ComputerSessionLifecycleRequest,
  ComputerSessionListResponse,
  ComputerSessionMutationResponse,
  ComputerTargetListResponse,
  CreateComputerSessionRequest,
} from "./computer-types";
import type {
  BrowserFrame,
  BrowserScreenshotOptions,
  ComputerFrame,
  ComputerScreenshotOptions,
} from "./frames";
import type {
  CreateInteractionInterventionRequest,
  InteractionIntervention,
  InteractionInterventionListResponse,
  InteractionInterventionMutationResponse,
  ResolveInteractionInterventionRequest,
} from "./intervention-types";
import type {
  CreateNetworkRouteRequest,
  NetworkRoute,
  NetworkRouteListResponse,
  NetworkRouteMutationResponse,
  UpdateNetworkRouteRequest,
} from "./network-route-types";
import type {
  AuthRun,
  AuthRunListResponse,
  AuthRunMutationResponse,
  CreateSiteAuthConnectionRequest,
  ExternalAuthInteractiveRequest,
  ExternalAuthInteractiveResponse,
  ExternalAuthRunRequest,
  ExternalAuthRunResponse,
  ReportAuthRunRequest,
  SiteAuthConnection,
  SiteAuthConnectionListResponse,
  SiteAuthConnectionMutationResponse,
  StartAuthRunRequest,
  UpdateSiteAuthConnectionRequest,
  VerifyAuthRunRequest,
} from "./sign-in-types";

export type InteractionFrameStreamOptions = {
  format?: "jpeg" | "png" | undefined;
  quality?: number | undefined;
  maxWidth?: number | undefined;
  maxHeight?: number | undefined;
  everyNthFrame?: number | undefined;
};

export type ComputerFrameStreamOptions = InteractionFrameStreamOptions;

export type BrowserDiagnosticsOptions = {
  kinds?: BrowserDiagnosticKind[] | undefined;
  after?: number | undefined;
  limit?: number | undefined;
  signal?: AbortSignal | undefined;
};

/** The exact HTTP surface needed by the framework-free interaction client. */
export interface InteractionTransport {
  listNetworkRoutes(
    workspaceId: string,
    options?: NetworkRouteListOptions,
  ): Promise<NetworkRouteListResponse>;
  getNetworkRoute(
    workspaceId: string,
    networkRouteId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<NetworkRoute>;
  createNetworkRoute(
    workspaceId: string,
    request: CreateNetworkRouteRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<NetworkRouteMutationResponse>;
  updateNetworkRoute(
    workspaceId: string,
    networkRouteId: string,
    request: UpdateNetworkRouteRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<NetworkRouteMutationResponse>;
  listSiteAuthConnections(
    workspaceId: string,
    options?: SiteAuthConnectionListOptions,
  ): Promise<SiteAuthConnectionListResponse>;
  getSiteAuthConnection(
    workspaceId: string,
    siteAuthConnectionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<SiteAuthConnection>;
  createSiteAuthConnection(
    workspaceId: string,
    request: CreateSiteAuthConnectionRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<SiteAuthConnectionMutationResponse>;
  updateSiteAuthConnection(
    workspaceId: string,
    siteAuthConnectionId: string,
    request: UpdateSiteAuthConnectionRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<SiteAuthConnectionMutationResponse>;
  listAuthRuns(workspaceId: string, options?: AuthRunListOptions): Promise<AuthRunListResponse>;
  getAuthRun(
    workspaceId: string,
    authRunId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<AuthRun>;
  startBrowserAuthRun(
    workspaceId: string,
    browserSessionId: string,
    request: StartAuthRunRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<AuthRunMutationResponse>;
  reportBrowserAuthRun(
    workspaceId: string,
    browserSessionId: string,
    authRunId: string,
    request: ReportAuthRunRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<AuthRunMutationResponse>;
  advanceExternalBrowserAuthRun(
    workspaceId: string,
    browserSessionId: string,
    authRunId: string,
    request: ExternalAuthRunRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<ExternalAuthRunResponse>;
  openExternalBrowserAuthFlow(
    workspaceId: string,
    browserSessionId: string,
    authRunId: string,
    request: ExternalAuthInteractiveRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<ExternalAuthInteractiveResponse>;
  verifyBrowserAuthRun(
    workspaceId: string,
    browserSessionId: string,
    authRunId: string,
    request: VerifyAuthRunRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<AuthRunMutationResponse>;
  listInteractionInterventions(
    workspaceId: string,
    options?: InteractionInterventionListOptions,
  ): Promise<InteractionInterventionListResponse>;
  getInteractionIntervention(
    workspaceId: string,
    interventionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<InteractionIntervention>;
  createInteractionIntervention(
    workspaceId: string,
    request: CreateInteractionInterventionRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<InteractionInterventionMutationResponse>;
  resolveInteractionIntervention(
    workspaceId: string,
    interventionId: string,
    request: ResolveInteractionInterventionRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<InteractionInterventionMutationResponse>;
  listAttachedBrowsers(
    workspaceId: string,
    options?: AttachedBrowserDeviceListOptions,
  ): Promise<AttachedBrowserDeviceListResponse>;
  getAttachedBrowser(
    workspaceId: string,
    deviceId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<AttachedBrowserDevice>;
  listBrowserIdentities(
    workspaceId: string,
    options?: BrowserIdentityListOptions,
  ): Promise<BrowserIdentityListResponse>;
  getBrowserIdentity(
    workspaceId: string,
    identityId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserIdentity>;
  createBrowserIdentity(
    workspaceId: string,
    request: CreateBrowserIdentityRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserIdentityMutationResponse>;
  updateBrowserIdentity(
    workspaceId: string,
    identityId: string,
    request: UpdateBrowserIdentityRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserIdentityMutationResponse>;
  listBrowserRevisions(
    workspaceId: string,
    identityId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserRevisionListResponse>;
  listBrowserSessions(
    workspaceId: string,
    options?: OpenGeniRequestOptions | InteractionSessionListOptions,
  ): Promise<BrowserSessionListResponse>;
  getBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserSession>;
  readBrowserClipboard(
    workspaceId: string,
    browserSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserClipboard>;
  listBrowserDownloads(
    workspaceId: string,
    browserSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserDownloadListResponse>;
  getBrowserDownload(
    workspaceId: string,
    browserSessionId: string,
    downloadId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserDownload>;
  saveBrowserDownload(
    workspaceId: string,
    browserSessionId: string,
    downloadId: string,
    request: BrowserDownloadSaveRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserDownloadSaveResponse>;
  createBrowserSession(
    workspaceId: string,
    request: CreateBrowserSessionRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserSessionMutationResponse>;
  listBrowserTargets(
    workspaceId: string,
    browserSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserTargetListResponse>;
  openBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    request?: BrowserOpenTargetRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserObservation>;
  /** Optional for custom transports predating metadata-only tab opening. */
  openBrowserTargetWithInventory?(
    workspaceId: string,
    browserSessionId: string,
    request?: BrowserOpenTargetRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserTargetListResponse>;
  selectBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserObservation>;
  closeBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserTargetListResponse>;
  observeBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserObservation>;
  getBrowserTargetState(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserTargetState>;
  readBrowserDom(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    request: BrowserDomReadRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserDomReadResponse>;
  captureBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options?: OpenGeniRequestOptions,
    captureOptions?: BrowserScreenshotOptions,
  ): Promise<BrowserFrame>;
  actInBrowser(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserActionRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserActionReceipt>;
  getBrowserActionReceipt(
    workspaceId: string,
    browserSessionId: string,
    operationId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserActionReceipt>;
  listBrowserDiagnostics(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options?: BrowserDiagnosticsOptions,
  ): Promise<BrowserDiagnosticBatch>;
  attachBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionAttachmentRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserSessionAttachment>;
  heartbeatBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserSessionHeartbeatResponse>;
  publishBrowserRevision(
    workspaceId: string,
    browserSessionId: string,
    request: PublishBrowserRevisionRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<PublishBrowserRevisionResponse>;
  suspendBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionLifecycleRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserSessionMutationResponse>;
  resumeBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionLifecycleRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserSessionMutationResponse>;
  endBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionLifecycleRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserSessionMutationResponse>;
  listComputerSessions(
    workspaceId: string,
    options?: OpenGeniRequestOptions | InteractionSessionListOptions,
  ): Promise<ComputerSessionListResponse>;
  getComputerSession(
    workspaceId: string,
    computerSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerSession>;
  getComputerInputPosture?(
    workspaceId: string,
    computerSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerSessionInputPosture>;
  readComputerClipboard(
    workspaceId: string,
    computerSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerClipboard>;
  createComputerSession(
    workspaceId: string,
    request: CreateComputerSessionRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerSessionMutationResponse>;
  listComputerTargets(
    workspaceId: string,
    computerSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerTargetListResponse>;
  observeComputerTarget(
    workspaceId: string,
    computerSessionId: string,
    targetId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerObservation>;
  captureComputerTarget(
    workspaceId: string,
    computerSessionId: string,
    targetId: string,
    options?: OpenGeniRequestOptions,
    captureOptions?: ComputerScreenshotOptions,
  ): Promise<ComputerFrame>;
  callNativeComputerTool?(
    workspaceId: string,
    computerSessionId: string,
    request: ComputerNativeCallRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerNativeReceipt>;
  actInComputer(
    workspaceId: string,
    computerSessionId: string,
    request: ComputerActionRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerActionReceipt>;
  getNativeComputerToolReceipt?(
    workspaceId: string,
    computerSessionId: string,
    operationId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerNativeReceipt>;
  getComputerActionReceipt(
    workspaceId: string,
    computerSessionId: string,
    operationId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerActionReceipt>;
  attachComputerSession(
    workspaceId: string,
    computerSessionId: string,
    request: ComputerSessionAttachmentRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerSessionAttachment>;
  heartbeatComputerSession(
    workspaceId: string,
    computerSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerSessionHeartbeatResponse>;
  endComputerSession(
    workspaceId: string,
    computerSessionId: string,
    request: ComputerSessionLifecycleRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerSessionMutationResponse>;
}

/** @deprecated Use InteractionTransport. */
export type BrowserInteractionTransport = InteractionTransport;

export type BrowserIdentityListOptions = OpenGeniRequestOptions & {
  includeArchived?: boolean | undefined;
};

export type NetworkRouteListOptions = OpenGeniRequestOptions & {
  includeArchived?: boolean | undefined;
};

export type SiteAuthConnectionListOptions = OpenGeniRequestOptions & {
  includeArchived?: boolean | undefined;
};

export type AuthRunListOptions = OpenGeniRequestOptions & {
  browserSessionId?: string | undefined;
  siteAuthConnectionId?: string | undefined;
  includeSettled?: boolean | undefined;
};

export type InteractionInterventionListOptions = OpenGeniRequestOptions & {
  resourceKind?: "browser_session" | "computer_session" | undefined;
  resourceId?: string | undefined;
  includeSettled?: boolean | undefined;
};

export type AttachedBrowserDeviceListOptions = OpenGeniRequestOptions & {
  includeDisconnected?: boolean | undefined;
};

export type BrowserDownloadSaveOptions = OpenGeniRequestOptions & {
  operationId?: string | undefined;
  overwrite?: boolean | undefined;
};

export type CurrentOrOpenBrowserOptions = {
  workspaceId: string;
  associationSessionId: string;
  operationId?: string | undefined;
  name?: string | undefined;
  initialUrl?: string | undefined;
  headless?: boolean | undefined;
  storageMode?: "private_profile" | "ephemeral_context" | undefined;
  placement?: InteractionPlacement | undefined;
  identityId?: string | undefined;
  baseRevisionId?: string | undefined;
  networkRouteId?: string | undefined;
  linkedComputerSessionId?: string | undefined;
  signal?: AbortSignal | undefined;
};

export type CurrentOrOpenComputerOptions = {
  workspaceId: string;
  associationSessionId: string;
  operationId?: string | undefined;
  name?: string | undefined;
  placement?: InteractionPlacement | undefined;
  signal?: AbortSignal | undefined;
};
