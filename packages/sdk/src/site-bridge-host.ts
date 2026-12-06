/**
 * Framework-free host side of the Site MessagePort bridge. The console's
 * `PublishedHtmlArtifactFrame` and the published-Site gateway shell both run
 * this code; each injects its own tool transport, Site HTTP handler, viewer
 * provider and sign-in action.
 *
 * Protocol (v2): the host posts a ready message with a bootstrap port to the
 * frame window once per document load; each SDK client connects through that
 * port with its own MessagePort. Requests are tracked per port so a cancel or
 * a document teardown aborts exactly the requests it owns. A second load of
 * the same frame (a navigation inside the Site) revokes the bridge instead of
 * handing a fresh port to an unknown document.
 *
 * Location: a host that offers `location` answers the Site's address and
 * moves it with history entries of its own (the frame document never
 * reloads), and calls `notifyLocation` when the address changes so every
 * connected client hears about it.
 */
import type { SiteViewer } from "@opengeni/contracts";
import {
  OPENGENI_SITE_BRIDGE_BOOTSTRAP_GLOBAL,
  OPENGENI_SITE_BRIDGE_CONNECTIONS_CONNECT_METHOD,
  OPENGENI_SITE_BRIDGE_CONNECTIONS_SHOW_METHOD,
  OPENGENI_SITE_BRIDGE_SYNCS_OPT_IN_METHOD,
  OPENGENI_SITE_BRIDGE_CONNECTIONS_STATUS_METHOD,
  OPENGENI_SITE_BRIDGE_EVENT,
  OPENGENI_SITE_BRIDGE_LOCATION_METHOD,
  OPENGENI_SITE_BRIDGE_NAVIGATE_METHOD,
  OPENGENI_SITE_BRIDGE_READY,
  OPENGENI_SITE_BRIDGE_RESPONSE,
  OPENGENI_SITE_BRIDGE_SIGN_IN_METHOD,
  OPENGENI_SITE_BRIDGE_VERSION,
  OPENGENI_SITE_BRIDGE_VIEWER_METHOD,
  OPENGENI_SITE_BRIDGE_WATCH_DATA_METHOD,
  isOpenGeniSiteBridgeCancelMessage,
  isOpenGeniSiteBridgeConnectMessage,
  isOpenGeniSiteBridgeRequestMessage,
  isOpenGeniReservedSitePath,
  openGeniSiteLocationValue,
  resolveOpenGeniSiteLocation,
  sanitizeOpenGeniSiteToolCallRequest,
  sanitizeOpenGeniSiteToolInvokeRequest,
  type OpenGeniSiteBridgeEventMessage,
  type OpenGeniSiteDataChange,
  type OpenGeniSiteBridgeReadyMessage,
  type OpenGeniSiteBridgeRequestMessage,
  type OpenGeniSiteBridgeResponseMessage,
  type OpenGeniSiteLocationValue,
  type OpenGeniSiteSignInResult,
  type OpenGeniSiteToolCatalog,
} from "./site";
import { isSiteHttpRequest, serveSiteHttp, type SiteHttpRequest } from "./site-http";
import { siteConnectionStatus, type OpenGeniSiteConnectionStatus } from "./site-connect-card";
import { SITE_TOOL_TYPED_ANSWERS, siteToolFailureMessage } from "./site-tool-failure-message";
import type {
  ToolGatewayCallRequest,
  ToolGatewayCallResponse,
  ToolGatewayDeclarationsResponse,
  ToolGatewayInvokeRequest,
  ToolGatewayInvokeResponse,
  ToolGatewayResolveRequest,
  ToolGatewayResolvedTool,
  ToolGatewaySiteReadinessResponse,
  ToolGatewaySiteSetupItem,
  ToolGatewayTarget,
} from "./types";

export type { SiteHttpRequest } from "./site-http";
export {
  siteConnectCardDismissals,
  siteConnectCardItemActionable,
  siteConnectCardLabel,
  siteConnectionStatus,
  type OpenGeniSiteConnectionNeed,
  type OpenGeniSiteConnectionStatus,
} from "./site-connect-card";
export type { OpenGeniSiteDataChange } from "./site";
export {
  isOpenGeniReservedSitePath,
  openGeniSiteLocationHref,
  openGeniSiteLocationValue,
  openGeniSitePath,
  resolveOpenGeniSiteLocation,
  type OpenGeniSiteLocationValue,
} from "./site";

/** Tool and Site HTTP handlers a host supplies. Credentials stay inside these functions. */
export type SiteBridgeToolHandlers = {
  resolve?: (
    request: ToolGatewayResolveRequest,
    options: { signal: AbortSignal },
  ) => Promise<ToolGatewayResolvedTool>;
  invoke?: (
    request: ToolGatewayInvokeRequest,
    options: { signal: AbortSignal },
  ) => Promise<ToolGatewayInvokeResponse>;
  /**
   * What the viewer can do with these declared tools before anything runs
   * (advertised as `toolReadiness: 1`). The host supplies the Site.
   */
  readiness?: (
    request: { targets: ToolGatewayTarget[] },
    options: { signal: AbortSignal },
  ) => Promise<ToolGatewaySiteReadinessResponse>;
  /**
   * Call `listener` whenever readiness may have changed (a connect, a
   * reconnect, an "Always allow" choice, a reset). Returns an unsubscribe.
   * The bridge host tells the Site with a `tool_readiness` event.
   */
  subscribeReadiness?: (listener: () => void) => () => void;
  /** Serves the ordinary SDK's HTTP requests (sessions, Site Data) over the Site HTTP channel. */
  fetch?: (request: SiteHttpRequest, signal: AbortSignal) => Promise<Response>;
  /**
   * Advertise Site Data and Site SQL: `fetch` serves `published-artifacts/current`
   * routes (data, files and `sql/queries/<name>`) for the pinned Site.
   */
  siteData?: boolean;
  /**
   * Advertise live data hints (`dataChanges: 1`): the host calls
   * `SiteBridgeHost.notifyDataChanged` when the Site's data changes, or
   * supplies `subscribeDataChanges` and the bridge host follows it.
   */
  dataChanges?: boolean;
  /** Call `listener` with each data hint; returns an unsubscribe. Implies `dataChanges`. */
  subscribeDataChanges?: (listener: (change: OpenGeniSiteDataChange) => void) => () => void;
  /**
   * The Site started following data changes (`site.data.onChange`): a host
   * can wait for this before opening its live connection.
   */
  watchDataChanges?: () => void;
  catalog: (options: { signal: AbortSignal }) => Promise<OpenGeniSiteToolCatalog>;
  call: (
    request: ToolGatewayCallRequest,
    options: { signal: AbortSignal },
  ) => Promise<ToolGatewayCallResponse>;
  declarations?: (options: { signal: AbortSignal }) => Promise<ToolGatewayDeclarationsResponse>;
  /**
   * The platform's connect card (advertised as `connections: 1`). The host
   * draws the card itself; these answer the App's `site.connections.*`.
   */
  connections?: SiteBridgeConnectionHandlers;
  /**
   * Personal sync opt-in (advertised as `syncs: 1`): the host shows its own
   * confirmation naming the tool, account and collection, and posts the
   * opt-in only after the viewer confirms. Resolves the viewer's final state.
   */
  syncs?: SiteBridgeSyncHandlers;
};

/** A host's sync opt-in confirmation, as the App's `site.data.syncs.optIn/optOut` reaches it. */
export type SiteBridgeSyncHandlers = {
  optIn: (
    request: { syncId: string; optedIn: boolean },
    options: { signal: AbortSignal },
  ) => Promise<{ optedIn: boolean }>;
};

/** A host's connect card, as the App's `site.connections` reaches it. */
export type SiteBridgeConnectionHandlers = {
  /** The card's items for this viewer; null when nothing can be connected here (a guest). */
  items: (options: { signal: AbortSignal }) => Promise<readonly ToolGatewaySiteSetupItem[] | null>;
  /** Run one item's single action with the host's own connect UI; resolves whether it finished. */
  connect: (item: ToolGatewaySiteSetupItem, options: { signal: AbortSignal }) => Promise<boolean>;
  /** Show the card again even after the viewer closed it; resolves whether one is shown. */
  show?: (options: { signal: AbortSignal }) => Promise<boolean> | boolean;
};

/** Viewer identity and sign-in, answered by the host itself (advertised as `viewer: 1`). */
export type SiteBridgeViewerHandlers = {
  viewer: (options: { signal: AbortSignal }) => Promise<SiteViewer> | SiteViewer;
  /** Defaults to `{ started: false }`: the viewer is already signed in or the host has no sign-in. */
  signIn?: (options: {
    signal: AbortSignal;
  }) => Promise<OpenGeniSiteSignInResult> | OpenGeniSiteSignInResult;
};

/**
 * The Site's address, answered by the host itself (advertised as `location: 1`).
 * The bridge resolves a Site's `navigate(to)` against `get()` and refuses
 * addresses outside the Site before `navigate` is called.
 */
export type SiteBridgeLocationHandlers = {
  get: () => OpenGeniSiteLocationValue;
  /** The Site's own origin when it has one (a published Site), so full addresses on it resolve too. */
  origin?: string;
  /**
   * Move the Site to `to` (already resolved within the Site) and return
   * where it is now. Throw (with a `code`) to refuse an address the host
   * keeps for itself. The host should call `SiteBridgeHost.notifyLocation`.
   */
  navigate: (
    to: OpenGeniSiteLocationValue,
    options: { replace: boolean },
  ) => OpenGeniSiteLocationValue | Promise<OpenGeniSiteLocationValue>;
};

export type SiteBridgeRequestValue =
  | OpenGeniSiteToolCatalog
  | ToolGatewayCallResponse
  | ToolGatewayDeclarationsResponse
  | ToolGatewayResolvedTool
  | ToolGatewayInvokeResponse
  | ToolGatewaySiteReadinessResponse
  | SiteViewer
  | OpenGeniSiteSignInResult
  | OpenGeniSiteLocationValue
  | { watching: boolean }
  | OpenGeniSiteConnectionStatus
  | { connected: boolean }
  | { shown: boolean }
  | { syncId: string; optedIn: boolean };

/** Capabilities the host advertises when a Site connects; Sites never ask for more. */
export function siteBridgeReadyMessage(
  bridge: SiteBridgeToolHandlers | undefined,
  viewer?: SiteBridgeViewerHandlers,
  location?: SiteBridgeLocationHandlers,
): OpenGeniSiteBridgeReadyMessage {
  return {
    type: OPENGENI_SITE_BRIDGE_READY,
    version: OPENGENI_SITE_BRIDGE_VERSION,
    ...(bridge?.resolve && bridge?.invoke ? { targetTools: 1 as const } : {}),
    ...(bridge?.readiness ? { toolReadiness: 1 as const } : {}),
    ...(bridge?.fetch && bridge.siteData ? { siteData: 1 as const } : {}),
    ...(bridge?.fetch && bridge.siteData && (bridge.dataChanges || bridge.subscribeDataChanges)
      ? { dataChanges: 1 as const }
      : {}),
    ...(viewer ? { viewer: 1 as const } : {}),
    ...(location ? { location: 1 as const } : {}),
    ...(bridge?.connections ? { connections: 1 as const } : {}),
    ...(bridge?.syncs ? { syncs: 1 as const } : {}),
  };
}

/**
 * The inline script a host puts at the top of Site HTML. It accepts exactly
 * one ready message with one port from the parent window and keeps that port
 * on a window global so SDK clients created later can still connect.
 */
export const SITE_BRIDGE_BOOTSTRAP_SCRIPT = `<script>(()=>{const key=${JSON.stringify(
  OPENGENI_SITE_BRIDGE_BOOTSTRAP_GLOBAL,
)};const parentWindow=window.parent;if(parentWindow===window)return;window.addEventListener("message",event=>{const data=event.data;if(event.source!==parentWindow||!data||data.type!==${JSON.stringify(
  OPENGENI_SITE_BRIDGE_READY,
)}||data.version!==${OPENGENI_SITE_BRIDGE_VERSION}||event.ports.length!==1)return;const port=event.ports[0];const previous=window[key]?.port;if(previous&&previous!==port)previous.close();Object.defineProperty(window,key,{configurable:true,value:{port}});port.start();});})();</script>`;

/** Insert the bootstrap script right after a leading doctype (or at the start). */
export function injectSiteBridgeBootstrap(html: string): string {
  const doctypeEnd = leadingDoctypeEnd(html);
  if (doctypeEnd >= 0) {
    return `${html.slice(0, doctypeEnd + 1)}${SITE_BRIDGE_BOOTSTRAP_SCRIPT}${html.slice(doctypeEnd + 1)}`;
  }
  return `${SITE_BRIDGE_BOOTSTRAP_SCRIPT}${html}`;
}

function leadingDoctypeEnd(html: string): number {
  const lower = html.toLowerCase();
  let cursor = html.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (cursor < html.length) {
    while (/\s/.test(html[cursor] ?? "")) cursor += 1;
    if (!html.startsWith("<!--", cursor)) break;
    const commentEnd = html.indexOf("-->", cursor + 4);
    if (commentEnd < 0) return -1;
    cursor = commentEnd + 3;
  }
  if (!lower.startsWith("<!doctype", cursor)) return -1;
  return html.indexOf(">", cursor + 9);
}

export type SiteBridgeHostSource = {
  /** Read on every request, so a host can swap handlers without reconnecting the Site. */
  tools: () => SiteBridgeToolHandlers | undefined;
  viewer?: () => SiteBridgeViewerHandlers | undefined;
  location?: () => SiteBridgeLocationHandlers | undefined;
};

/**
 * One frame's bridge host. Call `load(frame.contentWindow)` from the frame's
 * load event and `close()` when the frame goes away.
 */
export class SiteBridgeHost {
  private readonly requests = new SiteBridgeRequestRegistry();
  private readonly lease: SiteBridgeDocumentLease;
  private stopReadiness: (() => void) | null = null;
  private readinessSource: SiteBridgeToolHandlers["subscribeReadiness"] | null = null;
  private stopDataChanges: (() => void) | null = null;
  private dataChangesSource: SiteBridgeToolHandlers["subscribeDataChanges"] | null = null;

  constructor(
    private readonly source: SiteBridgeHostSource,
    options: { createMessageChannel?: () => MessageChannel } = {},
  ) {
    this.lease = new SiteBridgeDocumentLease(
      (data, ports) => this.attachToolPort(data, ports),
      () => this.requests.closeAll(),
      options.createMessageChannel,
    );
  }

  /** Offer the bootstrap port to a freshly loaded document. Returns false (and revokes) on reload. */
  load(frameWindow: Pick<Window, "postMessage">): boolean {
    return this.lease.load(frameWindow);
  }

  close(): void {
    this.stopReadiness?.();
    this.stopReadiness = null;
    this.readinessSource = null;
    this.stopDataChanges?.();
    this.stopDataChanges = null;
    this.dataChangesSource = null;
    this.lease.close();
  }

  /** Tell every connected client of the current document that what the viewer can do may have changed. */
  notifyToolReadiness(): void {
    this.post({
      type: OPENGENI_SITE_BRIDGE_EVENT,
      version: OPENGENI_SITE_BRIDGE_VERSION,
      event: "tool_readiness",
    });
  }

  /**
   * Tell every connected client of the current document that Site data
   * changed. Hints name collections only (or null for "anything"), never records.
   */
  notifyDataChanged(change: OpenGeniSiteDataChange): void {
    this.post({
      type: OPENGENI_SITE_BRIDGE_EVENT,
      version: OPENGENI_SITE_BRIDGE_VERSION,
      event: "data_changed",
      collections: change.collections ? [...change.collections] : null,
      seq: change.seq,
    });
  }

  private post(message: OpenGeniSiteBridgeEventMessage): void {
    for (const port of this.requests.ports()) {
      try {
        port.postMessage(message);
      } catch {
        // A port that can no longer post is cleaned up with its document.
      }
    }
  }

  /** Follow the current handlers' readiness changes (handlers may be swapped). */
  private followReadiness(tools: SiteBridgeToolHandlers | undefined): void {
    const subscribe = tools?.subscribeReadiness ?? null;
    if (subscribe === this.readinessSource) return;
    this.stopReadiness?.();
    this.readinessSource = subscribe;
    this.stopReadiness = subscribe ? subscribe(() => this.notifyToolReadiness()) : null;
  }

  /** Follow the current handlers' data hints (handlers may be swapped). */
  private followDataChanges(tools: SiteBridgeToolHandlers | undefined): void {
    const subscribe = tools?.subscribeDataChanges ?? null;
    if (subscribe === this.dataChangesSource) return;
    this.stopDataChanges?.();
    this.dataChangesSource = subscribe;
    this.stopDataChanges = subscribe ? subscribe((change) => this.notifyDataChanged(change)) : null;
  }

  /** Tell every connected client of the current document that the Site's address changed. */
  notifyLocation(location: OpenGeniSiteLocationValue): void {
    const value = openGeniSiteLocationValue(location);
    if (!value) return;
    this.post({
      type: OPENGENI_SITE_BRIDGE_EVENT,
      version: OPENGENI_SITE_BRIDGE_VERSION,
      event: "location",
      location: value,
    });
  }

  private attachToolPort(data: unknown, ports: readonly MessagePort[]): void {
    const port = openGeniSiteBridgePortFromBootstrap(data, ports);
    if (!port) return;
    const requests = this.requests;
    requests.addPort(port);
    port.addEventListener("message", (portEvent: MessageEvent<unknown>) => {
      const message = portEvent.data;
      if (isOpenGeniSiteBridgeCancelMessage(message)) {
        requests.cancel(port, message.requestId);
        return;
      }
      if (isSiteHttpRequest(message) && portEvent.ports.length === 1) {
        const controller = requests.start(port, message.requestId);
        if (!controller) {
          portEvent.ports[0]!.close();
          return;
        }
        void serveSiteHttp(
          message,
          portEvent.ports[0]!,
          async (request, signal) => {
            const fetch = this.source.tools()?.fetch;
            if (!fetch) throw new Error("This app host does not support the session SDK");
            return fetch(request, signal);
          },
          controller.signal,
        ).finally(() => requests.complete(port, message.requestId, controller));
        return;
      }
      if (!isOpenGeniSiteBridgeRequestMessage(message)) return;
      const controller = requests.start(port, message.requestId);
      if (!controller) {
        port.postMessage({
          type: OPENGENI_SITE_BRIDGE_RESPONSE,
          version: OPENGENI_SITE_BRIDGE_VERSION,
          requestId: message.requestId,
          ok: false,
          error: {
            code: "duplicate_request_id",
            message: "An app tool request with this id is already running",
            retryable: false,
          },
        } satisfies OpenGeniSiteBridgeResponseMessage);
        return;
      }
      void handleSiteBridgeRequest(
        this.source.tools(),
        message,
        controller.signal,
        this.source.viewer?.(),
        this.source.location?.(),
      )
        .then((value) => {
          if (!controller.signal.aborted) {
            port.postMessage({
              type: OPENGENI_SITE_BRIDGE_RESPONSE,
              version: OPENGENI_SITE_BRIDGE_VERSION,
              requestId: message.requestId,
              ok: true,
              value,
            } satisfies OpenGeniSiteBridgeResponseMessage);
          }
        })
        .catch((error) => {
          if (!controller.signal.aborted) {
            port.postMessage({
              type: OPENGENI_SITE_BRIDGE_RESPONSE,
              version: OPENGENI_SITE_BRIDGE_VERSION,
              requestId: message.requestId,
              ok: false,
              error: siteBridgeError(error, message.method === "call"),
            } satisfies OpenGeniSiteBridgeResponseMessage);
          }
        })
        .finally(() => requests.complete(port, message.requestId, controller));
    });
    port.addEventListener("messageerror", () => requests.closePort(port));
    port.start();
    const tools = this.source.tools();
    this.followReadiness(tools);
    this.followDataChanges(tools);
    port.postMessage(
      siteBridgeReadyMessage(tools, this.source.viewer?.(), this.source.location?.()),
    );
  }
}

export class SiteBridgeRequestRegistry {
  private readonly controllersByPort = new Map<MessagePort, Map<string, AbortController>>();

  /** The connected ports of the current document. */
  ports(): MessagePort[] {
    return [...this.controllersByPort.keys()];
  }

  addPort(port: MessagePort): void {
    // Several SDK clients may share one document bootstrap. Document teardown,
    // not another client connecting, revokes all of that document's ports.
    if (!this.controllersByPort.has(port)) this.controllersByPort.set(port, new Map());
  }

  start(port: MessagePort, requestId: string): AbortController | null {
    const controllers = this.controllersByPort.get(port);
    if (!controllers || controllers.has(requestId)) return null;
    const controller = new AbortController();
    controllers.set(requestId, controller);
    return controller;
  }

  cancel(port: MessagePort, requestId: string): void {
    const controllers = this.controllersByPort.get(port);
    const controller = controllers?.get(requestId);
    if (!controller) return;
    controller.abort(new Error("App tool request cancelled"));
    controllers!.delete(requestId);
  }

  complete(port: MessagePort, requestId: string, controller: AbortController): void {
    const controllers = this.controllersByPort.get(port);
    if (controllers?.get(requestId) === controller) controllers.delete(requestId);
  }

  closePort(port: MessagePort): void {
    const controllers = this.controllersByPort.get(port);
    if (!controllers) return;
    for (const controller of controllers.values()) {
      controller.abort(new Error("App tool bridge port closed"));
    }
    controllers.clear();
    this.controllersByPort.delete(port);
    port.close();
  }

  closeAll(): void {
    for (const port of [...this.controllersByPort.keys()]) this.closePort(port);
  }
}

export class SiteBridgeDocumentLease {
  private loaded = false;
  private frameWindow: Pick<Window, "postMessage"> | null = null;
  private bootstrapPort: MessagePort | null = null;

  constructor(
    private readonly attachToolPort: (data: unknown, ports: readonly MessagePort[]) => void,
    private readonly closeActivePorts: () => void,
    private readonly createMessageChannel: () => MessageChannel = () => new MessageChannel(),
  ) {}

  load(frameWindow: Pick<Window, "postMessage">): boolean {
    if (this.loaded) {
      this.close();
      // The same window loading again is its document navigating: revoked
      // for good. A new window is the browser re-creating the frame (the
      // iframe moved in the DOM), whose first document is the host's own.
      if (frameWindow === this.frameWindow) return false;
    }
    this.loaded = true;
    this.frameWindow = frameWindow;
    const channel = this.createMessageChannel();
    this.bootstrapPort = channel.port1;
    channel.port1.addEventListener("message", (event: MessageEvent<unknown>) => {
      this.attachToolPort(event.data, event.ports);
    });
    channel.port1.start();
    frameWindow.postMessage(
      {
        type: OPENGENI_SITE_BRIDGE_READY,
        version: OPENGENI_SITE_BRIDGE_VERSION,
      },
      "*",
      [channel.port2],
    );
    return true;
  }

  close(): void {
    this.bootstrapPort?.close();
    this.bootstrapPort = null;
    this.closeActivePorts();
  }
}

export function openGeniSiteBridgePortFromBootstrap(
  data: unknown,
  ports: readonly MessagePort[],
): MessagePort | null {
  if (!isOpenGeniSiteBridgeConnectMessage(data)) return null;
  return ports.length === 1 ? ports[0]! : null;
}

export async function handleSiteBridgeRequest(
  bridge: SiteBridgeToolHandlers | undefined,
  message: OpenGeniSiteBridgeRequestMessage,
  signal: AbortSignal,
  viewer?: SiteBridgeViewerHandlers,
  location?: SiteBridgeLocationHandlers,
): Promise<SiteBridgeRequestValue> {
  if (message.method === OPENGENI_SITE_BRIDGE_VIEWER_METHOD) {
    if (!viewer) throw siteBridgeHostError("viewer_unavailable", "This app host has no viewer");
    return await viewer.viewer({ signal });
  }
  if (message.method === OPENGENI_SITE_BRIDGE_SIGN_IN_METHOD) {
    if (!viewer?.signIn) return { started: false };
    const result = await viewer.signIn({ signal });
    return { started: result?.started === true };
  }
  if (message.method === OPENGENI_SITE_BRIDGE_LOCATION_METHOD) {
    if (!location)
      throw siteBridgeHostError("location_unsupported", "This app host has no location");
    return location.get();
  }
  if (message.method === OPENGENI_SITE_BRIDGE_NAVIGATE_METHOD) {
    if (!location)
      throw siteBridgeHostError(
        "location_unsupported",
        "This app host does not support navigation",
      );
    const to = resolveOpenGeniSiteLocation(
      location.get(),
      message.payload.to,
      ...(location.origin ? [location.origin] : []),
    );
    if (!to || isOpenGeniReservedSitePath(to.path))
      throw siteBridgeHostError(
        "invalid_location",
        "Navigate only to this app's own pages (not /_og or /__opengeni); open other addresses with a link or window.open",
      );
    return await location.navigate(to, { replace: message.payload.replace === true });
  }
  if (message.method === OPENGENI_SITE_BRIDGE_CONNECTIONS_STATUS_METHOD) {
    const connections = bridge?.connections;
    // Only the projection crosses: no ids or addresses reach App code.
    return siteConnectionStatus(connections ? await connections.items({ signal }) : null);
  }
  if (message.method === OPENGENI_SITE_BRIDGE_CONNECTIONS_CONNECT_METHOD) {
    const connections = bridge?.connections;
    const items = connections ? await connections.items({ signal }) : null;
    const key = message.payload.key;
    const item = items?.find((candidate) => key === undefined || candidate.key === key);
    if (!connections || !item) return { connected: false };
    return { connected: (await connections.connect(item, { signal })) === true };
  }
  if (message.method === OPENGENI_SITE_BRIDGE_CONNECTIONS_SHOW_METHOD) {
    const show = bridge?.connections?.show;
    return { shown: show ? (await show({ signal })) === true : false };
  }
  if (message.method === OPENGENI_SITE_BRIDGE_SYNCS_OPT_IN_METHOD) {
    const syncs = bridge?.syncs;
    if (!syncs)
      throw siteBridgeHostError(
        "syncs_unsupported",
        "This app host can't ask the viewer to join a sync",
      );
    const { syncId, optedIn } = message.payload;
    const result = await syncs.optIn({ syncId, optedIn }, { signal });
    return { syncId, optedIn: result.optedIn === true };
  }
  if (!bridge) throw new Error("App tool bridge is unavailable");
  if (message.method === OPENGENI_SITE_BRIDGE_WATCH_DATA_METHOD) {
    bridge.watchDataChanges?.();
    return { watching: Boolean(bridge.dataChanges || bridge.subscribeDataChanges) };
  }
  if (message.method === "resolve") {
    if (!bridge.resolve) throw new Error("Targeted app tools are unavailable");
    return await bridge.resolve({ target: message.payload.target }, { signal });
  }
  if (message.method === "invoke") {
    if (!bridge.invoke) throw new Error("Targeted app tools are unavailable");
    return await bridge.invoke(sanitizeOpenGeniSiteToolInvokeRequest(message.payload), { signal });
  }
  if (message.method === "readiness") {
    if (!bridge.readiness)
      throw siteBridgeHostError("readiness_unsupported", "This app host doesn't report readiness");
    return await bridge.readiness({ targets: [...message.payload.targets] }, { signal });
  }
  if (message.method === "catalog") return await bridge.catalog({ signal });
  if (message.method === "declarations") {
    if (!bridge.declarations) throw new Error("App tool declarations are unavailable");
    return await bridge.declarations({ signal });
  }
  return await bridge.call(sanitizeOpenGeniSiteToolCallRequest(message.payload!), { signal });
}

function siteBridgeHostError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export function siteBridgeError(
  error: unknown,
  legacyCall = false,
): {
  code: string;
  message: string;
  retryable: boolean;
  outcomeUnknown: boolean;
  /** The original error's code, when the bridge typed the failure (`SiteToolCallFailedError`). */
  details?: { code: string };
} {
  const candidate = error as {
    code?: unknown;
    message?: unknown;
    retryable?: unknown;
    outcomeUnknown?: unknown;
    details?: { code?: unknown };
    name?: unknown;
  };
  const nestedCode = candidate?.details?.code;
  const knownPreexecution = candidate?.retryable === true && candidate?.outcomeUnknown === false;
  const stale =
    knownPreexecution && (nestedCode === "tool_definition_stale" || nestedCode === "catalog_stale");
  // Historical saved bundles inspect code alone. A stale-named transport error
  // without known pre-execution proof must remain an error, not invite replay.
  const unsafeControl =
    legacyCall &&
    !knownPreexecution &&
    (candidate?.code === "catalog_stale" || candidate?.code === "tool_definition_stale");
  const message =
    typeof candidate?.message === "string" ? candidate.message : "App tool request failed";
  // A server answer that already says what the viewer can do next reaches
  // Site code as its typed code, as in the Opengeni frame.
  const typed =
    candidate?.name !== "SiteToolCallFailedError" &&
    typeof nestedCode === "string" &&
    Object.hasOwn(SITE_TOOL_TYPED_ANSWERS, nestedCode)
      ? SITE_TOOL_TYPED_ANSWERS[nestedCode]!
      : null;
  if (typed && (!typed.retryable || candidate?.outcomeUnknown === false))
    return {
      code: typed.code,
      message: siteToolFailureMessage(typed.code, null),
      retryable: typed.retryable,
      outcomeUnknown: false,
      details: { code: nestedCode as string },
    };
  return {
    code: stale
      ? (nestedCode as string)
      : unsafeControl
        ? "site_tool_call_failed"
        : typeof candidate?.code === "string"
          ? candidate.code
          : "site_tool_call_failed",
    message: unsafeControl ? `[${candidate.code}] ${message}` : message,
    retryable: candidate?.retryable === true,
    outcomeUnknown: candidate?.outcomeUnknown === true,
    ...(candidate?.name === "SiteToolCallFailedError" && typeof nestedCode === "string"
      ? { details: { code: nestedCode } }
      : {}),
  };
}
