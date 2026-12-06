import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// M5 route-discipline guards for the enrollment device-flow routes — a docker-free
// complement to the real-DB integration test (enrollment-routes.test.ts):
//
//   (1) FLAG-GATE: every handler asserts sandboxSelfhostedEnabled
//       (assertSelfhostedEnabled) so the routes are inert (404) until the flag flips.
//   (2) AUTH SPLIT: the USER-authenticated routes (approve / list / revoke) call
//       requireAccessGrant; the AGENT routes (start / poll) DO NOT (user-
//       unauthenticated) but ARE rate-limited.
//   (3) AUTH-BEFORE-PARSE on the user routes: requireAccessGrant precedes any
//       request parse (a parse must never run for an unauthorized caller).
//   (4) EXPLICIT 400 ON PARSE FAIL: the mutating handlers use parseRequestBody
//       with an explicit 400, never a raw ZodError → 500.

const here = dirname(fileURLToPath(import.meta.url));
const routesSrc = readFileSync(resolve(here, "..", "src", "routes", "enrollments.ts"), "utf8");

function routeRegex(method: string, path: string): RegExp {
  // Wrap-tolerant: the formatter may break a long registration across lines, so
  // allow whitespace between `app.<method>(` and the "<path>" literal. The
  // trailing quote anchors the path so a prefix can't match a longer sibling.
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`app\\.${method}\\(\\s*"${escaped}"`);
}

function handlerBody(source: string, method: string, path: string): string {
  const start = source.search(routeRegex(method, path));
  expect(start, `route not found: ${method.toUpperCase()} ${path}`).toBeGreaterThanOrEqual(0);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  throw new Error(`unbalanced handler braces for ${method} ${path}`);
}

const AGENT_ROUTES = [
  { method: "post", path: "/v1/enrollments/device/start" },
  { method: "post", path: "/v1/enrollments/device/poll" },
  // The machine removing itself on `uninstall --purge` (install-key proof).
  { method: "post", path: "/v1/enrollments/remove" },
];
const USER_ROUTES = [
  { method: "post", path: "/v1/workspaces/:workspaceId/enrollments/device/approve" },
  { method: "post", path: "/v1/workspaces/:workspaceId/enrollments/device/deny" },
  { method: "post", path: "/v1/workspaces/:workspaceId/enrollments/token" },
  { method: "get", path: "/v1/workspaces/:workspaceId/enrollments" },
  { method: "post", path: "/v1/workspaces/:workspaceId/enrollments/:enrollmentId/revoke" },
];
// The enrollment-UX additions whose auth shape differs from the standard user
// routes: lookup is authenticated but has NO workspace in the path (it authorizes
// AGAINST the workspace it resolves from the code, so requireAccessGrant runs
// AFTER the parse); exchange is UNAUTHENTICATED (the `oget_` token is the auth).
const LOOKUP_ROUTE = { method: "post", path: "/v1/enrollments/device/lookup" };
const EXCHANGE_ROUTE = { method: "post", path: "/v1/enrollments/token/exchange" };

describe("M5 enrollment route discipline", () => {
  test("every handler asserts the selfhosted flag", () => {
    for (const route of [...AGENT_ROUTES, ...USER_ROUTES, LOOKUP_ROUTE, EXCHANGE_ROUTE]) {
      const body = handlerBody(routesSrc, route.method, route.path);
      expect(body, `${route.method} ${route.path} must gate on the flag`).toContain(
        "assertSelfhostedEnabled",
      );
    }
  });

  test("the flag gate is a 404 (the routes are invisible while disabled)", () => {
    const gate = routesSrc.slice(routesSrc.indexOf("function assertSelfhostedEnabled"));
    expect(gate.slice(0, 400)).toContain("HTTPException(404");
    expect(gate.slice(0, 400)).toContain("sandboxSelfhostedEnabled");
  });

  test("the AGENT routes (start/poll) are rate-limited and do NOT call requireAccessGrant", () => {
    for (const route of AGENT_ROUTES) {
      const body = handlerBody(routesSrc, route.method, route.path);
      expect(body, `${route.path} must be rate-limited`).toContain("rateLimit(");
      // The CALL form (not a comment mention) must be absent — these are agent routes.
      expect(body.includes("requireAccessGrant("), `${route.path} must NOT user-authenticate`).toBe(
        false,
      );
    }
  });

  test("the USER routes call requireAccessGrant BEFORE any parse", () => {
    for (const route of USER_ROUTES) {
      const body = handlerBody(routesSrc, route.method, route.path);
      const grantAt = body.search(/require(Machine)?AccessGrant/);
      expect(grantAt, `${route.path} must call requireAccessGrant`).toBeGreaterThanOrEqual(0);
      const parseAt = Math.min(
        ...[".parse(", ".safeParse(", "parseRequestBody(", "parseRequestJson("]
          .map((p) => body.indexOf(p))
          .filter((i) => i >= 0)
          .concat([Number.MAX_SAFE_INTEGER]),
      );
      if (parseAt !== Number.MAX_SAFE_INTEGER) {
        expect(parseAt, `${route.path} parse must follow auth`).toBeGreaterThan(grantAt);
      }
    }
  });

  test("connect and remove follow the machine scope rule; list uses enrollments:read", () => {
    // Every writer authorizes enrollments:read first, then asks the one scope
    // rule (Only me for every teammate, workspace needs enrollments:manage,
    // organization also account:admin) before it changes anything.
    const gate = /requireMachineAccessGrant\(c, deps, workspaceId, "enrollments:read"\)/;
    const approve = handlerBody(
      routesSrc,
      "post",
      "/v1/workspaces/:workspaceId/enrollments/device/approve",
    );
    expect(approve).toMatch(gate);
    expect(approve).toContain(
      'requireMachineScopeAuthority(authorization, effectiveScope ?? "workspace", "connect")',
    );
    expect(approve.indexOf("requireMachineScopeAuthority(")).toBeLessThan(
      approve.indexOf("approveDeviceEnrollment("),
    );
    const list = handlerBody(routesSrc, "get", "/v1/workspaces/:workspaceId/enrollments");
    expect(list).toContain('"enrollments:read"');
    const revoke = handlerBody(
      routesSrc,
      "post",
      "/v1/workspaces/:workspaceId/enrollments/:enrollmentId/revoke",
    );
    expect(revoke).toMatch(gate);
    expect(revoke).toContain(
      'requireMachineScopeAuthority(authorization, enrollment.scope, "change")',
    );
    expect(revoke.indexOf("requireMachineScopeAuthority(")).toBeLessThan(
      revoke.indexOf("removeEnrollment("),
    );
  });

  test("the mutating agent + approve handlers validate with parseRequestBody and an explicit 400", () => {
    for (const route of [AGENT_ROUTES[0]!, AGENT_ROUTES[1]!, USER_ROUTES[0]!]) {
      const body = handlerBody(routesSrc, route.method, route.path);
      expect(body).toContain("parseRequestBody(");
      expect(body).toContain("status: 400");
    }
  });

  test("deny + token follow the machine scope rule inside their authorization", () => {
    const deny = handlerBody(
      routesSrc,
      "post",
      "/v1/workspaces/:workspaceId/enrollments/device/deny",
    );
    expect(deny).toContain('requireMachineScopeAuthority(authorization, "user", "connect")');
    const token = handlerBody(routesSrc, "post", "/v1/workspaces/:workspaceId/enrollments/token");
    // The read permission is checked inside the authorization itself, so a
    // request that lacks it never provisions a first-use membership before its
    // 403; the scope rule then decides before anything is minted.
    expect(token).toMatch(/requireMachineAccessGrant\(c, deps, workspaceId, "enrollments:read"\)/);
    expect(token).toContain(
      'requireMachineScopeAuthority(authorization, personal ? "user" : "workspace", "connect")',
    );
    expect(token.indexOf("requireMachineScopeAuthority(")).toBeLessThan(
      token.indexOf("mintEnrollToken("),
    );
  });

  test("connecting asks the organization's own-machines switch first; declining never does", () => {
    // Off, only owners and admins connect machines of their own. The switch
    // is read before anything is approved or minted; saying no to a code is
    // always allowed.
    const approve = handlerBody(
      routesSrc,
      "post",
      "/v1/workspaces/:workspaceId/enrollments/device/approve",
    );
    expect(approve).toContain(
      'await requireOwnMachineConnectAllowed(deps, authorization, effectiveScope ?? "workspace")',
    );
    expect(approve.indexOf("requireOwnMachineConnectAllowed(")).toBeLessThan(
      approve.indexOf("approveDeviceEnrollment("),
    );
    const token = handlerBody(routesSrc, "post", "/v1/workspaces/:workspaceId/enrollments/token");
    expect(token).toContain(
      'await requireOwnMachineConnectAllowed(deps, authorization, personal ? "user" : "workspace")',
    );
    expect(token.indexOf("requireOwnMachineConnectAllowed(")).toBeLessThan(
      token.indexOf("mintEnrollToken("),
    );
    const deny = handlerBody(
      routesSrc,
      "post",
      "/v1/workspaces/:workspaceId/enrollments/device/deny",
    );
    expect(deny).not.toContain("requireOwnMachineConnectAllowed(");
  });

  test("a personal token is only for an authenticated person, who is always its owner", () => {
    const token = handlerBody(routesSrc, "post", "/v1/workspaces/:workspaceId/enrollments/token");
    const check = token.indexOf("isPersonalConnectionOwnerPrincipal(authorization)");
    const mint = token.indexOf("mintEnrollToken(");
    expect(check, "the personal scope must check the principal").toBeGreaterThanOrEqual(0);
    expect(check, "the principal check must precede minting").toBeLessThan(mint);
    // The owner is the authenticated caller, never a request field.
    expect(token).toContain("ownerSubjectId: grant.subjectId");
    expect(token).not.toMatch(/ownerSubjectId:\s*parsed/);
  });

  test("lookup is rate-limited + authorizes against the resolved workspace (enrollments:read)", () => {
    const body = handlerBody(routesSrc, LOOKUP_ROUTE.method, LOOKUP_ROUTE.path);
    expect(body).toContain("rateLimit(");
    expect(body).toContain("assertSelfhostedEnabled");
    // It DOES authorize — but against the workspace it resolves from the code, so
    // (unlike the standard user routes) the grant check follows the lookup.
    expect(body).toContain("requireAccessGrant(");
    expect(body).toContain('"enrollments:read"');
    expect(body).toContain("parseRequestBody(");
    expect(body).toContain("status: 400");
  });

  test("exchange is UNAUTHENTICATED (the token is the auth) + rate-limited", () => {
    const body = handlerBody(routesSrc, EXCHANGE_ROUTE.method, EXCHANGE_ROUTE.path);
    expect(body).toContain("rateLimit(");
    expect(body).toContain("assertSelfhostedEnabled");
    // No user authentication — the `oget_` token verification inside the service is
    // the auth. The CALL form must be absent.
    expect(body.includes("requireAccessGrant("), "exchange must NOT user-authenticate").toBe(false);
    expect(body).toContain("parseRequestBody(");
    expect(body).toContain("status: 400");
  });

  test("per-machine changes ask the scope rule before they change anything", () => {
    const machinesSrc = readFileSync(resolve(here, "..", "src", "routes", "machines.ts"), "utf8");
    for (const [method, path, change] of [
      [
        "patch",
        "/v1/workspaces/:workspaceId/machines/:enrollmentId/operation-policy",
        "updateEnrollmentOperationPolicy(",
      ],
      [
        "post",
        "/v1/workspaces/:workspaceId/machines/:enrollmentId/screen-control",
        "enableMachineScreenControl(",
      ],
      [
        "post",
        "/v1/workspaces/:workspaceId/machines/:enrollmentId/privacy-settings",
        "openMachinePrivacySettings(",
      ],
      [
        "post",
        "/v1/workspaces/:workspaceId/machines/:enrollmentId/update",
        "getLiveEnrollmentConnection(",
      ],
    ] as const) {
      const body = handlerBody(machinesSrc, method, path);
      expect(body, path).toContain(
        'requireMachineAccessGrant(c, deps, workspaceId, "enrollments:read")',
      );
      const rule = body.indexOf("requireMachineScopeAuthority(authorization,");
      expect(rule, path).toBeGreaterThan(body.indexOf("requireScopedEnrollment("));
      expect(rule, path).toBeLessThan(body.indexOf(change));
    }
    // Who can use a machine stays with machine managers.
    const audience = machinesSrc.slice(machinesSrc.indexOf("async function requireAudienceCaller"));
    expect(audience.slice(0, 800)).toContain("requireMachineAudienceAuthority(authorization)");
  });
});
