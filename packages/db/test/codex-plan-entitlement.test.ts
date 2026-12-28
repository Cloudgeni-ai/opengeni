import { describe, expect, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import { codexPlanExcludesModel } from "../src/codex-plan-entitlement";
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
      refresh: async () => ({ accessToken: "AC2", refreshToken: "RF2", idToken }),
      encrypt: () => "v1:enc",
      keyBytes: () => new Uint8Array(32),
      withRefreshLease: async (_db, credential, work) => {
        const exchanged = await work.exchange({
          signal: new AbortController().signal,
          beforeSend: () => undefined,
        });
        const persist = async ({ planType }: { planType: string | null }) => {
          events.push(`record:${planType}`);
          current = { ...current, version: credential.version + 1, planType };
          return true;
        };
        const recorded = await work.record({ persist, fail: async () => true }, exchanged);
        events.push("committed");
        return { status: "completed", recorded, exchanged };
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
    expect(events).toEqual(["record:pro", "committed", "wake:ws_wake:cred_wake"]);
  });
});
