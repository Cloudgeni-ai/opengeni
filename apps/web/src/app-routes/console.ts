import {
  parseConsoleAgentSearch,
  parseConsoleMembersSearch,
  parseConsoleSearch,
  parseConsoleSessionsSearch,
  parseConsoleUsageSearch,
} from "@/lib/console-route";
import { createRoute } from "@tanstack/react-router";
import {
  LazyConsoleAgentRoute,
  LazyConsoleAgentsRoute,
  LazyConsoleApiKeysRoute,
  LazyConsoleMembersRoute,
  LazyConsoleNewAgentRoute,
  LazyConsoleNewApiKeyRoute,
  LazyConsoleNewToolServerRoute,
  LazyConsoleOverviewRoute,
  LazyConsoleSessionRoute,
  LazyConsoleSessionsRoute,
  LazyConsoleSettingsRoute,
  LazyConsoleShellRoute,
  LazyConsoleToolServerRoute,
  LazyConsoleToolServersRoute,
  LazyConsoleUsageRoute,
  LazyConsoleWorkspacesRoute,
} from "./lazy-pages";
import { rootRoute } from "./root";

// Opengeni Console: the organization surface for products that embed
// Opengeni. Its own frame (no chat rail); every page keeps `?org`.
export const consoleRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "console",
  validateSearch: parseConsoleSearch,
  component: LazyConsoleShellRoute,
});

export const consoleIndexRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "/",
  component: LazyConsoleOverviewRoute,
});

export const consoleSessionsRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "sessions",
  validateSearch: parseConsoleSessionsSearch,
  component: LazyConsoleSessionsRoute,
});

export const consoleSessionRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "sessions/$workspaceId/$sessionId",
  component: LazyConsoleSessionRoute,
});

export const consoleWorkspacesRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "workspaces",
  component: LazyConsoleWorkspacesRoute,
});

export const consoleApiKeysRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "api-keys",
  component: LazyConsoleApiKeysRoute,
});

export const consoleNewApiKeyRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "api-keys/new",
  component: LazyConsoleNewApiKeyRoute,
});

export const consoleAgentsRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "agents",
  component: LazyConsoleAgentsRoute,
});

export const consoleNewAgentRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "agents/new",
  component: LazyConsoleNewAgentRoute,
});

export const consoleAgentRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "agents/$agentId",
  validateSearch: parseConsoleAgentSearch,
  component: LazyConsoleAgentRoute,
});

export const consoleToolServersRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "tool-servers",
  component: LazyConsoleToolServersRoute,
});

export const consoleNewToolServerRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "tool-servers/new",
  component: LazyConsoleNewToolServerRoute,
});

export const consoleToolServerRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "tool-servers/$serverKey",
  component: LazyConsoleToolServerRoute,
});

export const consoleMembersRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "members",
  validateSearch: parseConsoleMembersSearch,
  component: LazyConsoleMembersRoute,
});

export const consoleUsageRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "usage",
  validateSearch: parseConsoleUsageSearch,
  component: LazyConsoleUsageRoute,
});

export const consoleSettingsRoute = createRoute({
  getParentRoute: () => consoleRoute,
  path: "settings",
  component: LazyConsoleSettingsRoute,
});
