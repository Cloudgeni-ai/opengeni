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
const TARGET_SESSION_ROUTE = /^\/v1\/workspaces\/:[^/]+\/sessions\/:[^/]+(?:\/|$)/u;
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

/** Whether Hono would run a middleware registered at `pattern` for a request to `path`. */
function covers(pattern: string, path: string): boolean {
  const router = new TrieRouter<true>();
  router.add("ALL", pattern, true);
  const sample = path.replace(/:\w+(?:\{[^}]*\})?\??/gu, SAMPLE_ID).replaceAll("*", "x");
  return router.match("GET", sample)[0].length > 0;
}

function sessionAuthorization(routes: Registration[]): Registration {
  const matches = routes.filter(
    (route) =>
      route.method === "ALL" &&
      route.path === SESSION_AUTHORIZATION &&
      route.handler.name === "authorizeSessionHttp",
  );
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

/** The target-session routes that the app registers before the session middleware. */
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
  return targets.filter((route) => route.index < middleware.index);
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
    for (const route of early) {
      const marker = AUTHORIZED_BEFORE_MIDDLEWARE[label(route)]!;
      expect(route.handler.toString(), `${label(route)} must call ${marker}`).toContain(marker);
    }
  });

  test("relayed browsers' usage is stripped by middleware registered before the event and turn reads", () => {
    const routes = registrations(apiApp());
    const strips = routes.filter((route) => route.handler === stripCreditUsageForRelayedBrowsers);
    expect(strips.map(({ path }) => path.split("/:sessionId/")[1])).toEqual([
      "events",
      "events/stream",
      "turns",
    ]);
    for (const strip of strips) {
      const guarded = routes.filter(
        (route) => route.method !== "ALL" && covers(strip.path, route.path),
      );
      expect(guarded.length, `${strip.path} guards no route`).toBeGreaterThan(0);
      expect(guarded.filter((route) => route.index < strip.index).map(label)).toEqual([]);
    }
  });
});
