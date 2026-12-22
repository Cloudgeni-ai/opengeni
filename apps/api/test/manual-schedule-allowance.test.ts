import { describe, expect, spyOn, test } from "bun:test";
import * as core from "@opengeni/core";
import * as db from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import { parseSync } from "oxc-parser";
import { registerScheduledTaskRoutes } from "../src/routes/scheduled-tasks";

const ACCOUNT = "00000000-0000-4000-8000-000000000001";
const WORKSPACE = "00000000-0000-4000-8000-000000000002";
const TASK = "00000000-0000-4000-8000-000000000003";
const OWNER = "user:schedule-owner";

describe("manual schedule allowance attribution", () => {
  test.each([
    { name: "human-owned schedule", owner: OWNER, authority: OWNER, expected: OWNER },
    { name: "pure service schedule", owner: null, authority: null, expected: null },
    { name: "unavailable human authority", owner: OWNER, authority: null, expected: null },
    { name: "mismatched human authority", owner: OWNER, authority: "user:other", expected: null },
  ])(
    "HTTP edge retains $name rather than the triggering administrator",
    async ({ owner, authority, expected }) => {
      const settings = testSettings({ billingMode: "disabled", usageLimitsMode: "none" });
      const deps = {
        db: {} as db.Database,
        settings,
        bus: {} as never,
        workflowClient: {} as never,
        objectStorage: null,
      } as core.ApiRouteDeps;
      const grant = {
        accountId: ACCOUNT,
        workspaceId: WORKSPACE,
        subjectId: "user:triggering-administrator",
        permissions: ["scheduled_tasks:run" as const],
        principalKind: "human_session" as const,
      };
      const access = spyOn(core, "requireAccessGrant").mockResolvedValue(grant);
      const task = spyOn(core, "requireVisibleScheduledTask").mockResolvedValue({
        id: TASK,
        accountId: ACCOUNT,
        workspaceId: WORKSPACE,
        authorityRevision: 7,
        ownerSubjectId: owner,
        action: { kind: "agent_turn" },
        runMode: "new_session_per_run",
        agentConfig: {},
      } as Awaited<ReturnType<typeof core.requireVisibleScheduledTask>>);
      const catalog = spyOn(core, "resolveWorkspaceCatalogSettings").mockResolvedValue({
        settings,
      } as Awaited<ReturnType<typeof core.resolveWorkspaceCatalogSettings>>);
      const target = spyOn(core, "validateScheduledTaskTarget").mockResolvedValue(null);
      const machine = spyOn(core, "validateScheduledTaskMachineTarget").mockResolvedValue();
      const frozen = spyOn(db, "getScheduledTaskRevisionAuthoritySubject").mockResolvedValue(
        authority,
      );
      const model = spyOn(core, "resolveScheduledTaskPreflightModel").mockResolvedValue(
        "scripted-model",
      );
      const codex = spyOn(db, "isCodexBilledTurn").mockResolvedValue(false);
      const allowance = spyOn(db, "checkWorkspaceAllowance").mockResolvedValue({
        code: "allowance_exhausted",
        scope: expected ? "member" : "workspace",
        resetsAt: null,
        ...(expected ? { subjectId: expected } : {}),
        message: "Exhausted",
      });
      const trigger = spyOn(core, "triggerScheduledTaskForGrant").mockResolvedValue();
      const app = new Hono();
      registerScheduledTaskRoutes(app, deps);
      try {
        const response = await app.request(
          `/v1/workspaces/${WORKSPACE}/scheduled-tasks/${TASK}/trigger`,
          { method: "POST" },
        );
        expect(response.status).toBe(402);
        expect(frozen).toHaveBeenCalledWith(deps.db, {
          accountId: ACCOUNT,
          workspaceId: WORKSPACE,
          taskId: TASK,
          taskAuthorityRevision: 7,
        });
        expect(allowance).toHaveBeenCalledWith(deps.db, {
          accountId: ACCOUNT,
          workspaceId: WORKSPACE,
          subjectId: expected,
        });
        expect(trigger).not.toHaveBeenCalled();
      } finally {
        access.mockRestore();
        task.mockRestore();
        catalog.mockRestore();
        target.mockRestore();
        machine.mockRestore();
        frozen.mockRestore();
        model.mockRestore();
        codex.mockRestore();
        allowance.mockRestore();
        trigger.mockRestore();
      }
    },
  );

  test.each([
    { name: "an API key runs a schedule set up in the app", caller: "api", taskOrigin: "app" },
    { name: "a person runs a schedule an API key set up", caller: "app", taskOrigin: "api" },
  ] as const)("credits are checked as API use when $name", async ({ caller, taskOrigin }) => {
    const settings = testSettings({ billingMode: "stripe", usageLimitsMode: "managed" });
    const deps = {
      db: {} as db.Database,
      settings,
      bus: {} as never,
      workflowClient: {} as never,
      objectStorage: null,
    } as core.ApiRouteDeps;
    const grant = {
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      subjectId: caller === "api" ? "api-key:product" : "user:person",
      permissions: ["scheduled_tasks:run" as const],
      principalKind: caller === "api" ? ("api_key" as const) : ("human_session" as const),
    };
    const spies = [
      spyOn(core, "requireAccessGrant").mockResolvedValue(grant),
      spyOn(core, "requireVisibleScheduledTask").mockResolvedValue({
        id: TASK,
        accountId: ACCOUNT,
        workspaceId: WORKSPACE,
        authorityRevision: 1,
        ownerSubjectId: null,
        action: { kind: "agent_turn" },
        runMode: "new_session_per_run",
        agentConfig: {},
      } as Awaited<ReturnType<typeof core.requireVisibleScheduledTask>>),
      spyOn(core, "resolveWorkspaceCatalogSettings").mockResolvedValue({
        settings,
      } as Awaited<ReturnType<typeof core.resolveWorkspaceCatalogSettings>>),
      spyOn(core, "validateScheduledTaskTarget").mockResolvedValue(null),
      spyOn(core, "validateScheduledTaskMachineTarget").mockResolvedValue(),
      spyOn(db, "getScheduledTaskRevisionAuthoritySubject").mockResolvedValue(null),
      spyOn(core, "resolveScheduledTaskPreflightModel").mockResolvedValue("scripted-model"),
      spyOn(db, "isCodexBilledTurn").mockResolvedValue(false),
      spyOn(db, "checkWorkspaceAllowance").mockResolvedValue(null),
      spyOn(db, "readScheduledTaskBillingOrigin").mockResolvedValue(taskOrigin),
      // $50 of plan credit and no credits: only app work may run.
      spyOn(db, "getSpendableCreditBalance").mockImplementation(
        async (_db, accountId, _usage, _revision, _at, origin) => ({
          accountId,
          balanceMicros: (origin ?? db.chargeBillingOrigin()) === "api" ? 0 : 50_000_000,
          currency: "usd",
          updatedAt: new Date().toISOString(),
        }),
      ),
    ];
    const trigger = spyOn(core, "triggerScheduledTaskForGrant").mockResolvedValue();
    const app = new Hono();
    registerScheduledTaskRoutes(app, deps);
    try {
      const response = await db.withBillingOriginOverride(caller, () =>
        app.request(`/v1/workspaces/${WORKSPACE}/scheduled-tasks/${TASK}/trigger`, {
          method: "POST",
        }),
      );
      expect(response.status).toBe(402);
      expect(trigger).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
      trigger.mockRestore();
    }
  });

  test("MCP trigger uses the task revision authority and the resolved catalog before admission", async () => {
    const source = await Bun.file(
      new URL("../src/mcp/scheduled-task-tools.ts", import.meta.url),
    ).text();
    const parsed = parseSync("scheduled-task-tools.ts", source);
    expect(parsed.errors).toEqual([]);
    const calls: Array<{ name: string; start: number; end: number }> = [];
    function visit(value: unknown): void {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
        return;
      }
      const node = value as Record<string, unknown>;
      if (node.type === "CallExpression") {
        const callee = node.callee as { type?: string; name?: string } | undefined;
        if (callee?.type === "Identifier" && typeof callee.name === "string") {
          calls.push({ name: callee.name, start: Number(node.start), end: Number(node.end) });
        }
      }
      for (const child of Object.values(node)) visit(child);
    }
    visit(parsed.program);
    const trigger = source.indexOf('"scheduled_tasks_trigger"');
    const authority = calls.find(
      (call) => call.name === "getScheduledTaskRevisionAuthoritySubject" && call.start > trigger,
    );
    const limit = calls.find(
      (call) => call.name === "requireLimit" && call.start > (authority?.start ?? Infinity),
    );
    const dispatch = calls.find(
      (call) =>
        call.name === "triggerScheduledTaskForGrant" && call.start > (limit?.start ?? Infinity),
    );
    expect(trigger).toBeGreaterThanOrEqual(0);
    expect(authority).toBeDefined();
    expect(limit).toBeDefined();
    expect(dispatch).toBeDefined();
    expect(source.slice(limit!.start, limit!.end)).toContain(
      "{ ...deps, settings: catalogSettings }",
    );
    expect(source.slice(limit!.start, limit!.end)).toContain(
      "taskAuthoritySubjectId === task.ownerSubjectId ? taskAuthoritySubjectId : null",
    );
  });
});
