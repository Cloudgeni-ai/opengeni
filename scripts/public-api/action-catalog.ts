/**
 * The organization MCP server's action catalog: every API route a person can
 * use, as one callable action. It starts from every route the API registers
 * (all deployment flags on), takes names and schemas from the public surface
 * manifest where it has them, and leaves out only the exemptions below.
 * Regenerate with `bun scripts/public-api/action-catalog.ts --write`; a test
 * fails when a registered route is neither in the catalog nor exempt.
 * `--check` fails when either committed file differs from a fresh render.
 */
import * as contracts from "@opengeni/contracts";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import { parseSync } from "oxc-parser";
import { z } from "zod";

import { createApp } from "../../apps/api/src/app";
import surface from "./surface.gen.json";
import { ACTION_SCHEMA_IMPORTS_PATH, renderActionSchemaImports } from "./action-schema-imports";
import { actionSecretFields } from "./action-secrets";

export type { ActionCatalogEntry } from "../../packages/contracts/src/app-action-catalog-types";
import type { ActionCatalogEntry } from "../../packages/contracts/src/app-action-catalog-types";

/**
 * Routes that are not actions a person takes, each with the reason. Provider
 * consent steps stay in the catalog: an agent calling one is told to finish it
 * in the browser.
 */
export const ACTION_CATALOG_EXEMPTIONS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /^\/v1\/workspaces\/:workspaceId\/organization-skills\//,
    reason:
      "organization backend Skill management; connected agents keep the existing Skill actions",
  },
  {
    pattern: /^\/v1\/workspaces\/:workspaceId\/sessions\/:sessionId\/configuration$/,
    reason:
      "configuration read for compact UI clients; the existing getSession agent action already returns the full configuration",
  },
  {
    pattern: /^\/v1\/workspaces\/:workspaceId\/sessions\/:sessionId\/tool-event-bindings$/,
    reason: "server-side verification for an embedding product projecting tool events as its user",
  },
  {
    pattern:
      /^\/v1\/workspaces\/:workspaceId\/sessions\/:sessionId\/realtime\/webrtc\/connections$/,
    reason:
      "prepares a voice call's WebRTC connection in the caller's browser before they press Start; it only works with that browser's own offer",
  },
  {
    pattern:
      /^\/v1\/workspaces\/:workspaceId\/sessions\/:sessionId\/viewers\/:viewerId\/renew-streams$/,
    reason:
      "keeps the terminal or desktop a person has open connected; it only works with the stream token that viewer's own browser holds",
  },
  {
    pattern: /^\/v1\/workspaces\/:workspaceId\/sessions\/:sessionId\/model-settings$/,
    reason: "product API for session defaults; agents keep using session_set_model",
  },
  {
    pattern: /^\/v1\/workspaces\/:workspaceId\/scheduled-tasks\/hidden-chat(\/|$)/,
    reason:
      "a signed-in person's own automations whose chat is hidden from them; it answers no agent",
  },
  {
    pattern: /^\/v1\/me\/keyboard-shortcuts$/,
    reason: "the keys a person records in the shortcut overview; agents get no action for them",
  },
  {
    pattern: /^\/v1\/workspaces\/:workspaceId\/decisions$/,
    reason: "stateless product inference API; agents use the internal configured decision model",
  },
  {
    pattern: /^\/v1\/workspaces\/:workspaceId\/embeddings$/,
    reason:
      "stateless product inference API for a product's own embeddings; not an action a person takes",
  },
  { pattern: /^\/v1\/auth\//, reason: "Opengeni sign-in itself" },
  {
    pattern: /^\/v1\/site-auth\//,
    reason: "signing a person in to a published Site, from their own signed-in browser",
  },
  {
    pattern: /^\/v1\/site-runtime(\/|$)/,
    reason: "published Site gateway calls, signed by the gateway",
  },
  {
    pattern: /^\/v1\/app-assets(\/|$)/,
    reason: "files of multi-file app versions, loaded by the app's frame",
  },
  {
    pattern: /^\/v1\/native-app\//,
    reason: "signing the native app in and out, and its push device: the app's own credential",
  },
  {
    pattern: /^\/v1\/me\/ai-processing-consent$/,
    reason: "the person's own cross-organization disclosure and explicit AI processing permission",
  },
  {
    pattern: /^\/v1\/me\/account-deletion$/,
    reason: "the person must request deletion in their own signed-in browser or native app",
  },
  {
    pattern: /^\/v1\/me\/appearance$/,
    reason: "the person's own look, changed in their signed-in settings",
  },
  {
    pattern: /^\/v1\/me\/model-picker$/,
    reason: "the person's own model picker choice, changed in their signed-in settings",
  },
  { pattern: /^\/v1\/identity(\/|$)/, reason: "sign-in methods and account recovery" },
  {
    pattern: /^\/v1\/organizations\/:organizationId\/identity\/(jwks\.json|\.well-known\/)/,
    reason: "an organization's public issuer documents, read by outside apps and clouds",
  },
  {
    pattern:
      /\/callback$|^\/v1\/integrations\/connect\/finished$|^\/v1\/(pr-review\/)?github\/setup$|\/client-metadata\.json$/,
    reason: "a provider's browser redirect back to Opengeni, and the page it ends on",
  },
  {
    pattern:
      /^\/v1\/webhooks\/|^\/v1\/integrations\/(slack\/(commands|events|interactions)|teams\/messages)$/,
    reason: "calls from other services, signed by them",
  },
  {
    pattern: /^\/v1\/integrations\/nango\/(connect|connect\/complete|webhook)$/,
    reason:
      "the Nango Connect page and its completion, bound to a signed state, and Nango's signed webhook",
  },
  { pattern: /^\/v1\/git\//, reason: "git protocol for sandboxes" },
  {
    pattern: /^\/v1\/github\/personal\/gateway\//,
    reason: "the GitHub gateway gh uses as the person from a sandbox",
  },
  { pattern: /^\/v1\/enrollments\//, reason: "a machine enrolling itself" },
  {
    pattern: /^\/v1\/office\/workbook-tickets$/,
    reason: "the Office add-in connecting its own workbook socket",
  },
  { pattern: /^\/v1\/(analytics-consent|client-errors)$/, reason: "browser telemetry" },
  { pattern: /^\/v1\/catalog-assets\//, reason: "static files" },
  {
    pattern: /^\/v1\/shared-sessions\//,
    reason: "a signed-out read of a chat share link; the link itself is the credential",
  },
  {
    pattern:
      /^\/v1\/workspaces\/:workspaceId\/(recordings|recording-people|recording-models|upcoming-meetings)(\/|$)/,
    reason:
      "meeting recordings reach agents through the meetings_search, meeting_read, meeting_notes_save and meeting_update tools",
  },
  {
    pattern: /^\/v1\/(workspaces\/:workspaceId\/)?decision-cards(\/|$)/,
    reason:
      "the person's own stack of decision cards; agents use the decision_card tool, which records an answer an agent gave for the person as the agent's",
  },
  {
    pattern: /^\/v1\/workspaces\/:workspaceId\/sessions\/:sessionId\/workspace-access\/approvals$/,
    reason:
      "the person's own yes on an approval card, which gives the chat access with it; no agent or key may answer for them",
  },
  {
    pattern:
      /^\/v1\/workspaces\/:workspaceId\/sessions\/:sessionId\/realtime\/:realtimeId\/recording$/,
    reason:
      "a voice call's own client recording its caller's media; the chat's agent reads it through recording_audio and recording_frames",
  },
];

export function isActionCatalogExempt(path: string): boolean {
  return ACTION_CATALOG_EXEMPTIONS.some((exemption) => exemption.pattern.test(path));
}

/**
 * Registered actions no MCP caller can ever complete: they act on the
 * person's own account across organizations, or are an identity ceremony in
 * their own signed-in browser, which neither a connected agent (MCP OAuth),
 * an agent with session admin access nor an organization API key has. They
 * stay in the catalog, so every route is accounted for, but the MCP server
 * hides them from search and describe and a direct call answers with this
 * reason instead of a bare 401. Everything else an agent with the person's
 * full access can do as them. Matched against "METHOD /path".
 */
export const ACTION_CATALOG_BROWSER_ONLY: ReadonlyArray<{
  pattern: RegExp;
  reason: string;
  /** What an agent uses instead, when the person needn't do it in the browser. */
  agentAlternative?: string;
}> = [
  {
    pattern: /^POST \/v1\/workspaces\/:workspaceId\/antigravity\/connect\//,
    reason:
      "connecting a Google Antigravity account is a Google sign-in, which the account's owner does in their own signed-in browser",
  },
  {
    pattern: /^POST \/v1\/workspaces\/:workspaceId\/cursor\/connect\//,
    reason:
      "connecting a Cursor account is a Cursor sign-in, which the account's owner does in their own signed-in browser",
  },
  {
    pattern:
      /^PUT \/v1\/workspaces\/:workspaceId\/integrations\/teams\/bot$|^POST \/v1\/workspaces\/:workspaceId\/integrations\/teams\/(bot|link)\/microsoft-sign-in$|^POST \/v1\/workspaces\/:workspaceId\/integrations\/teams\/link$/,
    reason:
      "connecting Teams and linking an account requires the person's own signed-in Opengeni browser",
  },
  {
    pattern:
      /^(POST \/v1\/organizations(\/additional)?|GET \/v1\/organization-(memberships|invitations)|POST \/v1\/organization-invitations\/:invitationId\/accept)$/,
    reason:
      "it acts on the person's own account across organizations (creating an organization, listing their memberships or invitations, accepting an invitation), and an agent works in one organization",
  },
  {
    pattern: /^\w+ \/v1\/organizations\/:organizationId\/recovery(\/|$)/,
    reason:
      "organization recovery is for when someone can't sign in, so each step is proven by that person's own browser sign-in",
  },
  {
    pattern: /^\w+ \/v1\/workspaces\/:workspaceId\/identity-links(\/|$)/,
    reason:
      "linking a product user to an Opengeni account is confirmed by that person signed in to Opengeni, or started by the embedding product as its user",
  },
  {
    pattern: /^PUT \/v1\/workspaces\/:workspaceId\/sessions\/:sessionId\/usage-limit$/,
    reason:
      "a task's usage limit bounds what agents may spend, so only a person in the Opengeni app or the embedding product's server can change it, never an agent",
  },
  {
    pattern: /^POST \/v1\/workspaces\/:workspaceId\/skills\/content\/:skillId\/approve$/,
    reason:
      "a Skill change waits so that the person can look at it first, and an agent can't approve its own",
    agentAlternative: "The person approves it from its card in the chat or in Knowledge > Review.",
  },
  {
    pattern: /^POST \/v1\/\w+\/:\w+\/codex\/accounts\/:accountId\/reset-credits\/prepare$/,
    reason: "it is the web app's confirmation step for redeeming a usage-limit reset",
    agentAlternative:
      "Redeem the reset with its reset-credits/redeem action, in one call: the person's approval of that call is the confirmation.",
  },
  {
    pattern: /^PUT \/v1\/workspaces\/:workspaceId\/personal-instructions$/,
    reason:
      "a person's own instructions change in the app by that person; an agent's changes go through the Instructions learning mode",
    agentAlternative:
      'Use instruction_policy_save with target "personal"; it follows the Instructions learning mode.',
  },
  {
    pattern:
      /^POST \/v1\/workspaces\/:workspaceId\/personal-instructions\/changes\/:revisionId\/:action$/,
    reason:
      "it can accept a suggested change to a person's own instructions, and that review is the person's",
    agentAlternative:
      "To undo or dismiss a change, use the actions whose path ends in /undo or /dismiss. To accept a suggestion, the person presses Apply on it in the chat or under Knowledge > Instructions > Personal.",
  },
];

export function actionCatalogBrowserOnlyRule(
  method: string,
  path: string,
): (typeof ACTION_CATALOG_BROWSER_ONLY)[number] | undefined {
  const key = `${method} ${path}`;
  return ACTION_CATALOG_BROWSER_ONLY.find((rule) => rule.pattern.test(key));
}

/** A registered route and the source of its handlers, which name its inputs. */
export type RegisteredRoute = { method: string; path: string; sources?: readonly string[] };

/** What a route reads from the request, as its handler source shows. */
export type RouteInputs = {
  body: string[];
  query: string[];
  queryParameters: string[];
  /** The workspace permission the handler's first access check requires. */
  permission?: string;
};

/**
 * Request bodies neither the handler source nor the SDK names, because the
 * handler reads loose fields itself or hands the request to a shared helper.
 * Matched against "METHOD /path"; each names a schema exported by
 * @opengeni/contracts that the route accepts. A test keeps every entry needed.
 */
export const ACTION_REQUEST_SCHEMAS: ReadonlyArray<{ pattern: RegExp; request: string }> = [
  {
    pattern: /^PATCH \/v1\/\w+\/:\w+\/codex\/accounts\/:accountId$/,
    request: "SubscriptionAccountRenameRequest",
  },
  {
    pattern: /^PATCH \/v1\/workspaces\/:workspaceId\/codex\/settings$/,
    request: "SubscriptionRotationSettingsRequest",
  },
  {
    pattern: /^POST \/v1\/\w+\/:\w+\/codex\/connect\/poll$/,
    request: "SubscriptionConnectPollRequest",
  },
  {
    pattern: /^POST \/v1\/workspaces\/:workspaceId\/codex\/apps$/,
    request: "CodexAppsDesignationRequest",
  },
];

export function fallbackRequestSchemas(method: string, path: string): string[] {
  const key = `${method} ${path}`;
  const match = ACTION_REQUEST_SCHEMAS.find((rule) => rule.pattern.test(key));
  return match ? [match.request] : [];
}

const CONTRACTS = contracts as Record<string, unknown>;

function contractSchema(name: string): z.ZodType | null {
  const candidate = CONTRACTS[name];
  return candidate instanceof z.ZodType ? candidate : null;
}

// oxc-parser's ESTree nodes, loosely typed: only a few fields are read.
type AstNode = { type: string; [key: string]: any };

function astNodes(root: unknown): AstNode[] {
  const nodes: AstNode[] = [];
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const child of value) visit(child);
      return;
    }
    const node = value as AstNode;
    if (typeof node.type === "string") nodes.push(node);
    for (const [key, child] of Object.entries(node)) if (key !== "parent") visit(child);
  };
  visit(root);
  return nodes;
}

function calleeName(call: AstNode): string | null {
  const callee = call.callee;
  if (callee?.type === "Identifier") return callee.name;
  if (callee?.type === "MemberExpression" && !callee.computed) return callee.property.name;
  return null;
}

function propertyName(node: AstNode | undefined): string | null {
  if (!node) return null;
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  return null;
}

/** `<context>.req.query("name")`, `<context>.req.queries()` and the like. */
function requestQueryCall(call: AstNode): boolean {
  const callee = call.callee;
  return (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    (callee.property.name === "query" || callee.property.name === "queries") &&
    callee.object?.type === "MemberExpression" &&
    !callee.object.computed &&
    callee.object.property.name === "req"
  );
}

/** Top-level keys of an inline `z.object({...})` schema, through chained calls. */
function inlineObjectKeys(node: AstNode | undefined): string[] {
  let current = node;
  while (current?.type === "CallExpression") {
    const callee = current.callee;
    if (
      callee?.type === "MemberExpression" &&
      callee.property?.name === "object" &&
      current.arguments[0]?.type === "ObjectExpression"
    ) {
      return objectKeys(current.arguments[0]);
    }
    current = callee?.type === "MemberExpression" ? callee.object : undefined;
  }
  return [];
}

function objectKeys(node: AstNode | undefined): string[] {
  if (node?.type !== "ObjectExpression" && node?.type !== "ObjectPattern") return [];
  return node.properties.flatMap((property: AstNode) =>
    property.type === "Property" && !property.computed ? [propertyName(property.key)!] : [],
  );
}

/**
 * The inputs a route reads, from its handler source. Routes validate client
 * input with `parseRequestJson(c, Schema)`, `parseRequestBody(Schema, body)`
 * and `parseRequestQuery(Schema, query)` (apps/api/src/http/request-body.ts),
 * or a route-local helper that takes the context and a schema
 * (`parseBody(c, Schema)`), and read query parameters with
 * `c.req.query("name")` or from `c.req.query()`. Only body and query schemas
 * exported by @opengeni/contracts count: those are the ones describe can show.
 */
export function routeInputs(sources: readonly string[]): RouteInputs {
  const body: string[] = [];
  const looseBody: string[] = [];
  const query: string[] = [];
  const queryParameters = new Set<string>();
  for (const source of sources) {
    const parsed = parseSync("handler.js", `(${source});`);
    if (parsed.errors.length > 0) continue;
    const nodes = astNodes(parsed.program);
    const handler = nodes.find(
      (node) =>
        node.type === "ArrowFunctionExpression" ||
        node.type === "FunctionExpression" ||
        node.type === "FunctionDeclaration",
    );
    const context = handler?.params?.[0]?.type === "Identifier" ? handler.params[0].name : null;
    const readsBody = nodes.some(
      (node) =>
        node.type === "CallExpression" &&
        (calleeName(node) === "readRequestJson" ||
          (calleeName(node) === "json" &&
            node.callee.object?.type === "MemberExpression" &&
            node.callee.object.property?.name === "req")),
    );
    // Values bound to the whole query (`const query = c.req.query()`).
    const queryBindings = new Set<string>();
    for (const node of nodes) {
      if (node.type === "VariableDeclarator" && node.init?.type === "CallExpression") {
        if (requestQueryCall(node.init) && node.init.arguments.length === 0) {
          if (node.id.type === "Identifier") queryBindings.add(node.id.name);
          for (const key of objectKeys(node.id)) queryParameters.add(key);
        }
      }
      if (node.type !== "CallExpression") continue;
      const name = calleeName(node);
      const [first, second] = node.arguments as AstNode[];
      if (requestQueryCall(node)) {
        const parameter = propertyName(first);
        if (first?.type === "Literal" && parameter) queryParameters.add(parameter);
        continue;
      }
      if (name === "parseRequestQuery") {
        if (first?.type === "Identifier" && contractSchema(first.name)) {
          query.push(first.name);
          const schema = contractSchema(first.name);
          if (schema instanceof z.ZodObject) {
            for (const key of Object.keys(schema.shape)) queryParameters.add(key);
          }
        }
        for (const key of inlineObjectKeys(first)) queryParameters.add(key);
        continue;
      }
      // `parseRequestBody` also validates values a route assembles from its
      // path, so it names the body only when the handler reads one.
      if (name === "parseRequestBody" && first?.type === "Identifier" && readsBody) {
        if (contractSchema(first.name)) looseBody.push(first.name);
        continue;
      }
      if (
        context &&
        first?.type === "Identifier" &&
        first.name === context &&
        second?.type === "Identifier" &&
        contractSchema(second.name)
      ) {
        body.push(second.name);
      }
    }
    for (const node of nodes) {
      if (
        node.type === "MemberExpression" &&
        node.object?.type === "Identifier" &&
        queryBindings.has(node.object.name)
      ) {
        const key = node.computed ? propertyName(node.property) : node.property.name;
        if (key) queryParameters.add(key);
      }
    }
  }
  return {
    body: [...new Set([...body, ...looseBody])].slice(0, 1),
    query: [...new Set(query)],
    queryParameters: [...queryParameters].sort(),
    ...gatePermission(sources),
  };
}

/**
 * The shared access checks, with the permission each requires, or null for
 * the ones that take it as their last argument (`await requireAccessGrant(c,
 * deps, workspaceId, "sessions:read")`). Workspace settings need
 * workspace:admin; only a Personal workspace's own named owner gets in
 * without it, and nobody acting through another product is that owner.
 * Shared workspace content (instructions and their reviews, a shared
 * workspace's name, custom model entries) needs
 * sessions:create from a person acting as themselves.
 */
const ACCESS_GATES: Readonly<Record<string, string | null>> = {
  requireAccessGrant: null,
  requireAccessGrantAuthorization: null,
  requireFreshAccessGrant: null,
  requireIntegrationSetupAuthorization: "connections:write",
  requireMachineAccessGrant: null,
  // An organization check: `await requireAccountPermission(c, deps, accountId, "billing:read")`.
  requireAccountPermission: null,
  requireWorkspaceContributorGrant: "sessions:create",
  requireWorkspaceSettingsGrant: "workspace:admin",
  requireWorkspaceSettingsAuthorization: "workspace:admin",
  // A shared workspace's Members surface: `await requireWorkspaceMemberManagementAuthority(c, deps, workspaceId, "members:manage")`.
  // Organization admins also get in through their managed session; the
  // permission is what everyone else needs.
  requireWorkspaceMemberManagementAuthority: null,
};

/**
 * Timing wrappers a route may run its access check inside (`await
 * measureInsightsPhase(observe, "auth", () => requireAccessGrant(...))`).
 * Only these count: each always calls the work it is given, exactly once,
 * and passes on its refusal, so the check can't be skipped. A test runs each
 * one to keep that true; an unlisted wrapper names no permission.
 */
export const ACCESS_GATE_WRAPPERS: ReadonlySet<string> = new Set([
  "measureInsightsPhase",
  "measureSessionCreatePhase",
]);

/**
 * Route-local access helpers that take an operation name rather than a
 * permission (`await authorize(c, deps, "read")`), with the permission each
 * operation needs a person in the workspace to hold first, or null for none.
 * The usage and allowance routes (apps/api/src/routes/usage-allowances.ts):
 * reading the workspace's usage and setting a member's allowance need
 * workspace:admin, reading the workspace budget needs sessions:create (a
 * person who can start chats there), setting the workspace budget needs an
 * organization admin, and reading one's own usage needs nothing. Organization keys have
 * their own way in; the route's own checks still decide. A test keeps the
 * operations equal to that file's `Operation` type and checks that every
 * route calling the helper gets its operation's permission.
 */
export const ACCESS_GATE_OPERATIONS: Readonly<
  Record<string, Readonly<Record<string, string | null>>>
> = {
  authorize: {
    read: "workspace:admin",
    "budget-read": "sessions:create",
    "member-write": "workspace:admin",
    "workspace-write": "account:admin",
    own: null,
  },
};

/** The permission an access-check call names: a shared gate's own or last argument, or a helper operation's. */
function gateCallPermission(call: AstNode): string | null {
  const name = calleeName(call) ?? "";
  const args = call.arguments as AstNode[];
  const gate = Object.hasOwn(ACCESS_GATES, name) ? ACCESS_GATES[name] : undefined;
  const last = args.at(-1);
  const literal = last?.type === "Literal" && typeof last.value === "string" ? last.value : null;
  const operations = ACCESS_GATE_OPERATIONS[name];
  const permission =
    gate !== undefined
      ? (gate ?? literal)
      : operations && literal !== null && args.length === 3 && Object.hasOwn(operations, literal)
        ? operations[literal]!
        : null;
  return permission != null && contracts.Permission.safeParse(permission).success
    ? permission
    : null;
}

function isGateCall(call: AstNode): boolean {
  const name = calleeName(call) ?? "";
  return (
    Object.hasOwn(ACCESS_GATES, name) ||
    (Object.hasOwn(ACCESS_GATE_OPERATIONS, name) && (call.arguments as AstNode[]).length === 3)
  );
}

/**
 * The permission a route requires before it does anything else: the one its
 * handler passes to a shared access check (`await requireAccessGrant(c, deps,
 * workspaceId, "sessions:read")`) or the operation it passes to a listed
 * helper (`await authorize(c, deps, "read")`), in its opening declarations
 * and statements, before any branch, return or throw that could skip it. The
 * check may open a `try { } finally { }` block (no `catch` that could swallow
 * its refusal), or be what the arrow function given to a listed wrapper
 * returns. Every handler of the route must name the same one. Anything less
 * certain names none.
 */
function gatePermission(sources: readonly string[]): { permission?: string } {
  const gateCall = (expression: AstNode | null | undefined): AstNode | null => {
    const call = expression?.type === "AwaitExpression" ? expression.argument : expression;
    if (call?.type !== "CallExpression") return null;
    if (isGateCall(call)) return call;
    if (expression?.type !== "AwaitExpression" || !ACCESS_GATE_WRAPPERS.has(calleeName(call) ?? ""))
      return null;
    for (const argument of call.arguments as AstNode[]) {
      if (argument.type !== "ArrowFunctionExpression" || argument.body?.type === "BlockStatement")
        continue;
      const inner = gateCall(argument.body);
      if (inner) return inner;
    }
    return null;
  };
  // The gate's permission; null when something before it could skip it or it
  // names none; undefined when these statements hold no gate at all.
  const scan = (statements: readonly AstNode[]): string | null | undefined => {
    for (const statement of statements) {
      if (statement.type === "TryStatement")
        return statement.handler ? null : (scan(statement.block.body) ?? null);
      const expressions =
        statement.type === "VariableDeclaration"
          ? (statement.declarations as AstNode[]).map((declarator) => declarator.init)
          : statement.type === "ExpressionStatement"
            ? [statement.expression]
            : null;
      if (!expressions) return null;
      for (const expression of expressions) {
        const call = expression?.type === "AwaitExpression" ? gateCall(expression) : null;
        if (!call) continue;
        return gateCallPermission(call);
      }
    }
    return undefined;
  };
  const found = sources.map((source) => {
    const parsed = parseSync("handler.js", `(${source});`);
    if (parsed.errors.length > 0) return null;
    const handler = astNodes(parsed.program).find(
      (node) => node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression",
    );
    if (handler?.body?.type !== "BlockStatement") return null;
    return scan(handler.body.body as AstNode[]) ?? null;
  });
  const [first] = found;
  return first && found.every((permission) => permission === first) ? { permission: first } : {};
}

/**
 * What a route returns, matched against "METHOD /path", where the public
 * surface manifest can't name it: the SDK types it by hand, or one SDK method
 * serves several routes, so the manifest gives each of them every response
 * that method can see. Each names a schema exported by @opengeni/contracts
 * that describes what the route returns, so a secret in it (a sign-in code)
 * marks the action, and a secret only another route returns (a tool approval
 * token) doesn't mark a plain read. Takes precedence over the manifest.
 */
export const ACTION_RESPONSE_SCHEMAS: ReadonlyArray<{ pattern: RegExp; response: string }> = [
  {
    pattern: /^POST \/v1\/\w+\/:\w+\/(codex|supergrok)\/connect\/start$/,
    response: "SubscriptionDeviceSignInStart",
  },
  {
    pattern: /^GET \/v1\/workspaces\/:workspaceId\/tools\/catalog$/,
    response: "ToolGatewayCatalog",
  },
  {
    pattern: /^GET \/v1\/workspaces\/:workspaceId\/tools\/declarations$/,
    response: "ToolGatewayDeclarationsResponse",
  },
  {
    pattern: /^POST \/v1\/workspaces\/:workspaceId\/tools\/manifest$/,
    response: "ToolGatewayManifestResponse",
  },
  {
    pattern: /^POST \/v1\/workspaces\/:workspaceId\/tools\/resolve$/,
    response: "ToolGatewayResolvedTool",
  },
  {
    pattern: /^GET \/v1\/workspaces\/:workspaceId\/scheduled-tasks\/:taskId$/,
    response: "ScheduledTask",
  },
  {
    pattern: /^POST \/v1\/workspaces\/:workspaceId\/tools\/site-consent$/,
    response: "ToolGatewaySiteConsentResponse",
  },
];

/**
 * The override for a route, checked so it can only narrow: where the manifest
 * names responses, the override must be one of them, so a typo or a broad
 * pattern can't silently drop a secret the route really returns.
 */
function declaredResponseSchemas(
  method: string,
  path: string,
  manifested: readonly string[],
): string[] | null {
  const key = `${method} ${path}`;
  const match = ACTION_RESPONSE_SCHEMAS.find((rule) => rule.pattern.test(key));
  if (!match) return null;
  if (manifested.length > 0 && !manifested.includes(match.response))
    throw new Error(
      `${key}: response override ${match.response} is not one the manifest names (${manifested.join(", ")})`,
    );
  return [match.response];
}

/**
 * Every callable /v1 route the API registers, with every route-gating flag on,
 * in both managed and configured deployments. Middleware and catch-all mounts
 * (including the MCP servers themselves) are not actions.
 */
export function registeredApiRoutes(): RegisteredRoute[] {
  const seen = new Map<string, { method: string; path: string; sources: string[] }>();
  for (const productAccessMode of ["managed", "configured"] as const) {
    const settings = testSettings({
      authRequired: true,
      accessKey: "action-catalog",
      productAccessMode,
      betterAuthSecret: "action-catalog-inventory-secret-32-bytes",
      publicBaseUrl: "http://opengeni.test",
      integrationsEnabled: true,
      codexSubscriptionEnabled: true,
      supergrokSubscriptionEnabled: true,
      antigravitySubscriptionEnabled: true,
      cursorSubscriptionEnabled: true,
      localEnginesUrl: "http://engines.test",
      localEnginesKey: "c".repeat(64),
      claudeSubscriptionEnabled: true,
      sandboxSelfhostedEnabled: true,
      sandboxDesktopEnabled: true,
      streamControlEnabled: true,
      mcpOauthEnabled: true,
    });
    const observability = createObservability(settings, { component: "api" });
    observability.info = () => undefined;
    observability.warn = () => undefined;
    const app = createApp({
      settings,
      observability,
      db: {} as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
    });
    for (const route of app.routes) {
      if (route.method === "ALL" || route.handler.length >= 2) continue;
      if (!route.path.startsWith("/v1/")) continue;
      const key = `${route.method} ${route.path}`;
      const known = seen.get(key) ?? { method: route.method, path: route.path, sources: [] };
      const source = route.handler.toString();
      if (!known.sources.includes(source)) known.sources.push(source);
      seen.set(key, known);
    }
  }
  return [...seen.values()];
}

/** SDK helpers that wrap many routes; they never name one action. */
const GENERIC_SDK_NAMES = new Set([
  "createSessionProxyHandler",
  "connectTransport",
  "forWorkspace",
]);

/**
 * SDK methods that read a route through an opt-in query variant. The route's
 * plain method names the action: `findGoal` is `getGoal` with `?absent=null`,
 * `listWorkspacesPage` is one page of `listWorkspaces`, and `listProjectChats`
 * is `listSessionPage` with `?view=project_chats`.
 */
const QUERY_VARIANT_SDK_NAMES = new Set(["findGoal", "listWorkspacesPage", "listProjectChats"]);

type ManifestRoute = {
  method: string;
  path: string;
  sdk: string[];
  request: string[];
  response: string[];
};

export function buildActionCatalog(
  registered: ReadonlyArray<RegisteredRoute>,
  manifest: ReadonlyArray<ManifestRoute> = surface.routes,
): ActionCatalogEntry[] {
  const described = new Map(manifest.map((route) => [`${route.method} ${route.path}`, route]));
  const sources = new Map(
    registered.map((route) => [`${route.method} ${route.path}`, route.sources ?? []] as const),
  );
  const keys = new Set(sources.keys());
  for (const route of manifest) keys.add(`${route.method} ${route.path}`);
  const included = [...keys]
    .map((key) => {
      const [method, path] = [key.slice(0, key.indexOf(" ")), key.slice(key.indexOf(" ") + 1)];
      const route = described.get(key);
      const inputs = routeInputs(sources.get(key) ?? []);
      const reads = method === "GET" || method === "HEAD";
      // What the handler validates is the action's input; the SDK's parameter
      // types name it only where the handler shows nothing.
      const derived = reads ? inputs.query : inputs.body;
      const manifested = route?.request ?? [];
      const request =
        derived.length > 0
          ? derived
          : manifested.length > 0
            ? manifested
            : fallbackRequestSchemas(method, path);
      const response = route?.response ?? [];
      return {
        method,
        path,
        sdk: route?.sdk ?? [],
        request,
        query: inputs.queryParameters,
        permission: inputs.permission,
        response: declaredResponseSchemas(method, path, response) ?? response,
      };
    })
    .filter((route) => !isActionCatalogExempt(route.path));
  const preferred = included.map((route) => {
    const names = route.sdk.map((name) => name.split(".").pop()!);
    return (
      names.find((name) => !GENERIC_SDK_NAMES.has(name) && !QUERY_VARIANT_SDK_NAMES.has(name)) ??
      names[0] ??
      null
    );
  });
  const counts = new Map<string, number>();
  for (const name of preferred) if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  return included
    .map((route, index) => {
      const name = preferred[index];
      const browserOnly = actionCatalogBrowserOnlyRule(route.method, route.path);
      const secretFields = actionSecretFields(route);
      return {
        id: name && counts.get(name) === 1 ? name : `${route.method} ${route.path}`,
        method: route.method,
        path: route.path,
        request: [...route.request],
        ...(route.query.length > 0 ? { query: [...route.query] } : {}),
        response: [...route.response],
        ...(browserOnly ? { browserOnly: browserOnly.reason } : {}),
        ...(browserOnly?.agentAlternative
          ? { agentAlternative: browserOnly.agentAlternative }
          : {}),
        ...(route.permission ? { permission: route.permission } : {}),
        ...(secretFields.length > 0 ? { secretFields } : {}),
      };
    })
    .sort((left, right) => left.id.localeCompare(right.id));
}

export function renderActionCatalog(entries: ActionCatalogEntry[]): string {
  return `// Generated by scripts/public-api/action-catalog.ts from the registered API routes. Do not edit.
import type { ActionCatalogEntry } from "./app-action-catalog-types";

export const ACTION_CATALOG: readonly ActionCatalogEntry[] = ${JSON.stringify(entries, null, 2)};
`;
}

export const ACTION_CATALOG_PATH = new URL(
  "../../packages/contracts/src/app-action-catalog.gen.ts",
  import.meta.url,
);

if (import.meta.main && process.argv.includes("--write")) {
  const catalog = buildActionCatalog(registeredApiRoutes());
  await Bun.write(ACTION_CATALOG_PATH, renderActionCatalog(catalog));
  await Bun.write(ACTION_SCHEMA_IMPORTS_PATH, renderActionSchemaImports(catalog));
  console.log(`[action-catalog] wrote ${ACTION_CATALOG_PATH.pathname}`);
} else if (import.meta.main && process.argv.includes("--check")) {
  const catalog = buildActionCatalog(registeredApiRoutes());
  const rendered: Array<[URL, string]> = [
    [ACTION_CATALOG_PATH, renderActionCatalog(catalog)],
    [ACTION_SCHEMA_IMPORTS_PATH, renderActionSchemaImports(catalog)],
  ];
  const stale: string[] = [];
  for (const [path, text] of rendered) {
    const file = Bun.file(path);
    if (!(await file.exists()) || (await file.text()) !== text) stale.push(path.pathname);
  }
  if (stale.length > 0) {
    console.error(
      `[action-catalog] stale: ${stale.join(", ")}; run \`bun scripts/public-api/action-catalog.ts --write\``,
    );
    process.exit(1);
  }
  console.log("[action-catalog] current");
  process.exit(0);
}
