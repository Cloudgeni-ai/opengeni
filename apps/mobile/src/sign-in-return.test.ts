import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  REOPENED_ROUTES,
  REQUEST_WAITS_MS,
  SIGNED_IN_ROUTES,
  appPathOfLink,
  afterTapAction,
  beginTap,
  currentRequested,
  holdForSignInSheet,
  needsSignIn,
  noteRequestedLink,
  notificationAccount,
  readsLaunchTap,
  reopensAfterSignIn,
  settleNotedRequest,
  settleRequested,
  settleSwitchedTap,
  subscribeRequested,
  whileSigningIn,
} from "./sign-in-return";

const appDir = join(import.meta.dir, "..", "app");
const A = { id: "a", subjectId: "sa" };
const B = { id: "b", subjectId: "sb" };
/** The account in use, its sign-in last accepted by a check begun at `checkedAt`. */
const as = (who: { id: string; subjectId: string }, checkedAt: number | null = null) => ({
  ...who,
  checkedAt,
});

/** Routes that open signed out: Home is the sign-in, and these lead to or around it. */
const SIGNED_OUT_ROUTES = [
  "index",
  "add-account",
  "auth",
  "delete-account",
  "feedback",
  "open",
  "lab",
  "lab-call",
  "lab-cards",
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
  expect(reopensAfterSignIn("/settings")).toBe(false);
  expect(reopensAfterSignIn("/%E0%A4%A")).toBe(false);
  expect(() => noteRequestedLink("opengeni://%E0%A4%A")).not.toThrow();
});

test("a place waits while the sign-in sheet is up, since closing it closes what's above Home", () => {
  noteRequestedLink("/session/s9", { subjectId: "sa", turnedAway: true, fromTap: true });
  // Signed in from the sheet: checked, but the sheet is still up (on Android
  // the sign-in's return address leaves Home above it, so the path says "/").
  const release = holdForSignInSheet();
  const vouched = { id: "a", subjectId: "sa", checkedAt: Date.now() + 1 };
  expect(settleNotedRequest("ready", vouched)).toEqual({ open: null, recheck: null });
  expect(currentRequested()?.path).toBe("/session/s9");
  let heard = 0;
  const stop = subscribeRequested(() => (heard += 1));
  release();
  release();
  stop();
  expect(heard).toBe(1);
  expect(settleNotedRequest("ready", vouched).open).toBe("/session/s9");
  // The sheet holds for as long as it is mounted, and the return address
  // waits too.
  expect(readFileSync(join(appDir, "add-account.tsx"), "utf8")).toMatch(
    /useEffect\(\(\) => holdForSignInSheet\(\), \[\]\)/u,
  );
  expect(whileSigningIn("/auth/callback")).toBe(true);
  expect(whileSigningIn("/")).toBe(false);
  expect(whileSigningIn("/session/s1")).toBe(false);
  const layout = readFileSync(join(appDir, "_layout.tsx"), "utf8");
  const signInReturn = layout.slice(layout.indexOf("function SignInReturn"));
  expect(signInReturn).toMatch(/whileSigningIn\(usePathname\(\)\)/u);
  expect(signInReturn).toMatch(/if \(signingIn\) return;/u);
});

test("a link that arrives while the sign-in sheet is up opens after signing in, once", () => {
  const release = holdForSignInSheet();
  noteRequestedLink("opengeni://session/s10");
  // Signed out: the router turns it away, and that is recorded.
  expect(settleNotedRequest("signedOut", { id: "a", subjectId: "sa", checkedAt: null })).toEqual({
    open: null,
    recheck: null,
  });
  expect(currentRequested()).toMatchObject({ path: "/session/s10", turnedAway: true });
  const vouched = { id: "a", subjectId: "sa", checkedAt: Date.now() + 1 };
  expect(settleNotedRequest("ready", vouched).open).toBeNull();
  release();
  expect(settleNotedRequest("ready", vouched).open).toBe("/session/s10");
  expect(settleNotedRequest("ready", vouched).open).toBeNull();
});

test("a chat link opened signed out opens after signing in, once", () => {
  const requested = { path: "/session/s1?workspace=w1&at=5", turnedAway: false, at: 0 };
  let step = settleRequested(requested, "loading", null, 1);
  expect(step.open).toBeNull();
  step = settleRequested(step.requested, "signedOut", as(A), 2);
  expect(step).toEqual({
    requested: { ...requested, turnedAway: true, accountId: "a" },
    open: null,
    recheck: false,
  });
  step = settleRequested(step.requested, "loading", as(A), 3);
  expect(step.open).toBeNull();
  // Signed in, but the server hasn't accepted the sign-in yet.
  step = settleRequested(step.requested, "ready", as(A), 4);
  expect(step.open).toBeNull();
  step = settleRequested(step.requested, "ready", as(A, 4), 5);
  expect(step).toEqual({ requested: null, open: "/session/s1?workspace=w1&at=5", recheck: false });
  expect(settleRequested(step.requested, "ready", as(A, 4), 6).open).toBeNull();
});

test("a link opened signed in is done once a check begun after it passes", () => {
  const link = { path: "/inbox", turnedAway: false, at: 10 };
  // The router showed it, and the sign-in was accepted since: nothing more.
  expect(settleRequested(link, "ready", as(A, 10), 11)).toEqual({
    requested: null,
    open: null,
    recheck: false,
  });
  // Cold start: the account's first check is running; it waits for that one.
  expect(settleRequested(link, "ready", as(A), 11)).toEqual({
    requested: { ...link, accountId: "a" },
    open: null,
    recheck: false,
  });
});

test("a link under a sign-in that expired since its last check opens after signing back in", () => {
  const link = { path: "/session/s1", turnedAway: false, at: 10 };
  // A was last checked before the link: the link stays with A, and A is checked again.
  let step = settleRequested(link, "ready", as(A, 5), 11);
  expect(step).toEqual({ requested: { ...link, accountId: "a" }, open: null, recheck: true });
  // That check answers 401: A is signed out, and the link waits for A.
  step = settleRequested(step.requested, "signedOut", as(A, 5), 12);
  expect(step.requested).toMatchObject({ turnedAway: true, accountId: "a" });
  // Signing back into A opens it once the new sign-in is accepted.
  expect(settleRequested(step.requested, "ready", as(A), 13).open).toBeNull();
  expect(settleRequested(step.requested, "ready", as(A, 13), 14).open).toBe("/session/s1");
});

test("a saved sign-in that has expired keeps a cold-start link for the account's next sign-in", () => {
  // Cold start from a link with a saved token: ready before the server answers.
  let step = settleRequested({ path: "/session/s1", turnedAway: false, at: 0 }, "ready", as(A), 1);
  expect(step.requested?.path).toBe("/session/s1");
  // The server refuses it: signed out, so the link waits for that account.
  step = settleRequested(step.requested, "signedOut", as(A), 2);
  expect(step.requested).toMatchObject({ turnedAway: true, accountId: "a" });
  // Signing back in: opens once the new sign-in is accepted.
  expect(settleRequested(step.requested, "ready", as(A), 3).open).toBeNull();
  expect(settleRequested(step.requested, "ready", as(A, 3), 4).open).toBe("/session/s1");
});

test("a link turned away in one account opens only when that account signs in", () => {
  const requested = { path: "/session/s1", turnedAway: false, at: 0 };
  const away = settleRequested(requested, "signedOut", as(A), 1).requested;
  // Another signed-in account never opens it; it keeps waiting for the first.
  expect(settleRequested(away, "ready", as(B, 1), 2)).toEqual({
    requested: away,
    open: null,
    recheck: false,
  });
  // Signing in the same account opens it.
  expect(settleRequested(away, "ready", as(A, 1), 2).open).toBe("/session/s1");
  // Picking another signed-out account keeps it for the first one.
  expect(settleRequested(away, "signedOut", as(B), 2).requested?.accountId).toBe("a");
  // With no account at all, the first account to sign in opens it.
  const none = settleRequested(requested, "signedOut", null, 1).requested;
  expect(settleRequested(none, "ready", { id: "new", subjectId: "sn", checkedAt: 1 }, 2).open).toBe(
    "/session/s1",
  );
});

test("a tapped notification opens only in the account of the person it names", () => {
  // A tap that launched the app is read once accounts load, signed out too.
  expect(readsLaunchTap("loading")).toBe(false);
  expect(readsLaunchTap("signedOut")).toBe(true);
  expect(readsLaunchTap("ready")).toBe(true);
  // A and B both signed out, B selected: a tap for A shows A's sign-in.
  const accounts = [
    { ...A, signedOut: true },
    { ...B, signedOut: true },
  ];
  expect(notificationAccount("sa", accounts, "b")).toEqual({ kind: "signIn", id: "a" });
  expect(notificationAccount("sa", [A, B], "b")).toEqual({ kind: "switch", id: "a" });
  expect(notificationAccount("sa", accounts, "a")).toEqual({ kind: "here" });
  expect(notificationAccount(null, accounts, "b")).toEqual({ kind: "here" });
  expect(notificationAccount("unknown", accounts, "b")).toEqual({ kind: "here" });

  const forA = { path: "/session/s1", turnedAway: true, subjectId: "sa", at: 0 };
  // B signing in (or staying signed in) never opens it.
  expect(settleRequested(forA, "ready", as(B, 1), 1)).toEqual({
    requested: forA,
    open: null,
    recheck: false,
  });
  expect(settleRequested(forA, "signedOut", as(B), 1).requested).toBe(forA);
  // A signing in opens it.
  expect(settleRequested(forA, "ready", as(A, 1), 2).open).toBe("/session/s1");
  // Noted signed out in B for A: B's turn-away doesn't make it B's.
  const noted = settleRequested(
    { path: "/session/s1", turnedAway: false, subjectId: "sa", at: 0 },
    "signedOut",
    as(B),
    1,
  ).requested;
  expect(settleRequested(noted, "ready", as(B, 1), 2).open).toBeNull();
  expect(settleRequested(noted, "ready", as(A, 1), 2).open).toBe("/session/s1");
});

test("a link that waited too long for a sign-in is dropped", () => {
  const requested = { path: "/session/s1", turnedAway: true, accountId: null, at: 0 };
  expect(settleRequested(requested, "ready", as(A, 0), REQUEST_WAITS_MS).open).toBe("/session/s1");
  expect(settleRequested(requested, "ready", as(A, 0), REQUEST_WAITS_MS + 1)).toEqual({
    requested: null,
    open: null,
    recheck: false,
  });
});

test("a tap that switches to an account whose saved sign-in expired opens after signing back in", () => {
  const latest = () => true;
  // B in use; the tap for A switches to it.
  expect(settleSwitchedTap("a", "b", "ready", 0, 1, latest)).toBe("wait");
  expect(settleSwitchedTap("a", "a", "loading", 0, 1, latest)).toBe("wait");
  // A is in: the chat opens at once (even offline), noted for A.
  expect(settleSwitchedTap("a", "a", "ready", 0, 1, latest)).toBe("open");
  const noted = { path: "/session/s1", turnedAway: false, subjectId: "sa", at: 1 };
  // A's saved sign-in turns out expired: its check answers 401, A is signed out.
  let step = settleRequested(noted, "ready", as(A), 2);
  expect(step.requested).toMatchObject({ path: "/session/s1", accountId: "a" });
  step = settleRequested(step.requested, "signedOut", as(A), 3);
  expect(step.requested?.turnedAway).toBe(true);
  // Signing back into A opens the chat; nothing opens before that check passes.
  expect(settleRequested(step.requested, "ready", as(A), 4).open).toBeNull();
  expect(settleRequested(step.requested, "ready", as(A, 4), 5).open).toBe("/session/s1");
  // A switch that lands signed out waits for A's sign-in.
  expect(settleSwitchedTap("a", "a", "signedOut", 0, 1, latest)).toBe("signIn");
  // A tap whose switch never landed is dropped once it is stale.
  expect(settleSwitchedTap("a", "c", "ready", 0, REQUEST_WAITS_MS + 1, latest)).toBe("drop");
  expect(settleSwitchedTap("a", "a", "ready", 0, REQUEST_WAITS_MS + 1, latest)).toBe("drop");
});

test("a newer tap, even an action that opens nothing, supersedes a tap waiting for its account", () => {
  // A tap for A waits for the switch to A.
  const forA = beginTap();
  expect(settleSwitchedTap("a", "b", "ready", 0, 1, forA)).toBe("wait");
  // A newer approve settles quietly, never opening a chat.
  void afterTapAction(Promise.resolve(true), beginTap(), () => {});
  // A lands: the superseded tap opens nothing and leaves nothing to replay.
  expect(settleSwitchedTap("a", "a", "ready", 0, 1, forA)).toBe("drop");
  expect(settleSwitchedTap("a", "a", "signedOut", 0, 1, forA)).toBe("drop");
});

test("a newer tap drops a place still waiting for a sign-in", () => {
  noteRequestedLink("/session/s1", { subjectId: "sa", turnedAway: true, fromTap: true });
  expect(currentRequested()?.path).toBe("/session/s1");
  beginTap();
  expect(currentRequested()).toBeNull();
});

test("a notification action that settles quietly keeps a system link waiting for its sign-in", async () => {
  noteRequestedLink("opengeni://session/s2");
  expect(settleNotedRequest("signedOut", { id: "a", subjectId: "sa", checkedAt: null })).toEqual({
    open: null,
    recheck: null,
  });
  const opened: string[] = [];
  expect(await afterTapAction(Promise.resolve(true), beginTap(), () => opened.push("b"))).toBe(
    true,
  );
  expect(opened).toEqual([]);
  expect(currentRequested()).toMatchObject({
    path: "/session/s2",
    turnedAway: true,
    accountId: "a",
  });
  expect(
    settleNotedRequest("ready", { id: "a", subjectId: "sa", checkedAt: Date.now() + 1 }).open,
  ).toBe("/session/s2");
});

test("a notification action that falls back to its chat after a newer tap opens nothing", async () => {
  const opened: string[] = [];
  let answerA: (settled: boolean) => void = () => {};
  let failB: (error: Error) => void = () => {};
  const doneA = afterTapAction(
    new Promise<boolean>((resolve) => (answerA = resolve)),
    beginTap(),
    () => opened.push("a"),
  );
  const doneB = afterTapAction(
    new Promise<boolean>((_, reject) => (failB = reject)),
    beginTap(),
    () => opened.push("b"),
  );
  // A newer tap comes before either action answers.
  beginTap();
  answerA(false);
  failB(new Error("offline"));
  expect(await doneA).toBe(false);
  expect(await doneB).toBe(false);
  expect(opened).toEqual([]);
  // Still the latest tap: a false answer or a failure opens the chat; a settled one doesn't.
  await afterTapAction(Promise.resolve(false), beginTap(), () => opened.push("c"));
  await afterTapAction(Promise.reject(new Error("offline")), beginTap(), () => opened.push("d"));
  expect(await afterTapAction(Promise.resolve(true), beginTap(), () => opened.push("e"))).toBe(
    true,
  );
  expect(opened).toEqual(["c", "d"]);
});

test("two taps for signed-out accounts: only the newer one shows its sign-in", async () => {
  // Each tap reads its account's saved sign-in; B's read finishes before A's.
  const reads = new Map<string, () => void>();
  const shown: string[] = [];
  const tap = (id: string) => {
    const isLatest = beginTap();
    return new Promise<void>((resolve) => reads.set(id, resolve)).then(() => {
      if (isLatest()) shown.push(id);
    });
  };
  const a = tap("a");
  const b = tap("b");
  reads.get("b")?.();
  await b;
  reads.get("a")?.();
  await a;
  expect(shown).toEqual(["b"]);
});

test("the newest noted link is the one opened; links that need no account are not noted", () => {
  noteRequestedLink("opengeni://session/old?workspace=w1");
  noteRequestedLink("opengeni://session/new?workspace=w1");
  noteRequestedLink("opengeni://open?url=https%3A%2F%2Fapp.opengeni.ai");
  noteRequestedLink("opengeni://call");
  expect(currentRequested()?.path).toBe("/session/new?workspace=w1");
  expect(settleNotedRequest("signedOut", null)).toEqual({ open: null, recheck: null });
  expect(settleNotedRequest("ready", as(A, Date.now()))).toEqual({
    open: "/session/new?workspace=w1",
    recheck: null,
  });
  expect(currentRequested()).toBeNull();
});
