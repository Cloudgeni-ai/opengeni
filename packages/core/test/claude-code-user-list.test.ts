/** The deployment's list of people who may run Claude Code is a rule, not only a hidden menu entry. */
import { afterEach, expect, spyOn, test } from "bun:test";
import * as denial from "@opengeni/db/account-denial";
import type { Database } from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import { agentRunAdmissionDenial } from "../src/billing/agent-run-admission";
import {
  CLAUDE_CODE_REFUSED_MESSAGE,
  checkLimit,
  claudeCodeRefusedFor,
  type LimitDependencies,
} from "../src/billing/limits";
import { goalRunBudgetBlocked } from "../src/goal-admission";
import { assertScheduledModelServesRuns } from "../src/domain/scheduled-tasks/personal-model";

const model = "claude/claude-code/claude-opus-5-6";
const settings = {
  ...testSettings(),
  claudeCodeEngineEnabled: true,
  claudeCodeEngineUserIds: ["one"],
};
const scope = { accountId: crypto.randomUUID(), workspaceId: crypto.randomUUID() };
const db = {} as Database;
const denied = spyOn(denial, "isAccountDenied");
afterEach(() => void denied.mockReset());

test("only the listed people, and only Claude Code models, are concerned", () => {
  expect(claudeCodeRefusedFor(settings, model, "user:one")).toBe(false);
  expect(claudeCodeRefusedFor(settings, model, "user:two")).toBe(true);
  expect(claudeCodeRefusedFor(settings, model, null)).toBe(true);
  expect(claudeCodeRefusedFor(settings, "claude/claude-opus-5-6", "user:two")).toBe(false);
  const everyone = { ...settings, claudeCodeEngineUserIds: undefined };
  expect(claudeCodeRefusedFor(everyone, model, "user:two")).toBe(false);
});

test("someone else's message, automation and scheduled run are refused", async () => {
  denied.mockResolvedValue(false);
  const person = { ...scope, model, initiatingHumanSubjectId: "user:two" };
  expect(
    await checkLimit({ db, settings } as LimitDependencies, {
      ...person,
      action: "agent_run:create",
      quantity: 1,
    }),
  ).toMatchObject({ allowed: false, code: "subscription_unavailable" });
  expect(
    await agentRunAdmissionDenial({ db, settings }, { ...person, requestedAgentRuns: 1 }),
  ).toBe("subscription_unavailable");
  expect(await goalRunBudgetBlocked({ db, settings }, person)).toEqual({
    pausedReason: "model_unavailable",
    message: CLAUDE_CODE_REFUSED_MESSAGE,
  });
  await expect(
    assertScheduledModelServesRuns({ ...scope, db, settings, model, subjectId: "user:two" }),
  ).rejects.toMatchObject({ status: 422 });
});
