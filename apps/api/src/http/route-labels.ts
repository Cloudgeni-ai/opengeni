import { boundedRegisteredRouteLabel } from "./registered-route-label";

const routeLabelPatterns: Array<{
  pattern: RegExp;
  label: string | ((match: RegExpMatchArray) => string);
}> = [
  {
    pattern: /^\/\.well-known\/oauth-authorization-server(?:\/.*)?$/,
    label: "/.well-known/oauth-authorization-server",
  },
  {
    pattern:
      /^\/\.well-known\/oauth-protected-resource\/v1\/workspaces\/[^/]+\/mcp(?:\/(docs|files))?$/,
    label: (match) =>
      `/.well-known/oauth-protected-resource/v1/workspaces/:workspaceId/mcp${match[1] ? `/${match[1]}` : ""}`,
  },
  {
    pattern: /^\/oauth\/(register|authorize|token)$/,
    label: (match) => `/oauth/${match[1]}`,
  },
  { pattern: /^\/healthz$/, label: "/healthz" },
  { pattern: /^\/readyz$/, label: "/readyz" },
  // Better Auth answers these behind one `/v1/auth/*` registration, so the
  // provider endpoints need an explicit closed set to stay distinguishable.
  {
    pattern:
      /^\/v1\/auth\/(sign-up\/email|sign-in\/email|sign-in\/social|sign-out|send-verification-email|verify-email|request-password-reset|reset-password|error|ok)$/,
    label: (match) => `/v1/auth/${match[1]}`,
  },
  { pattern: /^\/v1\/auth\/reset-password\/[^/]+$/, label: "/v1/auth/reset-password/:token" },
  {
    pattern: /^\/v1\/auth\/callback\/([^/]+)$/,
    label: (match) =>
      match[1] === "google" || match[1] === "github"
        ? `/v1/auth/callback/${match[1]}`
        : "/v1/auth/callback/:providerId",
  },
  { pattern: /^\/traffic-readyz$/, label: "/traffic-readyz" },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/codex\/connect\/start$/,
    label: "/v1/workspaces/:workspaceId/codex/connect/start",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/codex\/connect\/poll$/,
    label: "/v1/workspaces/:workspaceId/codex/connect/poll",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/codex\/status$/,
    label: "/v1/workspaces/:workspaceId/codex/status",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/codex\/source$/,
    label: "/v1/workspaces/:workspaceId/codex/source",
  },
  {
    pattern: /^\/v1\/organizations\/[^/]+\/codex\/(accounts|settings)$/,
    label: (match) => `/v1/organizations/:organizationId/codex/${match[1]}`,
  },
  {
    pattern: /^\/v1\/organizations\/[^/]+\/codex\/connect\/(start|poll)$/,
    label: (match) => `/v1/organizations/:organizationId/codex/connect/${match[1]}`,
  },
  {
    pattern:
      /^\/v1\/organizations\/[^/]+\/codex\/accounts\/[^/]+(?:\/(activate|allocator|extra-credits))?$/,
    label: "/v1/organizations/:organizationId/codex/accounts/:accountId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/antigravity\/(accounts|connect\/(?:start|complete))$/,
    label: (match) => `/v1/workspaces/:workspaceId/antigravity/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/antigravity\/accounts\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/antigravity/accounts/:accountId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/cursor\/(accounts|connect\/(?:start|poll))$/,
    label: (match) => `/v1/workspaces/:workspaceId/cursor/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/cursor\/accounts\/[^/]+(?:\/allocator)?$/,
    label: "/v1/workspaces/:workspaceId/cursor/accounts/:accountId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/supergrok\/connect\/(start|poll)$/,
    label: (match) => `/v1/workspaces/:workspaceId/supergrok/connect/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/supergrok\/(status|accounts|settings)$/,
    label: (match) => `/v1/workspaces/:workspaceId/supergrok/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/supergrok\/accounts\/[^/]+\/(activate|allocator)$/,
    label: (match) => `/v1/workspaces/:workspaceId/supergrok/accounts/:accountId/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/supergrok\/accounts\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/supergrok/accounts/:accountId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/codex\/usage$/,
    label: "/v1/workspaces/:workspaceId/codex/usage",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/codex$/,
    label: "/v1/workspaces/:workspaceId/codex",
  },
  { pattern: /^\/metrics$/, label: "/metrics" },
  { pattern: /^\/v1\/config\/client$/, label: "/v1/config/client" },
  { pattern: /^\/v1\/config\/content-security$/, label: "/v1/config/content-security" },
  { pattern: /^\/v1\/image-proxy$/, label: "/v1/image-proxy" },
  { pattern: /^\/v1\/client-errors$/, label: "/v1/client-errors" },
  { pattern: /^\/v1\/analytics-consent$/, label: "/v1/analytics-consent" },
  { pattern: /^\/v1\/billing$/, label: "/v1/billing" },
  { pattern: /^\/v1\/billing\/checkout$/, label: "/v1/billing/checkout" },
  { pattern: /^\/v1\/billing\/usage$/, label: "/v1/billing/usage" },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/insights$/,
    label: "/v1/workspaces/:workspaceId/insights",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/insights\/usage$/,
    label: "/v1/workspaces/:workspaceId/insights/usage",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/insights\/calls$/,
    label: "/v1/workspaces/:workspaceId/insights/calls",
  },
  {
    pattern: /^\/v1\/organizations\/[^/]+\/insights\/usage$/,
    label: "/v1/organizations/:accountId/insights/usage",
  },
  {
    pattern: /^\/v1\/organizations\/[^/]+\/insights\/calls$/,
    label: "/v1/organizations/:accountId/insights/calls",
  },
  {
    pattern: /^\/v1\/billing\/entitlements$/,
    label: "/v1/billing/entitlements",
  },
  { pattern: /^\/v1\/webhooks\/stripe$/, label: "/v1/webhooks/stripe" },
  { pattern: /^\/v1\/webhooks\/events\/[^/]+$/, label: "/v1/webhooks/events/:routeId" },
  { pattern: /^\/v1\/webhooks\/github$/, label: "/v1/webhooks/github" },
  {
    pattern: /^\/v1\/webhooks\/apps\/[^/]+\/[^/]+$/,
    label: "/v1/webhooks/apps/:workspaceId/:webhookId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/mcp$/,
    label: "/v1/workspaces/:workspaceId/mcp",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/mcp\/docs$/,
    label: "/v1/workspaces/:workspaceId/mcp/docs",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/mcp\/files$/,
    label: "/v1/workspaces/:workspaceId/mcp/files",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/tools\/catalog$/,
    label: "/v1/workspaces/:workspaceId/tools/catalog",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/tools\/(resolve|invoke|approval-review|target-approvals|manifest|readiness|site-setup|site-consent|site-allowances\/reset)$/,
    label: (match) => `/v1/workspaces/:workspaceId/tools/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/tools\/calls$/,
    label: "/v1/workspaces/:workspaceId/tools/calls",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/tools\/approvals$/,
    label: "/v1/workspaces/:workspaceId/tools/approvals",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/tools\/declarations$/,
    label: "/v1/workspaces/:workspaceId/tools/declarations",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/default-rig$/,
    label: "/v1/workspaces/:workspaceId/default-rig",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions$/,
    label: "/v1/workspaces/:workspaceId/sessions",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/session-imports$/,
    label: "/v1/workspaces/:workspaceId/session-imports",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/session-imports\/[^/]+\/events$/,
    label: "/v1/workspaces/:workspaceId/session-imports/:importId/events",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/session-message-search$/,
    label: "/v1/workspaces/:workspaceId/session-message-search",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/control-events\/stream$/,
    label: "/v1/workspaces/:workspaceId/control-events/stream",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/live-events\/stream$/,
    label: "/v1/workspaces/:workspaceId/live-events/stream",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/interaction-events\/stream$/,
    label: "/v1/workspaces/:workspaceId/interaction-events/stream",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/attached-browsers\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/attached-browsers/:deviceId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/attached-browsers$/,
    label: "/v1/workspaces/:workspaceId/attached-browsers",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-identities\/[^/]+\/revisions$/,
    label: "/v1/workspaces/:workspaceId/browser-identities/:identityId/revisions",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-identities\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/browser-identities/:identityId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-identities$/,
    label: "/v1/workspaces/:workspaceId/browser-identities",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/downloads\/[^/]+\/save$/,
    label:
      "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/downloads/:downloadId/save",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/downloads\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/downloads/:downloadId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/downloads$/,
    label: "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/downloads",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/auth-runs\/[^/]+\/external-auth\/interactive$/,
    label:
      "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/auth-runs/:authRunId/external-auth/interactive",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/auth-runs\/[^/]+\/(external-auth|report|verify)$/,
    label: (match) =>
      `/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/auth-runs/:authRunId/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/auth-runs\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/auth-runs/:authRunId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/auth-runs$/,
    label: "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/auth-runs",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/targets\/[^/]+\/(diagnostics|observation|select)$/,
    label: (match) =>
      `/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/targets/:targetId/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/targets\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/targets/:targetId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/operations\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/operations/:operationId",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/(actions|attachments|clipboard|end|heartbeat|resume|revisions|suspend|targets)$/,
    label: (match) => `/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-sessions$/,
    label: "/v1/workspaces/:workspaceId/browser-sessions",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/computer-sessions\/[^/]+\/targets\/[^/]+\/observation$/,
    label:
      "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/targets/:targetId/observation",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/computer-sessions\/[^/]+\/targets\/[^/]+\/screenshot$/,
    label:
      "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/targets/:targetId/screenshot",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/computer-sessions\/[^/]+\/operations\/[^/]+$/,
    label:
      "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/operations/:operationId",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/computer-sessions\/[^/]+\/(actions|native-calls|attachments|clipboard|end|heartbeat|targets)$/,
    label: (match) =>
      `/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/computer-sessions\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/computer-sessions$/,
    label: "/v1/workspaces/:workspaceId/computer-sessions",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/network-routes\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/network-routes/:networkRouteId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/network-routes$/,
    label: "/v1/workspaces/:workspaceId/network-routes",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/site-auth-connections\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/site-auth-connections/:siteAuthConnectionId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/site-auth-connections$/,
    label: "/v1/workspaces/:workspaceId/site-auth-connections",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/auth-runs\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/auth-runs/:authRunId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/auth-runs$/,
    label: "/v1/workspaces/:workspaceId/auth-runs",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/interaction-interventions\/[^/]+\/resolve$/,
    label: "/v1/workspaces/:workspaceId/interaction-interventions/:interventionId/resolve",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/interaction-interventions\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/interaction-interventions/:interventionId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/interaction-interventions$/,
    label: "/v1/workspaces/:workspaceId/interaction-interventions",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/control-events$/,
    label: "/v1/workspaces/:workspaceId/control-events",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/inference-control$/,
    label: "/v1/workspaces/:workspaceId/inference-control",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/pause-timer$/,
    label: "/v1/workspaces/:workspaceId/pause-timer",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/fs\/(list|list-batch|read|write|delete|move|mkdir)$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/fs/:operation",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/git\/(status|diff|read-batch|log|show)$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/git/:operation",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/terminal\/(exec|pty)$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/terminal/:operation",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/terminal\/pty\/(write|resize|close)$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/terminal/pty/:action",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/events\/stream$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/events/stream",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/(visibility|forks|model-settings)$/,
    label: (match) => `/v1/workspaces/:workspaceId/sessions/:id/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/lineage$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/lineage",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/events$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/events",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/turns$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/turns",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/queue\/[^/]+\/(move|edit|steer|delete)$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/queue/:turnId/:action",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/queue$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/queue",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/composer-draft\/submit$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/composer-draft/submit",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/composer-draft$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/composer-draft",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/(control|steer)$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/:controlAction",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/stream-capabilities$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/stream-capabilities",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/viewers\/[^/]+\/renew-streams$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/viewers/:viewerId/renew-streams",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/viewers\/[^/]+\/heartbeat$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/viewers/:viewerId/heartbeat",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/viewers\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/viewers/:viewerId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/viewers$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/viewers",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/goal$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/goal",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/files\/uploads$/,
    label: "/v1/workspaces/:workspaceId/files/uploads",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/files\/uploads\/[^/]+\/complete$/,
    label: "/v1/workspaces/:workspaceId/files/uploads/:id/complete",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/files\/[^/]+\/download-url$/,
    label: "/v1/workspaces/:workspaceId/files/:id/download-url",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/files\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/files/:id",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/artifacts\/[^/]+\/content$/,
    label: "/v1/workspaces/:workspaceId/artifacts/:id/content",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/artifacts\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/artifacts/:id",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/api-keys$/,
    label: "/v1/workspaces/:workspaceId/api-keys",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/api-keys\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/api-keys/:id",
  },
  {
    pattern: /^\/v1\/organizations\/[^/]+\/api-keys$/,
    label: "/v1/organizations/:organizationId/api-keys",
  },
  {
    pattern: /^\/v1\/organizations\/[^/]+\/api-keys\/[^/]+$/,
    label: "/v1/organizations/:organizationId/api-keys/:id",
  },
  {
    pattern: /^\/v1\/workspaces\/external$/,
    label: "/v1/workspaces/external",
  },
  {
    pattern: /^\/v1\/workspaces\/external\/[^/]+\/[^/]+\/session-imports$/,
    label: "/v1/workspaces/external/:source/:externalId/session-imports",
  },
  {
    pattern: /^\/v1\/workspaces\/external\/[^/]+\/[^/]+\/session-imports\/[^/]+\/events$/,
    label: "/v1/workspaces/external/:source/:externalId/session-imports/:importId/events",
  },
  {
    pattern: /^\/v1\/workspaces\/external\/[^/]+\/[^/]+\/allowance\/grants$/,
    label: "/v1/workspaces/external/:source/:externalId/allowance/grants",
  },
  {
    pattern: /^\/v1\/workspaces\/external\/[^/]+\/[^/]+\/allowance$/,
    label: "/v1/workspaces/external/:source/:externalId/allowance",
  },
  {
    pattern: /^\/v1\/workspaces\/external\/[^/]+\/[^/]+\/allowance\/state$/,
    label: "/v1/workspaces/external/:source/:externalId/allowance/state",
  },
  {
    pattern: /^\/v1\/workspaces\/external\/[^/]+\/[^/]+\/usage\/me$/,
    label: "/v1/workspaces/external/:source/:externalId/usage/me",
  },
  {
    pattern: /^\/v1\/workspaces\/external\/[^/]+\/[^/]+\/usage$/,
    label: "/v1/workspaces/external/:source/:externalId/usage",
  },
  {
    pattern:
      /^\/v1\/workspaces\/external\/[^/]+\/[^/]+\/members\/external\/[^/]+\/[^/]+\/allowance$/,
    label:
      "/v1/workspaces/external/:source/:externalId/members/external/:memberSource/:memberExternalId/allowance",
  },
  {
    pattern: /^\/v1\/workspaces\/external\/[^/]+\/[^/]+\/members\/[^/]+\/allowance$/,
    label: "/v1/workspaces/external/:source/:externalId/members/:subjectId/allowance",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/allowance\/grants$/,
    label: "/v1/workspaces/:workspaceId/allowance/grants",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/allowance$/,
    label: "/v1/workspaces/:workspaceId/allowance",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/allowance\/state$/,
    label: "/v1/workspaces/:workspaceId/allowance/state",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/usage\/me$/,
    label: "/v1/workspaces/:workspaceId/usage/me",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/usage$/,
    label: "/v1/workspaces/:workspaceId/usage",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/members\/external\/[^/]+\/[^/]+\/allowance$/,
    label: "/v1/workspaces/:workspaceId/members/external/:source/:externalId/allowance",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/members\/[^/]+\/allowance$/,
    label: "/v1/workspaces/:workspaceId/members/:subjectId/allowance",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/scheduled-tasks$/,
    label: "/v1/workspaces/:workspaceId/scheduled-tasks",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/scheduled-tasks\/[^/]+\/pause$/,
    label: "/v1/workspaces/:workspaceId/scheduled-tasks/:id/pause",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/scheduled-tasks\/[^/]+\/resume$/,
    label: "/v1/workspaces/:workspaceId/scheduled-tasks/:id/resume",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/scheduled-tasks\/[^/]+\/trigger$/,
    label: "/v1/workspaces/:workspaceId/scheduled-tasks/:id/trigger",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/scheduled-tasks\/[^/]+\/runs$/,
    label: "/v1/workspaces/:workspaceId/scheduled-tasks/:id/runs",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/scheduled-tasks\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/scheduled-tasks/:id",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/document-bases$/,
    label: "/v1/workspaces/:workspaceId/document-bases",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/document-bases\/[^/]+\/documents\/[^/]+\/reindex$/,
    label: "/v1/workspaces/:workspaceId/document-bases/:id/documents/:documentId/reindex",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/document-bases\/[^/]+\/documents\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/document-bases/:id/documents/:documentId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/document-bases\/[^/]+\/documents$/,
    label: "/v1/workspaces/:workspaceId/document-bases/:id/documents",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/document-bases\/[^/]+\/search$/,
    label: "/v1/workspaces/:workspaceId/document-bases/:id/search",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/document-bases\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/document-bases/:id",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/knowledge\/search$/,
    label: "/v1/workspaces/:workspaceId/knowledge/search",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/knowledge\/memories\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/knowledge/memories/:id",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/knowledge\/memories$/,
    label: "/v1/workspaces/:workspaceId/knowledge/memories",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/app$/,
    label: "/v1/workspaces/:workspaceId/github/app",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/action-policies$/,
    label: "/v1/workspaces/:workspaceId/github/action-policies",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/repositories$/,
    label: "/v1/workspaces/:workspaceId/github/repositories",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/repositories\/sync$/,
    label: "/v1/workspaces/:workspaceId/github/repositories/sync",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/connect$/,
    label: "/v1/workspaces/:workspaceId/github/connect",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/installations\/select$/,
    label: "/v1/workspaces/:workspaceId/github/installations/select",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/installations\/[^/]+\/configure$/,
    label: "/v1/workspaces/:workspaceId/github/installations/:installationId/configure",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/installations$/,
    label: "/v1/workspaces/:workspaceId/github/installations",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/installations\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/github/installations/:installationId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/app-manifest$/,
    label: "/v1/workspaces/:workspaceId/github/app-manifest",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/capabilities$/,
    label: "/v1/workspaces/:workspaceId/capabilities",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/capabilities\/discovery\/mcp-registry$/,
    label: "/v1/workspaces/:workspaceId/capabilities/discovery/mcp-registry",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/capabilities\/[^/]+\/enable$/,
    label: "/v1/workspaces/:workspaceId/capabilities/:id/enable",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/capabilities\/[^/]+\/disable$/,
    label: "/v1/workspaces/:workspaceId/capabilities/:id/disable",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/integrations\/preview$/,
    label: "/v1/workspaces/:workspaceId/integrations/preview",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/integrations\/install$/,
    label: "/v1/workspaces/:workspaceId/integrations/install",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/integrations\/definitions$/,
    label: "/v1/workspaces/:workspaceId/integrations/definitions",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/integrations\/[^/]+\/instances\/[^/]+\/uninstall-preview$/,
    label:
      "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/uninstall-preview",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/integrations\/[^/]+\/instances\/[^/]+\/facets\/[^/]+\/browse$/,
    label:
      "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey/browse",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/integrations\/[^/]+\/instances\/[^/]+\/facets\/[^/]+\/source$/,
    label:
      "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey/source",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/integrations\/[^/]+\/instances\/[^/]+\/facets\/[^/]+\/pause$/,
    label:
      "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey/pause",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/integrations\/[^/]+\/instances\/[^/]+\/facets\/[^/]+\/resume$/,
    label:
      "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey/resume",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/integrations\/[^/]+\/instances\/[^/]+\/facets\/[^/]+$/,
    label:
      "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/integrations\/[^/]+\/instances\/[^/]+\/facets$/,
    label: "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/integrations\/[^/]+\/instances\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/integrations$/,
    label: "/v1/workspaces/:workspaceId/integrations",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/skills\/preview$/,
    label: "/v1/workspaces/:workspaceId/skills/preview",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/skills\/install$/,
    label: "/v1/workspaces/:workspaceId/skills/install",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/skills\/[^/]+\/uninstall-preview$/,
    label: "/v1/workspaces/:workspaceId/skills/:id/uninstall-preview",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/skills\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/skills/:id",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/plugins\/preview$/,
    label: "/v1/workspaces/:workspaceId/plugins/preview",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/plugins$/,
    label: "/v1/workspaces/:workspaceId/plugins",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/plugins\/install$/,
    label: "/v1/workspaces/:workspaceId/plugins/install",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/plugins\/[^/]+\/uninstall-preview$/,
    label: "/v1/workspaces/:workspaceId/plugins/:pluginKey/uninstall-preview",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/plugins\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/plugins/:pluginKey",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/social\/connections$/,
    label: "/v1/workspaces/:workspaceId/social/connections",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/social\/posts$/,
    label: "/v1/workspaces/:workspaceId/social/posts",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/attention-counts$/,
    label: "/v1/workspaces/:workspaceId/attention-counts",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections$/,
    label: "/v1/workspaces/:workspaceId/connections",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/oauth\/start$/,
    label: "/v1/workspaces/:workspaceId/connections/oauth/start",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/github$/,
    label: "/v1/workspaces/:workspaceId/connections/github",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/github\/oauth\/start$/,
    label: "/v1/workspaces/:workspaceId/connections/github/oauth/start",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/[^/]+\/github\/reconnect$/,
    label: "/v1/workspaces/:workspaceId/connections/:connectionId/github/reconnect",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/[^/]+\/github\/repositories\/verify$/,
    label: "/v1/workspaces/:workspaceId/connections/:connectionId/github/repositories/verify",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/[^/]+\/github\/repositories$/,
    label: "/v1/workspaces/:workspaceId/connections/:connectionId/github/repositories",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/integrations\/oauth\/start$/,
    label: "/v1/workspaces/:workspaceId/integrations/oauth/start",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/slack-bot\/install$/,
    label: "/v1/workspaces/:workspaceId/connections/slack-bot/install",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/fiken\/install$/,
    label: "/v1/workspaces/:workspaceId/connections/fiken/install",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/fiken\/oauth\/start$/,
    label: "/v1/workspaces/:workspaceId/connections/fiken/oauth/start",
  },
  {
    pattern: /^\/v1\/integrations\/fiken\/callback$/,
    label: "/v1/integrations/fiken/callback",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/connections/:connectionId",
  },
  {
    pattern: /^\/v1\/git\/personal\/[^/]+\/info\/refs$/,
    label: "/v1/git/personal/:routeId/info/refs",
  },
  {
    pattern: /^\/v1\/git\/personal\/[^/]+\/git-upload-pack$/,
    label: "/v1/git/personal/:routeId/git-upload-pack",
  },
  {
    pattern: /^\/v1\/git\/personal\/[^/]+\/git-receive-pack$/,
    label: "/v1/git/personal/:routeId/git-receive-pack",
  },
  { pattern: /^\/v1\/catalog-assets\/.+$/, label: "/v1/catalog-assets/*" },
  { pattern: /^\/v1\/app-assets\/.+$/, label: "/v1/app-assets/*" },
  {
    pattern: /^\/v1\/public\/session-avatars\/[^/]+$/,
    label: "/v1/public/session-avatars/:file",
  },
  {
    pattern: /^\/v1\/integrations\/oauth\/callback$/,
    label: "/v1/integrations/oauth/callback",
  },
  { pattern: /^\/v1\/integrations\/nango\/connect$/, label: "/v1/integrations/nango/connect" },
  {
    pattern: /^\/v1\/integrations\/nango\/connect\/complete$/,
    label: "/v1/integrations/nango/connect/complete",
  },
  { pattern: /^\/v1\/integrations\/nango\/webhook$/, label: "/v1/integrations/nango/webhook" },
  { pattern: /^\/v1\/billing\/integration-usage$/, label: "/v1/billing/integration-usage" },
  {
    pattern: /^\/v1\/integrations\/provider-oauth\/callback$/,
    label: "/v1/integrations/provider-oauth/callback",
  },
  {
    pattern: /^\/v1\/integrations\/github-personal\/oauth\/callback$/,
    label: "/v1/integrations/github-personal/oauth/callback",
  },
  {
    pattern: /^\/v1\/integrations\/oauth\/client-metadata\.json$/,
    label: "/v1/integrations/oauth/client-metadata.json",
  },
  {
    pattern: /^\/v1\/integrations\/slack\/callback$/,
    label: "/v1/integrations/slack/callback",
  },
  {
    pattern: /^\/v1\/social\/oauth\/callback$/,
    label: "/v1/social/oauth/callback",
  },
  {
    pattern: /^\/v1\/enrollments\/device\/start$/,
    label: "/v1/enrollments/device/start",
  },
  {
    pattern: /^\/v1\/enrollments\/device\/poll$/,
    label: "/v1/enrollments/device/poll",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/enrollments\/device\/approve$/,
    label: "/v1/workspaces/:workspaceId/enrollments/device/approve",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/enrollments\/[^/]+\/revoke$/,
    label: "/v1/workspaces/:workspaceId/enrollments/:id/revoke",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/enrollments$/,
    label: "/v1/workspaces/:workspaceId/enrollments",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/machines\/[^/]+\/metrics\/series$/,
    label: "/v1/workspaces/:workspaceId/machines/:enrollmentId/metrics/series",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/machines\/[^/]+\/operation-policy$/,
    label: "/v1/workspaces/:workspaceId/machines/:enrollmentId/operation-policy",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/machines\/[^/]+\/update$/,
    label: "/v1/workspaces/:workspaceId/machines/:enrollmentId/update",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/machines\/[^/]+\/screen-control$/,
    label: "/v1/workspaces/:workspaceId/machines/:enrollmentId/screen-control",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/machines\/[^/]+\/privacy-settings$/,
    label: "/v1/workspaces/:workspaceId/machines/:enrollmentId/privacy-settings",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/machines\/[^/]+\/audience\/preview$/,
    label: "/v1/workspaces/:workspaceId/machines/:enrollmentId/audience/preview",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/machines\/[^/]+\/audience$/,
    label: "/v1/workspaces/:workspaceId/machines/:enrollmentId/audience",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/machines\/[^/]+\/reach$/,
    label: "/v1/workspaces/:workspaceId/machines/:enrollmentId/reach",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/machines$/,
    label: "/v1/workspaces/:workspaceId/machines",
  },
  {
    pattern: /^\/v1\/github\/app-manifest\/callback$/,
    label: "/v1/github/app-manifest/callback",
  },
  { pattern: /^\/v1\/github\/setup$/, label: "/v1/github/setup" },
  {
    pattern: /^\/v1\/github\/install\/callback$/,
    label: "/v1/github/install/callback",
  },
  {
    pattern: /^\/v1\/github\/oauth\/callback$/,
    label: "/v1/github/oauth/callback",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId",
  },
];

/**
 * Bounded route label for metrics, spans, and request logs. Explicit patterns
 * keep established label spellings stable; any other request answered by a
 * registered handler uses that handler's code-owned path template (see
 * `registeredHandlerRoutePath`). Only unregistered paths fall into `unknown`.
 */
export function routeLabel(pathname: string, registeredRoutePath?: string | null): string {
  if (/^\/v1\/workspaces\/[^/]+\/transcriptions$/.test(pathname))
    return "/v1/workspaces/:workspaceId/transcriptions";
  for (const candidate of routeLabelPatterns) {
    const match = pathname.match(candidate.pattern);
    if (match) {
      return typeof candidate.label === "string" ? candidate.label : candidate.label(match);
    }
  }
  const registered = boundedRegisteredRouteLabel(registeredRoutePath);
  if (registered) return registered;
  return pathname.startsWith("/v1/") ? "/v1/unknown" : "/unknown";
}
