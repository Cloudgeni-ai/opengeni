import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ThisComputerStatus } from "@opengeni/sdk/this-computer";
import { ComputerUseNotice, ComputerUseRow } from "../src/app/components/desktop/computer-use";
import type { DesktopThisComputer } from "../src/app/components/desktop/this-computer";
import { defaultThisComputerLabels } from "../src/this-computer";

function desktop(
  patch: Partial<ThisComputerStatus> | null,
  extra: Partial<DesktopThisComputer["computer"]> = {},
  signIn: (() => void) | null = null,
): DesktopThisComputer {
  const nothing = async () => undefined;
  const status: ThisComputerStatus | null = patch && {
    state: "not_connected",
    busy: false,
    error: null,
    machineName: "Kari's Mac",
    ...patch,
  };
  return {
    workspaceId: "workspace",
    platform: "macos",
    productName: "Opengeni",
    labels: defaultThisComputerLabels(),
    allowPermissions: () => undefined,
    signIn,
    computer: {
      status,
      acting: false,
      actionError: null,
      canDisconnect: true,
      pending: null,
      asking: null,
      allowPermissions: () => undefined,
      refresh: () => undefined,
      connect: async () => status,
      turnOn: async () => status,
      turnOff: nothing,
      pause: nothing,
      resume: nothing,
      disconnect: nothing,
      requestPermission: nothing,
      ...extra,
    } as DesktopThisComputer["computer"],
  };
}

const row = (value: DesktopThisComputer) =>
  renderToStaticMarkup(<ComputerUseRow desktop={value} />).replaceAll("&#x27;", "'");
const notice = (value: DesktopThisComputer) =>
  renderToStaticMarkup(<ComputerUseNotice desktop={value} />).replaceAll("&#x27;", "'");
const checked = (html: string) => /role="switch"[^>]*aria-checked="true"/u.test(html);

test("off looks the same however it got there, with the switch off and nothing else", () => {
  const never = row(desktop({}));
  expect(never).toContain("Computer use");
  expect(never).toContain("Let agents use Kari's Mac.");
  expect(checked(never)).toBe(false);
  for (const off of [
    { state: "paused" as const },
    { state: "not_installed" as const },
    { errorCode: "removed" as const, error: "This computer is no longer in this workspace." },
  ]) {
    expect(row(desktop(off))).toBe(never);
  }
  for (const word of ["onnect", "Pause", "Turn off", "Resume", "removed"]) {
    expect(never).not.toContain(word);
  }
});

test("turning on, on, and each problem with its one fix", () => {
  const turning = row(desktop({}, { pending: "on" }));
  expect(turning).toContain("Turning on…");
  expect(checked(turning)).toBe(true);
  expect(turning).not.toContain("<a");

  const on = row(desktop({ state: "connected" }));
  expect(on).toContain("Agents can use Kari's Mac");
  expect(checked(on)).toBe(true);
  expect(on.match(/<button/gu)).toHaveLength(1);

  // Asking macOS for a permission is part of turning on: no other state shows.
  const asking = row(
    desktop(
      { state: "connected", permissions: [{ id: "accessibility", granted: false }] },
      { asking: "accessibility" },
    ),
  );
  expect(asking).toContain("Turning on…");
  expect(asking).not.toContain("System Settings");
  expect(asking.match(/<button/gu)).toHaveLength(1);

  // Came back without allowing it: calm, never red, one "Open System Settings".
  const permission = row(
    desktop({ state: "connected", permissions: [{ id: "accessibility", granted: false }] }),
  );
  expect(checked(permission)).toBe(true);
  expect(permission).toContain(
    "To let agents see and control the screen, allow Opengeni in System Settings.",
  );
  expect(permission).toContain("Open System Settings<svg");
  expect(permission).not.toContain("text-og-danger");
  expect(permission.match(/<button/gu)).toHaveLength(2);
  // A browser-set-up agent that stays a service: the grant goes to it, by name.
  expect(
    row(
      desktop({
        state: "connected",
        management: "service",
        permissionAppName: "Opengeni Agent",
        permissions: [{ id: "accessibility", granted: false }],
      }),
    ),
  ).toContain("allow Opengeni Agent in System Settings");

  const fixes: [Partial<ThisComputerStatus>, string, string][] = [
    [
      { state: "connected", reconnecting: true, errorCode: "offline", error: "fetch failed" },
      "Couldn't reach the server",
      "Try again",
    ],
    [
      { state: "connected", reconnecting: true, errorCode: "unknown", error: "API 503: down" },
      "API 503: down",
      "Try again",
    ],
  ];
  for (const [patch, line, fix] of fixes) {
    const html = row(desktop(patch));
    expect(checked(html)).toBe(true);
    expect(html).toContain(line);
    expect(html).toContain(`${fix}<svg`);
    expect(html).toContain("text-og-danger");
    // The switch and one fix: no other buttons.
    expect(html.match(/<button/gu)).toHaveLength(2);
  }
  const signedOut = { state: "connected" as const, errorCode: "signed_out" as const, error: "x" };
  expect(row(desktop(signedOut, {}, () => undefined))).toContain("Sign in<svg");
  // Where the app can't sign in, trying again is the one way on.
  expect(row(desktop(signedOut))).toContain("Try again<svg");
});

test("the sidebar shows only while turning on, waiting on a permission or with a problem", () => {
  expect(notice(desktop({}))).toBe("");
  expect(notice(desktop({ state: "paused" }))).toBe("");
  expect(notice(desktop({ state: "connected" }))).toBe("");
  expect(notice(desktop(null))).toBe("");
  expect(notice(desktop({}, { pending: "on" }))).toContain("Turning on computer use…");
  const problem = notice(
    desktop({ state: "connected", reconnecting: true, errorCode: "offline", error: "x" }),
  );
  expect(problem).toContain("Computer use can't reach the server");
  expect(problem).toContain("Try again<svg");
  const permissions = notice(
    desktop({ state: "connected", permissions: [{ id: "screenRecording", granted: false }] }),
  );
  expect(permissions).toContain("Allow screen access for computer use");
  expect(permissions).toContain("Open System Settings<svg");
  // The same calm tone as the switch: only real failures are red.
  expect(permissions).not.toContain("text-og-danger");
  expect(problem).toContain("text-og-danger");
});

test("turning on that has waited too long says why, with the agent's words and one fix", () => {
  const waiting = {
    state: "connected" as const,
    management: "service" as const,
    reconnecting: true,
    waitingOn: "sign_in" as const,
    waitingDetail:
      "Authentication rejected; transport retries paused while credentials are renewed.",
  };
  // Within the limit it is still turning on.
  expect(row(desktop(waiting))).toContain("Turning on…");

  const stalled = row(desktop(waiting, { stalled: true }));
  expect(stalled).not.toContain("Turning on…");
  expect(stalled).not.toContain("animate-og-tw-spin");
  expect(stalled).toContain(
    "The server isn't accepting Kari's Mac's sign-in, so it can't connect.",
  );
  expect(stalled).toContain(waiting.waitingDetail);
  expect(stalled).toContain("Try again<svg");
  expect(stalled).toContain("text-og-danger");
  expect(checked(stalled)).toBe(true);
  // The switch and one fix: no other buttons.
  expect(stalled.match(/<button/gu)).toHaveLength(2);

  const reasons: [Partial<ThisComputerStatus>, string][] = [
    [{ waitingOn: "server" }, "The agent is running, but the server can't see Kari's Mac yet."],
    [{ waitingOn: "agent" }, "The agent on this computer isn't starting."],
    [{ waitingOn: "another_agent" }, "Another copy of the agent on this computer is in the way."],
    [{ waitingOn: "handover" }, "Moving the agent into the app is taking too long."],
    // An older app that doesn't say what it waits for.
    [{}, "Kari's Mac is taking too long to connect."],
  ];
  for (const [patch, line] of reasons) {
    const html = row(
      desktop({ state: "connected", reconnecting: true, ...patch }, { stalled: true }),
    );
    expect(html).toContain(line);
    expect(html).toContain("Try again<svg");
  }

  const sidebar = notice(desktop(waiting, { stalled: true }));
  expect(sidebar).toContain("Computer use can't connect");
  expect(sidebar).toContain("Try again<svg");
  expect(sidebar).not.toContain("animate-og-tw-spin");
});

test("a sign-in the server stopped accepting is a problem at once, fixed by turning on again", () => {
  const html = row(
    desktop({
      state: "connected",
      errorCode: "reconnect_required",
      error:
        "The server no longer accepts this computer's sign-in. Turn it on again to reconnect it.",
    }),
  );
  expect(html).toContain("The server no longer accepts this computer's sign-in.");
  expect(html).toContain("Try again<svg");
  expect(html).not.toContain("Turning on…");
});
