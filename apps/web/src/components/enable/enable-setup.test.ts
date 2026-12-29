import { describe, expect, test } from "bun:test";
import type { AgentSummary, ScheduledTask } from "@opengeni/sdk";

import {
  agentForSetup,
  catalogConnectHref,
  getStartedRedirectHref,
  setupTriggerTask,
} from "./enable-setup";

function agent(id: string, templateKey: string | null, canEdit: boolean): AgentSummary {
  return { id, name: id, templateKey, viewer: { canEdit } } as unknown as AgentSummary;
}

describe("Enable's setup helpers", () => {
  test("picks the agent from the template, one the reader can edit first", () => {
    const setup = { agentTemplateKey: "triage" };
    expect(agentForSetup([agent("a", "pr-reviewer", true)], setup)).toBeNull();
    expect(
      agentForSetup([agent("b", "triage", false), agent("c", "triage", true)], setup)?.id,
    ).toBe("c");
    expect(agentForSetup([agent("b", "triage", false)], setup)?.id).toBe("b");
  });

  test("finds the agent's task named after the trigger, an active one first", () => {
    const task = (agentId: string, name: string, status = "active", id = name) =>
      ({ id, name, status, agentConfig: { agentId } }) as unknown as ScheduledTask;
    const setup = { triggerName: "Every Monday morning" };
    const name = "Product analyst: Every Monday morning";
    expect(setupTriggerTask([task("a", name)], "a", setup)?.status).toBe("active");
    expect(setupTriggerTask([task("b", "Every Monday morning")], "a", setup)).toBeNull();
    expect(setupTriggerTask([task("a", "Something else")], "a", setup)).toBeNull();
    expect(setupTriggerTask([task("a", name, "paused")], "a", setup)?.status).toBe("paused");
    expect(
      setupTriggerTask(
        [task("a", name, "paused", "p"), task("a", name, "active", "on")],
        "a",
        setup,
      )?.id,
    ).toBe("on");
  });

  test("connect links open the connector on Capabilities", () => {
    expect(catalogConnectHref("w 1", "item-1")).toBe(
      "/workspaces/w%201/plugins?open=item%3Aitem-1",
    );
    expect(catalogConnectHref("w", null)).toBe("/workspaces/w/plugins");
    expect(
      catalogConnectHref("w", "item-1", { path: "/workspaces/w/enable?agent=x", label: "X" }),
    ).toBe(
      "/workspaces/w/plugins?open=item%3Aitem-1&from=%2Fworkspaces%2Fw%2Fenable%3Fagent%3Dx&fromLabel=X",
    );
  });
});

describe("links to the retired Get started page", () => {
  test("a setup opens its agent's guided setup", () => {
    expect(getStartedRedirectHref("w 1", { setup: "pr-reviews" })).toBe(
      "/workspaces/w%201/agents/setup?template=pr-reviewer",
    );
    expect(getStartedRedirectHref("w", { setup: "issue-triage" })).toBe(
      "/workspaces/w/agents/setup?template=triage",
    );
    expect(getStartedRedirectHref("w", { setup: "product-analytics" })).toBe(
      "/workspaces/w/agents/setup?template=product-analyst",
    );
  });

  test("a Connect step it was returning to continues on Enable for the same agent", () => {
    expect(getStartedRedirectHref("w", { setup: "pr-reviews", step: "connect" })).toBe(
      "/workspaces/w/enable?agent=pr-reviewer&step=connect",
    );
    expect(getStartedRedirectHref("w", { setup: "issue-triage", step: "turn-on" })).toBe(
      "/workspaces/w/enable?agent=triage&step=turn-on",
    );
    // An unknown step is dropped.
    expect(getStartedRedirectHref("w", { setup: "pr-reviews", step: "elsewhere" })).toBe(
      "/workspaces/w/agents/setup?template=pr-reviewer",
    );
  });

  test("anything else opens Agents", () => {
    expect(getStartedRedirectHref("w", {})).toBe("/workspaces/w/agents");
    expect(getStartedRedirectHref("w", { setup: "toString" })).toBe("/workspaces/w/agents");
    expect(getStartedRedirectHref("w", { setup: "nope", step: "connect" })).toBe(
      "/workspaces/w/agents",
    );
    expect(getStartedRedirectHref("w", { setup: ["pr-reviews"] })).toBe("/workspaces/w/agents");
  });
});
