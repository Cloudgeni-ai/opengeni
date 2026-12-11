import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  REOPENED_ROUTES,
  REQUEST_WAITS_MS,
  SIGNED_IN_ROUTES,
  appPathOfLink,
  currentRequested,
  needsSignIn,
  noteRequestedLink,
  reopensAfterSignIn,
  settleNotedRequest,
  settleRequested,
} from "./sign-in-return";

const appDir = join(import.meta.dir, "..", "app");

/** Routes that open signed out: Home is the sign-in, and these lead to or around it. */
const SIGNED_OUT_ROUTES = [
  "index",
  "add-account",
  "auth",
  "feedback",
  "open",
  "lab",
  "lab-call",
  "lab-meeting",
  "lab-app-review",
];

function routeSegments(): string[] {
  return readdirSync(appDir, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith("_") && !entry.name.startsWith("+"))
    .map((entry) => entry.name.replace(/\.tsx$/u, ""));
}

test("every screen is either open signed out or listed as needing an account", () => {
  for (const segment of routeSegments()) {
    const listed = SIGNED_IN_ROUTES.includes(segment) || SIGNED_OUT_ROUTES.includes(segment);
    expect({ segment, listed }).toEqual({ segment, listed: true });
  }
});

test("the navigator keeps every screen that needs an account behind the sign-in guard", () => {
  const layout = readFileSync(join(appDir, "_layout.tsx"), "utf8");
  const guard = layout.indexOf('<Stack.Protected guard={status !== "signedOut"}>');
  expect(guard).toBeGreaterThan(-1);
  const end = layout.indexOf("</Stack.Protected>", guard);
  const inside = layout.slice(guard, end);
  const outside = layout.slice(0, guard) + layout.slice(end);
  const screens = (text: string) =>
    [...text.matchAll(/<Stack\.Screen\s+name="([^"]+)"/gu)].map((match) => match[1]!.split("/")[0]);
  for (const route of SIGNED_IN_ROUTES) {
    expect({ route, guarded: screens(inside).includes(route) }).toEqual({ route, guarded: true });
    expect({ route, unguarded: screens(outside).includes(route) }).toEqual({
      route,
      unguarded: false,
    });
  }
});

test("a link's app path, from the app's scheme or a path", () => {
  expect(appPathOfLink("opengeni://session/s1?workspace=w1&at=5")).toBe(
    "/session/s1?workspace=w1&at=5",
  );
  expect(appPathOfLink("opengeni:///session/s1")).toBe("/session/s1");
  expect(appPathOfLink("exp+opengeni://inbox")).toBe("/inbox");
  expect(appPathOfLink("/meetings")).toBe("/meetings");
  expect(appPathOfLink("https://app.opengeni.ai/workspaces/w1")).toBeNull();
});

test("only screens that need an account wait for a sign-in", () => {
  expect(needsSignIn("/session/s1?workspace=w1")).toBe(true);
  expect(needsSignIn("/inbox")).toBe(true);
  expect(needsSignIn("/artifact/a1")).toBe(true);
  expect(needsSignIn("/")).toBe(false);
  expect(needsSignIn("/open?url=x")).toBe(false);
  expect(needsSignIn("/auth/callback?code=c")).toBe(false);
  expect(needsSignIn("/sessionsx")).toBe(false);
  expect(needsSignIn("/%E0%A4%A")).toBe(false);
});

test("only screens that just show something open again after signing in", () => {
  for (const route of REOPENED_ROUTES) expect(SIGNED_IN_ROUTES).toContain(route);
  expect(reopensAfterSignIn("/session/s1?workspace=w1")).toBe(true);
  expect(reopensAfterSignIn("/call")).toBe(false);
  expect(reopensAfterSignIn("/voice-command")).toBe(false);
  expect(reopensAfterSignIn("/delete-account")).toBe(false);
  expect(reopensAfterSignIn("/%E0%A4%A")).toBe(false);
  expect(() => noteRequestedLink("opengeni://%E0%A4%A")).not.toThrow();
});

test("a chat link opened signed out opens after signing in, once", () => {
  let requested = { path: "/session/s1?workspace=w1&at=5", turnedAway: false, at: 0 };
  let step = settleRequested(requested, "loading", 1);
  expect(step.open).toBeNull();
  step = settleRequested(step.requested, "signedOut", 2);
  expect(step).toEqual({ requested: { ...requested, turnedAway: true }, open: null });
  step = settleRequested(step.requested, "loading", 3);
  expect(step.open).toBeNull();
  step = settleRequested(step.requested, "ready", 4);
  expect(step).toEqual({ requested: null, open: "/session/s1?workspace=w1&at=5" });
  expect(settleRequested(step.requested, "ready", 5).open).toBeNull();
  requested = { path: "/inbox", turnedAway: false, at: 0 };
  // Signed in already: the router showed it, so nothing opens again.
  expect(settleRequested(requested, "ready", 1)).toEqual({ requested: null, open: null });
});

test("a link that waited too long for a sign-in is dropped", () => {
  const requested = { path: "/session/s1", turnedAway: true, at: 0 };
  expect(settleRequested(requested, "ready", REQUEST_WAITS_MS).open).toBe("/session/s1");
  expect(settleRequested(requested, "ready", REQUEST_WAITS_MS + 1)).toEqual({
    requested: null,
    open: null,
  });
});

test("the newest noted link is the one opened; links that need no account are not noted", () => {
  noteRequestedLink("opengeni://session/old?workspace=w1");
  noteRequestedLink("opengeni://session/new?workspace=w1");
  noteRequestedLink("opengeni://open?url=https%3A%2F%2Fapp.opengeni.ai");
  noteRequestedLink("opengeni://call");
  expect(currentRequested()?.path).toBe("/session/new?workspace=w1");
  expect(settleNotedRequest("signedOut")).toBeNull();
  expect(settleNotedRequest("ready")).toBe("/session/new?workspace=w1");
  expect(currentRequested()).toBeNull();
});
