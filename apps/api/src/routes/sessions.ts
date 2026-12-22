import type { Hono } from "hono";
import { registerSessionAccessMiddleware } from "./sessions/access";
import { registerCapabilityContinuationRoutes } from "./sessions/capability-continuations";
import { registerSessionCollectionRoutes } from "./sessions/collection";
import { registerHumanInputRoutes, registerSessionCommandRoutes } from "./sessions/commands";
import {
  registerSessionAgentRoutes,
  registerSessionConfigurationRoutes,
} from "./sessions/configuration";
import { registerSessionDetailRoutes } from "./sessions/detail";
import { registerSessionEventReadRoutes } from "./sessions/events";
import { registerSessionContextRoutes, registerSessionGoalRoutes } from "./sessions/goal";
import { registerSessionPolicyRoutes } from "./sessions/policy";
import { registerSandboxRecoveryRoutes, registerSessionQueueRoutes } from "./sessions/queue";
import { registerRealtimeRoutes } from "./sessions/realtime";
import { type SessionRouteDeps, createSessionRouteHelpers } from "./sessions/route-context";
import { registerSessionStateRoutes } from "./sessions/state";
import { registerTerminalRoutes } from "./sessions/terminal";
import { registerToolEventRoutes } from "./sessions/tool-events";
import { registerViewerRoutes } from "./sessions/viewers";
import { registerWorkspaceFileRoutes } from "./sessions/workspace-files";

export { withoutOrgAgentFieldsForPreflight } from "./sessions/collection";
export { goalProposalMatchesExpectedRevision } from "./sessions/goal";
export * from "./sessions/http-responses";
export * from "./sessions/list-query";
export { sessionRealtimeHttpError } from "./sessions/realtime";

export function registerSessionRoutes(app: Hono, deps: SessionRouteDeps): void {
  const helpers = createSessionRouteHelpers(deps);
  registerSessionAccessMiddleware(app, deps, helpers);
  registerSessionCollectionRoutes(app, deps);
  registerToolEventRoutes(app, deps);
  registerSessionDetailRoutes(app, deps, helpers);
  registerSessionConfigurationRoutes(app, deps);
  registerRealtimeRoutes(app, deps);
  registerSessionStateRoutes(app, deps, helpers);
  registerSessionPolicyRoutes(app, deps, helpers);
  registerCapabilityContinuationRoutes(app, deps, helpers);
  registerSessionAgentRoutes(app, deps);
  registerSessionGoalRoutes(app, deps);
  registerSessionContextRoutes(app, deps);
  registerSessionEventReadRoutes(app, deps);
  registerSessionQueueRoutes(app, deps, helpers);
  registerSandboxRecoveryRoutes(app, deps, helpers);
  registerSessionCommandRoutes(app, deps, helpers);
  registerHumanInputRoutes(app, deps);
  registerViewerRoutes(app, deps, helpers);
  registerWorkspaceFileRoutes(app, deps, helpers);
  registerTerminalRoutes(app, deps, helpers);
}
