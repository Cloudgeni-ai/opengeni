import { AttachedBrowserDeviceCollection } from "./interaction/attached-browsers";
import { BrowserIdentityCollection } from "./interaction/browser-identities";
import { BrowserSessionCollection } from "./interaction/browser-sessions";
import { ComputerSessionCollection } from "./interaction/computer-sessions";
import { InteractionInterventionCollection } from "./interaction/interventions";
import { NetworkRouteCollection } from "./interaction/network-routes";
import { AuthRunCollection, SiteAuthConnectionCollection } from "./interaction/sign-ins";
import type { BrowserInteractionTransport } from "./interaction/transport";

export type {
  ComputerNativeCallRequest,
  ComputerNativeReceipt,
  ComputerOperationReceipt,
} from "@opengeni/contracts";
export type {
  BrowserDomReadRequest,
  BrowserDomReadResponse,
  BrowserDomSafeAttribute,
  BrowserTargetState,
} from "@opengeni/contracts";
export * from "./interaction/attached-browser-types";
export * from "./interaction/attached-browsers";
export * from "./interaction/browser-identities";
export * from "./interaction/browser-identity-types";
export * from "./interaction/browser-sessions";
export * from "./interaction/browser-types";
export * from "./interaction/common";
export * from "./interaction/computer-sessions";
export * from "./interaction/computer-types";
export * from "./interaction/constants";
export * from "./interaction/frames";
export * from "./interaction/intervention-types";
export * from "./interaction/interventions";
export * from "./interaction/network-route-types";
export * from "./interaction/network-routes";
export * from "./interaction/sign-in-types";
export * from "./interaction/sign-ins";
export * from "./interaction/transport";

/** Framework-free resource facade over the public interaction HTTP API. */
export class OpenGeniInteractionClient {
  readonly attachedBrowsers: AttachedBrowserDeviceCollection;
  readonly authRuns: AuthRunCollection;
  readonly browsers: BrowserSessionCollection;
  readonly computers: ComputerSessionCollection;
  readonly identities: BrowserIdentityCollection;
  readonly interventions: InteractionInterventionCollection;
  readonly networkRoutes: NetworkRouteCollection;
  readonly siteAuthConnections: SiteAuthConnectionCollection;

  constructor(transport: BrowserInteractionTransport) {
    this.attachedBrowsers = new AttachedBrowserDeviceCollection(transport);
    this.authRuns = new AuthRunCollection(transport);
    this.browsers = new BrowserSessionCollection(transport);
    this.computers = new ComputerSessionCollection(transport);
    this.identities = new BrowserIdentityCollection(transport);
    this.interventions = new InteractionInterventionCollection(transport);
    this.networkRoutes = new NetworkRouteCollection(transport);
    this.siteAuthConnections = new SiteAuthConnectionCollection(transport);
  }
}
