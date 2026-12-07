import { describe, expect, test } from "bun:test";
import {
  capabilityConnectionCardKeys,
  connectionCardWithdrawals,
} from "../src/connection-card-withdrawals";

const notice = (sessionId: string, workspaceId: string, sourceKey: string) => ({
  kind: "notification",
  sessionId,
  workspaceId,
  sourceKey,
});

describe("connection card withdrawals", () => {
  test("an account's notices close in every workspace, a capability's only in its own", () => {
    const result = connectionCardWithdrawals(
      { workspaceId: "ws-a", sessionId: "chat-1" },
      [
        { key: "connection-card:account", accountWide: true },
        { key: "connection-card:capability", accountWide: false },
      ],
      [
        notice("chat-2", "ws-a", "connection-card:capability"),
        notice("chat-3", "ws-b", "connection-card:capability"),
        notice("chat-4", "ws-b", "connection-card:account"),
        notice("chat-5", "ws-b", "connection-card:unrelated"),
        { ...notice("chat-6", "ws-a", "connection-card:account"), kind: "approval" },
      ],
    );
    expect(
      Object.fromEntries(
        [...result].map(([id, entry]) => [id, [entry.workspaceId, [...entry.keys]]]),
      ),
    ).toEqual({
      "chat-1": ["ws-a", ["connection-card:account", "connection-card:capability"]],
      "chat-2": ["ws-a", ["connection-card:capability"]],
      "chat-4": ["ws-b", ["connection-card:account"]],
    });
  });

  test("a sign-in that finished away from any card closes only the person's open notices", () => {
    const result = connectionCardWithdrawals(
      { workspaceId: "ws-a", sessionId: null },
      [{ key: "connection-card:capability", accountWide: false }],
      [
        notice("chat-2", "ws-a", "connection-card:capability"),
        notice("chat-3", "ws-b", "connection-card:capability"),
      ],
    );
    expect([...result.keys()]).toEqual(["chat-2"]);
  });

  test("a capability's keys include the address of the server it was added from", () => {
    expect(capabilityConnectionCardKeys({ id: "mcp:tools" })).toHaveLength(1);
    const keys = capabilityConnectionCardKeys({
      id: "mcp:tools",
      endpointUrl: "https://MCP.example.test/mcp/",
    });
    expect(keys.map((entry) => entry.accountWide)).toEqual([false, false]);
    expect(keys[1]!.key).toBe(
      capabilityConnectionCardKeys({
        id: "x",
        endpointUrl: "https://mcp.example.test/mcp",
      })[1]!.key,
    );
  });
});
