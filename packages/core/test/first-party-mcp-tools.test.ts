import { describe, expect, test } from "bun:test";
import { DEFAULT_FIRST_PARTY_MCP_TOOLS } from "@opengeni/contracts";
import {
  resolveChildGoalFromAcceptedSnapshot,
  resolveSessionCreateVisibility,
} from "../src/domain/sessions/create-scope";
import { resolveFirstPartyMcpToolsForCreate } from "../src/domain/sessions/first-party-tools";

describe("first-party MCP tool selection at session creation", () => {
  test("explicit deployment refusals name every disabled tool and the allowed set", () => {
    const policy = { default: ["session_get"] as const, allowed: ["session_get"] as const };
    for (const parent of [undefined, ["command_wait", "browser_read"]] as const) {
      expect(() =>
        resolveFirstPartyMcpToolsForCreate(
          ["command_wait", "browser_read"],
          parent === undefined ? undefined : [...parent],
          policy,
        ),
      ).toThrow(
        "first-party MCP tools are disabled by deployment policy: command_wait, browser_read. Allowed tools: session_get. Omit firstPartyMcpTools to inherit the effective selection.",
      );
    }
  });

  test("a renamed tool's old name selects its successor instead of being refused", () => {
    // Clients built against an older contract still send session_send_message.
    expect(
      resolveFirstPartyMcpToolsForCreate(["session_get", "session_send_message"], undefined, {
        default: ["session_get"],
        allowed: ["session_get", "session_queue_message"],
      }),
    ).toEqual(["session_get", "session_queue_message"]);
    // A ceiling built from current names (old names filtered out) accepts it too.
    expect(
      resolveFirstPartyMcpToolsForCreate(["session_send_message"], undefined, {
        default: DEFAULT_FIRST_PARTY_MCP_TOOLS,
        allowed: DEFAULT_FIRST_PARTY_MCP_TOOLS,
      }),
    ).toEqual(["session_queue_message"]);
    // Still refused when the deployment disables the successor.
    expect(() =>
      resolveFirstPartyMcpToolsForCreate(["session_send_message"], undefined, {
        default: ["session_get"],
        allowed: ["session_get"],
      }),
    ).toThrow("first-party MCP tools are disabled by deployment policy: session_send_message.");
  });
  test("top-level omission snapshots the complete default catalog", () => {
    expect(resolveFirstPartyMcpToolsForCreate(undefined, undefined)).toEqual([
      ...DEFAULT_FIRST_PARTY_MCP_TOOLS,
    ]);
  });

  test("explicit empty remains authoritative", () => {
    expect(resolveFirstPartyMcpToolsForCreate([], undefined)).toEqual([]);
  });

  test("a child omission inherits the parent's exact effective selection", () => {
    expect(resolveFirstPartyMcpToolsForCreate(undefined, ["set_session_title"])).toEqual([
      "set_session_title",
    ]);
    expect(resolveFirstPartyMcpToolsForCreate(undefined, [])).toEqual([]);
    expect(resolveFirstPartyMcpToolsForCreate(undefined, null)).toEqual([
      ...DEFAULT_FIRST_PARTY_MCP_TOOLS,
    ]);
  });

  test("an explicit child selection replaces inherited visibility but may only narrow it", () => {
    expect(
      resolveFirstPartyMcpToolsForCreate(
        ["set_session_title"],
        ["set_session_title", "session_create"],
      ),
    ).toEqual(["set_session_title"]);
    // The hole: a wider explicit child list used to be returned verbatim.
    expect(() =>
      resolveFirstPartyMcpToolsForCreate(["session_create"], ["set_session_title"]),
    ).toThrow(
      "child first-party MCP tools may only narrow the parent session selection: session_create",
    );
    // A legacy null parent selection means the deployment default catalog.
    expect(resolveFirstPartyMcpToolsForCreate(["set_session_title"], null)).toEqual([
      "set_session_title",
    ]);
    // Pause authority carries its resume counterpart, as the runtime grants it.
    expect(resolveFirstPartyMcpToolsForCreate(["goal_resume"], ["goal_pause"])).toEqual([
      "goal_resume",
    ]);
    // A top-level explicit request has no creator selection to narrow.
    expect(resolveFirstPartyMcpToolsForCreate(["session_create"], undefined)).toEqual([
      "session_create",
    ]);
  });

  test("deployment policy supplies top-level defaults and narrows inherited selections", () => {
    const policy = {
      default: ["session_get"] as const,
      allowed: ["session_get", "goal_update"] as const,
    };
    expect(resolveFirstPartyMcpToolsForCreate(undefined, undefined, policy)).toEqual([
      "session_get",
    ]);
    expect(
      resolveFirstPartyMcpToolsForCreate(
        undefined,
        ["session_get", "session_create", "goal_update"],
        policy,
      ),
    ).toEqual(["session_get", "goal_update"]);
  });
});

describe("child session visibility", () => {
  test("omission inherits a private parent and explicit widening is rejected", () => {
    expect(
      resolveSessionCreateVisibility({
        requestedVisibility: "workspace",
        visibilityProvided: false,
        parentVisibility: "user_private",
      }),
    ).toBe("user_private");
    expect(() =>
      resolveSessionCreateVisibility({
        requestedVisibility: "workspace",
        visibilityProvided: true,
        parentVisibility: "user_private",
      }),
    ).toThrow("cannot create a workspace-visible child");
  });

  test("a workspace parent cannot mint a private child", () => {
    expect(() =>
      resolveSessionCreateVisibility({
        requestedVisibility: "private",
        visibilityProvided: true,
        parentVisibility: "workspace_shared",
      }),
    ).toThrow("cannot create a private child");
  });
});

describe("child goal root constraints", () => {
  const snapshot = {
    state: "active" as const,
    goalId: "11111111-1111-4111-8111-111111111111",
    objectiveRevision: 3,
    text: "Ship safely",
    successCriteria: null,
    rootConstraints: ["Keep tenant isolation", "No production deploy"],
    mutationPolicy: "preserve_intent" as const,
    capturedAt: "2026-08-15T00:00:00.000Z",
  };

  test("omission inherits the exact frozen set while explicit empty remains empty", () => {
    expect(resolveChildGoalFromAcceptedSnapshot({ text: "delegate" }, snapshot)).toMatchObject({
      rootConstraints: snapshot.rootConstraints,
    });
    expect(
      resolveChildGoalFromAcceptedSnapshot({ text: "delegate", rootConstraints: [] }, snapshot),
    ).toMatchObject({ rootConstraints: [] });
  });

  test("accepts only an exact subset and never reads a later mutable parent head", () => {
    expect(
      resolveChildGoalFromAcceptedSnapshot(
        { text: "delegate", rootConstraints: ["Keep tenant isolation"] },
        snapshot,
      ),
    ).toMatchObject({ rootConstraints: ["Keep tenant isolation"] });
    expect(() =>
      resolveChildGoalFromAcceptedSnapshot(
        { text: "delegate", rootConstraints: ["A later mutable constraint"] },
        snapshot,
      ),
    ).toThrow("exact subset");
  });
});
