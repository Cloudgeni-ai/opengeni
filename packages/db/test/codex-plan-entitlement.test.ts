import { describe, expect, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import {
  CODEX_PLAN_ENTITLEMENT_EXCLUSION_TTL_MS,
  activeCodexPlanExclusions,
  codexPlanExcludesModel,
} from "../src/codex-plan-entitlement";
import {
  buildCodexTokenResolver,
  type CodexAuthDeps,
  type CodexCredentialForRun,
} from "../src/codex-token-resolver";
import type { Database } from "../src/database";

describe("Codex plan entitlement exclusion", () => {
  const now = new Date("2026-09-27T12:00:00.000Z");
  const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 60 * 60 * 1000);
  const exclusion = (excludedAt: Date, planType = "free") => ({
    planType,
    models: [{ modelId: "codex/gpt-6-sol", excludedAt }],
  });

  test("applies only to the listed model under the plan it was observed with", () => {
    const current = exclusion(hoursAgo(1));
    const excludes = (planType: string, modelId: string) =>
      codexPlanExcludesModel({ planType, planEntitlementExclusion: current }, modelId, now);
    expect(excludes("free", "codex/gpt-6-sol")).toBe(true);
    expect(excludes("Free", "codex/gpt-6-sol")).toBe(true);
    expect(excludes("free", "codex/gpt-6-luna")).toBe(false);
    // A later observation of a different plan (an upgrade) makes it inert.
    expect(excludes("pro", "codex/gpt-6-sol")).toBe(false);
    expect(codexPlanExcludesModel({ planType: "free" }, "codex/gpt-6-sol", now)).toBe(false);
  });

  test("expires after a day, for allocation and for the account view alike", () => {
    const account = (hours: number) => ({
      planType: "free",
      planEntitlementExclusion: exclusion(hoursAgo(hours)),
    });
    expect(codexPlanExcludesModel(account(23), "codex/gpt-6-sol", now)).toBe(true);
    expect(codexPlanExcludesModel(account(24), "codex/gpt-6-sol", now)).toBe(false);
    expect(activeCodexPlanExclusions(account(23), now)).toEqual([
      {
        modelId: "codex/gpt-6-sol",
        excludedAt: hoursAgo(23),
        expiresAt: new Date(hoursAgo(23).getTime() + CODEX_PLAN_ENTITLEMENT_EXCLUSION_TTL_MS),
      },
    ]);
    expect(activeCodexPlanExclusions(account(24), now)).toEqual([]);
    // Another plan makes the exclusion inert here too.
    expect(activeCodexPlanExclusions({ ...account(1), planType: "pro" }, now)).toEqual([]);
  });
});

describe("token refresh plan observation", () => {
  test("wakes capacity waiters after the refresh lock when it retires an exclusion", async () => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const idToken = `${encode({ alg: "none" })}.${encode({
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_1", chatgpt_plan_type: "pro" },
    })}.sig`;
    const events: string[] = [];
    let current: CodexCredentialForRun = {
      id: "cred_wake",
      version: 1,
      workspaceId: "ws_wake",
      tokens: { accessToken: "AC", refreshToken: "RF", idToken: "ID" },
      chatgptAccountId: "acct_1",
      scopes: null,
      planType: "free",
      planEntitlementExclusion: {
        planType: "free",
        models: [{ modelId: "codex/gpt-6-sol", excludedAt: new Date() }],
      },
      isFedramp: false,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      lastRefreshAt: new Date(),
      status: "active",
      lastError: null,
      exhaustedUntil: null,
      exhaustedKind: null,
      exhaustedRevision: 0,
    };
    const d: CodexAuthDeps = {
      loadCredential: async () => current,
      recordRefresh: async (_db, input) => {
        events.push(`record:${input.planType}`);
        current = { ...current, version: input.version + 1, planType: input.planType ?? null };
        return true;
      },
      setStatus: async () => true,
      refresh: async () => ({ accessToken: "AC2", refreshToken: "RF2", idToken }),
      encrypt: () => "v1:enc",
      keyBytes: () => new Uint8Array(32),
      withRefreshLock: async (lockedDb, _workspaceId, _credentialId, fn) => {
        events.push("lock");
        const value = await fn(lockedDb);
        events.push("unlock");
        return value;
      },
      onPlanExclusionRetired: async (_db, workspaceId, credentialId) => {
        events.push(`wake:${workspaceId}:${credentialId}`);
      },
    };
    await buildCodexTokenResolver(
      {} as Database,
      testSettings({ codexSubscriptionEnabled: true }),
      "ws_wake",
      "cred_wake",
      d,
    ).refresh();
    expect(events).toEqual(["lock", "record:pro", "unlock", "wake:ws_wake:cred_wake"]);
  });
});
