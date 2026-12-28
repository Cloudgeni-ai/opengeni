// @opengeni/react/interaction — standalone Browser/Computer resource UI.
// Framework hosts may pass a narrow structural client instead of the full provider.
export type {
  EmbeddedBrowserInteractionClientLike,
  EmbeddedComputerInteractionClientLike,
  EmbeddedInteractionClientLike,
  EmbeddedInterventionClientLike,
} from "./client";
export {
  useEmbeddedBrowserInteraction,
  useEmbeddedComputerInteraction,
  useEmbeddedInteraction,
  useEmbeddedInterventions,
} from "./session-context";
export type {
  EmbeddedBrowserInteractionClientOverride,
  EmbeddedComputerInteractionClientOverride,
  EmbeddedInteractionClientOverride,
  EmbeddedInterventionClientOverride,
} from "./session-context";
export { useNetworkRoutes } from "./hooks/use-network-routes";
export type {
  NetworkRoutesClient,
  UseNetworkRoutesOptions,
  UseNetworkRoutesResult,
} from "./hooks/use-network-routes";
export { useSiteAuthConnections } from "./hooks/use-site-auth-connections";
export type {
  SiteAuthConnectionsClient,
  UseSiteAuthConnectionsOptions,
  UseSiteAuthConnectionsResult,
} from "./hooks/use-site-auth-connections";
export { useAuthRuns } from "./hooks/use-auth-runs";
export type { AuthRunsClient, UseAuthRunsOptions, UseAuthRunsResult } from "./hooks/use-auth-runs";
export { useInteractionInterventions } from "./hooks/use-interaction-interventions";
export type {
  InteractionInterventionsClient,
  UseInteractionInterventionsOptions,
  UseInteractionInterventionsResult,
} from "./hooks/use-interaction-interventions";
export { useAttachedBrowsers } from "./hooks/use-attached-browsers";
export type {
  AttachedBrowsersClient,
  UseAttachedBrowsersOptions,
  UseAttachedBrowsersResult,
} from "./hooks/use-attached-browsers";
export { useBrowserSessions } from "./hooks/use-browser-sessions";
export type {
  BrowserSessionsClient,
  UseBrowserSessionsOptions,
  UseBrowserSessionsResult,
} from "./hooks/use-browser-sessions";
export { useBrowserIdentities } from "./hooks/use-browser-identities";
export type {
  BrowserIdentitiesClient,
  UseBrowserIdentitiesOptions,
  UseBrowserIdentitiesResult,
} from "./hooks/use-browser-identities";
export { useBrowserSession } from "./hooks/use-browser-session";
export type {
  BrowserInputFailure,
  UseBrowserSessionOptions,
  UseBrowserSessionResult,
} from "./hooks/use-browser-session";
export { useBrowserDownloads } from "./hooks/use-browser-downloads";
export type {
  BrowserDownloadsClient,
  BrowserDownloadSaveOptions,
  UseBrowserDownloadsOptions,
  UseBrowserDownloadsResult,
} from "./hooks/use-browser-downloads";
export { useBrowserFrameStream } from "./hooks/use-browser-frame-stream";
export type {
  BrowserFrameConnectionState,
  BrowserFrameWebSocket,
  BrowserFrameWebSocketFactory,
  UseBrowserFrameStreamOptions,
  UseBrowserFrameStreamResult,
} from "./hooks/use-browser-frame-stream";
export { BrowserViewer } from "./components/browser-viewer";
export type {
  BrowserViewerNotification,
  BrowserViewerProps,
} from "./components/browser-viewer/types";
export { InteractionInterventionBanner } from "./components/interaction-intervention-banner";
export type { InteractionInterventionBannerProps } from "./components/interaction-intervention-banner";
export { useComputerSessions } from "./hooks/use-computer-sessions";
export type {
  ComputerSessionsClient,
  UseComputerSessionsOptions,
  UseComputerSessionsResult,
} from "./hooks/use-computer-sessions";
export { useComputerSession } from "./hooks/use-computer-session";
export type {
  UseComputerSessionOptions,
  UseComputerSessionResult,
} from "./hooks/use-computer-session";
export { useComputerFrameStream } from "./hooks/use-computer-frame-stream";
export type {
  ComputerFrameConnectionState,
  ComputerFrameWebSocket,
  ComputerFrameWebSocketFactory,
  UseComputerFrameStreamOptions,
  UseComputerFrameStreamResult,
} from "./hooks/use-computer-frame-stream";
export { ComputerViewer } from "./components/computer-viewer";
export type {
  ComputerViewerNotification,
  ComputerViewerProps,
} from "./components/computer-viewer/types";
