import { describe, expect, test } from "bun:test";
import {
  ActivateAgentSetupRequest,
  UpdateAgentSetupRequest,
  agentSetupRecordOf,
} from "../src/index";

// A guided setup's record on its chat, as the draft client wrote it and as
// the server keeps it.

describe("agent setup records", () => {
  test("a chat's first record (the client's shape) reads, with defaults", () => {
    const record = agentSetupRecordOf({
      agentSetup: {
        v: 1,
        templateKey: "triage",
        choice: {
          when: { kind: "schedule", cadence: { rule: { frequency: "daily" }, timeZone: "UTC" } },
          tools: ["Linear.app", "linear.app", "github.com"],
          updates: "#triage",
        },
      },
    });
    expect(record).toEqual({
      templateKey: "triage",
      describe: null,
      revision: 0,
      activatedRevision: null,
      agentAdded: false,
      triggerAdded: false,
      triggerAttempt: 0,
      choice: {
        when: { kind: "schedule", cadence: { rule: { frequency: "daily" }, timeZone: "UTC" } },
        tools: ["linear.app", "github.com"],
        updates: { channel: "#triage" },
        repositories: [],
        scope: null,
        approvals: [],
      },
    });
  });

  test("anything else is not a setup", () => {
    const choice = { when: { kind: "manual" }, tools: [] };
    for (const metadata of [
      null,
      {},
      { agentSetup: "triage" },
      { agentSetup: { v: 2, templateKey: "triage", choice } },
      { agentSetup: { v: 1, choice } },
      { agentSetup: { v: 1, templateKey: "triage", choice: "manual" } },
    ]) {
      expect(agentSetupRecordOf(metadata as Record<string, unknown> | null)).toBeNull();
    }
    expect(
      agentSetupRecordOf({ agentSetup: { v: 1, describe: "Watch", choice, revision: 3 } })
        ?.revision,
    ).toBe(3);
  });

  test("a choice past a limit reads leniently: what can't be read is left out", () => {
    const record = agentSetupRecordOf({
      agentSetup: {
        v: 1,
        templateKey: "triage",
        activatedRevision: 2,
        agentAdded: true,
        triggerAttempt: 1,
        revision: 2,
        choice: {
          when: { kind: "schedule", cadence: { blob: "x".repeat(5_000) } },
          tools: [...Array.from({ length: 25 }, (_, index) => `tool${index}.com`), 7],
          updates: { channel: `#${"c".repeat(100)}`, slackBotChannelId: "nope" },
          approvals: [
            { connector: "github.com", tool: "merge_pull_request", permission: "block" },
            { connector: "github.com" },
          ],
          scope: "s".repeat(600),
        },
      },
    });
    expect(record).not.toBeNull();
    expect(record!.choice.when).toEqual({ kind: "manual" });
    expect(record!.choice.tools).toHaveLength(20);
    expect(record!.choice.updates?.channel).toHaveLength(81);
    expect(record!.choice.approvals).toEqual([
      { connector: "github.com", tool: "merge_pull_request", permission: "block" },
    ]);
    expect(record!.choice.scope).toHaveLength(500);
    expect(record).toMatchObject({
      activatedRevision: 2,
      agentAdded: true,
      triggerAdded: false,
      triggerAttempt: 1,
    });
  });

  test("requests name the revision they were made at", () => {
    const choice = { when: { kind: "manual" }, tools: [], updates: "" };
    expect(
      UpdateAgentSetupRequest.parse({ expectedRevision: 0, choice }).choice.updates,
    ).toBeNull();
    expect(UpdateAgentSetupRequest.safeParse({ choice }).success).toBe(false);
    expect(ActivateAgentSetupRequest.safeParse({ expectedRevision: 1, extra: 1 }).success).toBe(
      false,
    );
    expect(
      ActivateAgentSetupRequest.parse({ expectedRevision: 1, trigger: null }).trigger,
    ).toBeNull();
  });
});
