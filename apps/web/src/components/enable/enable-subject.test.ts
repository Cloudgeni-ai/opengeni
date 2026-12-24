import { describe, expect, test } from "bun:test";
import type { SetupConnectionState, SetupReadiness } from "@opengeni/sdk";

import { enableHref, parseEnableSearch } from "@/lib/enable-route";
import {
  connectControlOf,
  enableStage,
  orderedConnections,
  requiredSummary,
  turnOnBlocker,
  withRequiredProviders,
} from "./enable-subject";

function connection(overrides: Partial<SetupConnectionState>): SetupConnectionState {
  return {
    provider: "github.com",
    name: "GitHub",
    mcpUrl: null,
    required: false,
    why: "x",
    connected: false,
    canConnect: true,
    catalogItemId: null,
    connectVia: null,
    ...overrides,
  };
}

const optionalOnly: SetupReadiness = {
  ready: true,
  reason: null,
  connections: [
    connection({}),
    connection({ provider: "linear.app", name: "Linear", catalogItemId: "linear" }),
  ],
  missing: [],
  requiredConnected: 0,
  requiredTotal: 0,
};

describe("enable", () => {
  test("the address names one subject and a step; anything else is dropped", () => {
    expect(parseEnableSearch({ agent: "pr-reviewer", step: "check" })).toEqual({
      agent: "pr-reviewer",
      step: "check",
    });
    expect(parseEnableSearch({ app: "decision-log", step: "nope" })).toEqual({
      app: "decision-log",
    });
    expect(parseEnableSearch({ agent: "../x" })).toEqual({});
    // Apps opened from a chat keeps it; only a session id, and only for an app.
    const fromSession = "0b6f2a9e-4c1d-4e8a-9f3b-2d7c5e1a8b40";
    expect(parseEnableSearch({ app: "work-summary", fromSession })).toEqual({
      app: "work-summary",
      fromSession,
    });
    expect(parseEnableSearch({ app: "work-summary", fromSession: "x" })).toEqual({
      app: "work-summary",
    });
    expect(parseEnableSearch({ agent: "pr-reviewer", fromSession })).toEqual({
      agent: "pr-reviewer",
    });
    expect(
      enableHref("w", { kind: "app", templateKey: "work-summary" }, undefined, { fromSession }),
    ).toBe(`/workspaces/w/enable?app=work-summary&fromSession=${fromSession}`);
    expect(enableHref("w 1", { kind: "agent", templateKey: "triage" }, "connect")).toBe(
      "/workspaces/w%201/enable?agent=triage&step=connect",
    );
  });

  test("a setup can require more of the agent's own connections", () => {
    const strict = withRequiredProviders(optionalOnly, ["linear.app"]);
    expect(strict.ready).toBe(false);
    expect(strict.reason).toBe("Connect Linear to turn this on.");
    expect(requiredSummary(strict)).toBe("0 of 1 required connected");
    expect(orderedConnections(strict).map((entry) => entry.provider)).toEqual([
      "linear.app",
      "github.com",
    ]);
    expect(withRequiredProviders(optionalOnly, [])).toBe(optionalOnly);
    expect(requiredSummary(optionalOnly)).toBeNull();
  });

  test("each connection gets one control", () => {
    expect(connectControlOf(connection({ connected: true }))).toBe("connected");
    expect(connectControlOf(connection({ canConnect: false }))).toBe("ask-admin");
    expect(connectControlOf(connection({}))).toBe("connect");
    expect(connectControlOf(connection({ provider: "linear.app" }))).toBe("not-offered");
    expect(connectControlOf(connection({ provider: "linear.app", catalogItemId: "l" }))).toBe(
      "connect",
    );
  });

  test("Turn on says why it is off: connections first, then permission", () => {
    const base = {
      readiness: optionalOnly,
      canAdd: true,
      canEdit: true,
      added: false,
      triggerFound: true,
      subjectName: "Triage",
    };
    expect(turnOnBlocker(base)).toBeNull();
    expect(
      turnOnBlocker({ ...base, readiness: withRequiredProviders(optionalOnly, ["github.com"]) }),
    ).toBe("Connect GitHub to turn this on.");
    expect(turnOnBlocker({ ...base, canAdd: false })).toBe("Ask an admin to add Triage.");
    expect(turnOnBlocker({ ...base, added: true, canEdit: false })).toBe(
      "Needs edit access to Triage.",
    );
    expect(turnOnBlocker({ ...base, triggerFound: false })).toBe("Triage has nothing to turn on.");
    expect(turnOnBlocker({ ...base, repositoriesMissing: true })).toBe(
      "Choose at least one repository.",
    );
    expect(turnOnBlocker({ ...base, repositoriesOff: true })).toBe(
      "Its repositories are all off. Add another here, or turn one on from the agent's page.",
    );
    // Who may add it comes first.
    expect(turnOnBlocker({ ...base, canAdd: false, repositoriesMissing: true })).toBe(
      "Ask an admin to add Triage.",
    );
    // A readiness that couldn't be read doesn't block: the server checks on Turn on.
    expect(turnOnBlocker({ ...base, readiness: null })).toBeNull();
    expect(enableStage({ readiness: null, on: false })).toBe("turn-on");
    expect(
      enableStage({ readiness: withRequiredProviders(optionalOnly, ["github.com"]), on: false }),
    ).toBe("connect");
    expect(enableStage({ readiness: optionalOnly, on: true })).toBe("on");
  });
});
