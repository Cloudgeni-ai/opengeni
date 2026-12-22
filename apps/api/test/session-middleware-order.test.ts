import { describe, expect, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import { TrieRouter } from "hono/router/trie-router";
import { createApp } from "../src/app";
import { stripCreditUsageForRelayedBrowsers } from "../src/http/credit-usage-audience";

// Hono runs the handlers matching a request in registration order, so a
// middleware guards only the routes registered after it: a route registered
// first answers before the middleware runs. These tests read that order from
// the app the server builds, not from source text.

const SESSION_AUTHORIZATION = "/v1/workspaces/:workspaceId/sessions/:sessionId/*";
// A parameter or wildcard in the workspace and session positions.
const TARGET_SESSION_ROUTE = /^\/v1\/workspaces\/(?::[^/]+|\*)\/sessions\/(?::[^/]+|\*)(?:\/|$)/u;
const SAMPLE_ID = "11111111-1111-4111-8111-111111111111";

/**
 * Target-session routes other modules register before the session middleware.
 * Each authorizes the session in its own handler, through the named call.
 */
const AUTHORIZED_BEFORE_MIDDLEWARE: Record<string, string> = {
  // files.ts: the file-access guard; the two artifact routes after it check the session.
  "ALL /v1/workspaces/:workspaceId/sessions/:sessionId/artifacts/*":
    "withSessionRlsActorContext(actor, next)",
  "GET /v1/workspaces/:workspaceId/sessions/:sessionId/artifacts/:artifactId": "sessionReadDenied(",
  "GET /v1/workspaces/:workspaceId/sessions/:sessionId/artifacts/:artifactId/content":
    "sessionReadDenied(",
  "GET /v1/workspaces/:workspaceId/sessions/:sessionId/artifact-associations/:artifactId":
    "requireSessionAuthorization(",
  "POST /v1/workspaces/:workspaceId/sessions/:sessionId/active-sandbox":
    "requireSessionAuthorization(",
  "POST /v1/workspaces/:workspaceId/sessions/:sessionId/waiting-work/continue":
    "requireSessionAuthorization(",
  "PUT /v1/workspaces/:workspaceId/sessions/:sessionId/vault-policy": "authorizeSession(",
  "GET /v1/workspaces/:workspaceId/sessions/:sessionId/secrets": "authorizeSession(",
  "GET /v1/workspaces/:workspaceId/sessions/:sessionId/credential-profile": "authorizeSession(",
  "PUT /v1/workspaces/:workspaceId/sessions/:sessionId/credential-profile": "authorizeSession(",
  "GET /v1/workspaces/:workspaceId/sessions/:sessionId/inbox-mute": "requireSessionAuthorization(",
  "PUT /v1/workspaces/:workspaceId/sessions/:sessionId/inbox-mute": "requireSessionAuthorization(",
};

type Registration = Hono["routes"][number] & { index: number };

function registrations(app: Hono): Registration[] {
  return app.routes.map((route, index) => ({ ...route, index }));
}

function label({ method, path }: Registration): string {
  return `${method} ${path}`;
}

function samplePath(path: string): string {
  return path.replace(/:\w+(?:\{[^}]*\})?\??/gu, SAMPLE_ID).replaceAll("*", "x");
}

const isParam = (segment: string | undefined) => segment?.startsWith(":") === true;

/**
 * A target-session request path for the route at `path` when its pattern has
 * parameters where the workspace, `sessions` and the session go, such as
 * `/v1/workspaces/:workspaceId/:collection/:id`; otherwise none.
 */
function sessionSamplePath(path: string): string[] {
  const pattern = path.split("/");
  if (
    pattern[1] !== "v1" ||
    pattern[2] !== "workspaces" ||
    !isParam(pattern[3]) ||
    !isParam(pattern[4]) ||
    !(isParam(pattern[5]) || pattern[5] === "*")
  ) {
    return [];
  }
  const sample = samplePath(path).split("/");
  sample[4] = "sessions";
  return [sample.join("/")];
}

/** Whether Hono would run a handler registered at `pattern` for a request to `pathname`. */
function matches(pattern: string, pathname: string): boolean {
  const router = new TrieRouter<true>();
  router.add("ALL", pattern, true);
  return router.match("GET", pathname)[0].length > 0;
}

/** Whether a middleware registered at `pattern` runs for requests to the route at `path`. */
function covers(pattern: string, path: string): boolean {
  return matches(pattern, samplePath(path));
}

function sessionAuthorization(routes: Registration[]): Registration {
  const found = routes.filter(
    (route) =>
      route.method === "ALL" &&
      route.path === SESSION_AUTHORIZATION &&
      route.handler.name === "authorizeSessionHttp",
  );
  expect(found).toHaveLength(1);
  return found[0]!;
}

/**
 * The routes registered before the session middleware that can answer a
 * target-session request: those naming a target session (a parameter or
 * wildcard in its position), and any other route whose pattern matches a
 * target-session path, such as a broad wildcard or a parameter where
 * `sessions` goes. An earlier broad ALL registration counts only when its
 * handler takes no `next` and so always answers: middleware (two parameters,
 * such as the `/v1/` plus wildcard guards) passes on to the routes and is not
 * counted.
 */
function routesBeforeSessionAuthorization(app: Hono): Registration[] {
  const routes = registrations(app);
  const middleware = sessionAuthorization(routes);
  const targets = routes.filter(
    (route) => route !== middleware && TARGET_SESSION_ROUTE.test(route.path),
  );
  for (const route of targets) {
    expect(covers(middleware.path, route.path), `${label(route)} is outside the middleware`).toBe(
      true,
    );
  }
  const samples = targets.map((route) => samplePath(route.path));
  const answersSessionRequests = (route: Registration) =>
    [...samples, ...sessionSamplePath(route.path)].some(
      (sample) => matches(route.path, sample) && matches(middleware.path, sample),
    );
  return routes.filter(
    (route) =>
      route.index < middleware.index &&
      (TARGET_SESSION_ROUTE.test(route.path) ||
        ((route.method !== "ALL" || route.handler.length < 2) && answersSessionRequests(route))),
  );
}

function apiApp(): Hono {
  return createApp({
    settings: testSettings({ productAccessMode: "managed" }),
    db: {} as never,
    bus: {} as never,
    workflowClient: {} as never,
    managedAuth: null,
    transcription: null,
  });
}

describe("session middleware registration order", () => {
  test("a route registered before a middleware answers without it", async () => {
    const probe = new Hono();
    const ran: string[] = [];
    probe.get("/v1/workspaces/:workspaceId/sessions/:sessionId/early", (c) => c.text("early"));
    probe.use(SESSION_AUTHORIZATION, async function authorizeSessionHttp(c, next) {
      ran.push(c.req.path);
      await next();
    });
    probe.get("/v1/workspaces/:workspaceId/sessions/:sessionId/late", (c) => c.text("late"));
    probe.get("/v1/workspaces/:workspaceId/sessions/:sessionId", (c) => c.text("bare"));

    for (const path of ["early", "late", ""]) {
      await probe.request(`/v1/workspaces/w/sessions/${SAMPLE_ID}${path ? `/${path}` : ""}`);
    }
    expect(ran).toEqual([
      `/v1/workspaces/w/sessions/${SAMPLE_ID}/late`,
      `/v1/workspaces/w/sessions/${SAMPLE_ID}`,
    ]);
    expect(routesBeforeSessionAuthorization(probe).map(label)).toEqual([
      "GET /v1/workspaces/:workspaceId/sessions/:sessionId/early",
    ]);
  });

  test("wildcard and broad routes that can answer a session request count as registered before it", () => {
    const probe = new Hono();
    const pass = async (_c: unknown, next: () => Promise<void>) => await next();
    probe.use("/v1/*", pass);
    probe.get("/v1/workspaces/:workspaceId/sessions/search", (c) => c.text("search"));
    probe.get("/v1/workspaces/:workspaceId/sessions/*", (c) => c.text("wildcard"));
    probe.get("/v1/*", (c) => c.text("broad"));
    probe.use("/v1/workspaces/:workspaceId/*", pass);
    probe.all("/v1/workspaces/:workspaceId/*", (c) => c.text("catch-all"));
    probe.get("/v1/workspaces/:workspaceId/:collection/:id/transcript", (c) => c.text("any"));
    probe.all("/v1/workspaces/*/sessions/:sessionId/export", (c) => c.text("export"));
    probe.use(SESSION_AUTHORIZATION, async function authorizeSessionHttp(_c, next) {
      await next();
    });
    probe.get("/v1/workspaces/:workspaceId/sessions/:sessionId/events", (c) => c.text("events"));
    expect(routesBeforeSessionAuthorization(probe).map(label)).toEqual([
      "GET /v1/workspaces/:workspaceId/sessions/*",
      "GET /v1/*",
      "ALL /v1/workspaces/:workspaceId/*",
      "GET /v1/workspaces/:workspaceId/:collection/:id/transcript",
      "ALL /v1/workspaces/*/sessions/:sessionId/export",
    ]);
  });

  test("the API registers session authorization before every target-session route except those that authorize the session themselves", () => {
    const api = apiApp();
    const routes = registrations(api);
    const middleware = sessionAuthorization(routes);
    expect(
      routes.filter(
        (route) => route.index > middleware.index && TARGET_SESSION_ROUTE.test(route.path),
      ).length,
    ).toBeGreaterThan(100);

    const early = routesBeforeSessionAuthorization(api);
    // A new target-session route belongs in the session module, after the
    // middleware. A route another module must register earlier authorizes the
    // session itself and is listed in AUTHORIZED_BEFORE_MIDDLEWARE.
    expect(early.map(label).sort()).toEqual(Object.keys(AUTHORIZED_BEFORE_MIDDLEWARE).sort());
    // The marker shows the registered handler makes the call; each route's own
    // tests cover that every caller passes through it.
    for (const route of early) {
      const marker = AUTHORIZED_BEFORE_MIDDLEWARE[label(route)]!;
      expect(route.handler.toString(), `${label(route)} must call ${marker}`).toContain(marker);
    }
  });

  test("relayed browsers' usage is stripped by middleware registered before every route that reports it", () => {
    const routes = registrations(apiApp());
    const strips = routes.filter((route) => route.handler === stripCreditUsageForRelayedBrowsers);
    // A route that marks its answer for stripping relies on the middleware.
    const reporting = routes.filter((route) =>
      route.handler.toString().includes("noteCreditUsageAudience("),
    );
    expect(reporting.map(label).sort()).toEqual([
      "GET /v1/workspaces/:workspaceId/sessions/:sessionId/events",
      "GET /v1/workspaces/:workspaceId/sessions/:sessionId/events/stream",
      "GET /v1/workspaces/:workspaceId/sessions/:sessionId/turns",
    ]);
    for (const route of reporting) {
      expect(
        strips.some((strip) => strip.index < route.index && covers(strip.path, route.path)),
        `${label(route)} reports usage without the stripping middleware before it`,
      ).toBe(true);
    }
  });
});
