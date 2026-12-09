import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { ActivityFailure, ApplicationFailure } from "@temporalio/workflow";
import * as opengeniDb from "@opengeni/db";
import * as accountDenial from "@opengeni/db/account-denial";
import {
  admitModelCall,
  agentRunAdmissionDenial,
  checkLimit,
  createRealtimeVoiceBilling,
  goalRunBudgetBlocked,
  requireLimit,
} from "@opengeni/core";
import { testSettings } from "@opengeni/testing/settings";
import { useNoSessionUsageLimitForFakeDatabases } from "@opengeni/testing/session-usage-limits";
import {
  BudgetExhaustedError,
  ensureRunAllowed,
  ensureRunAllowedBetweenModelCalls,
  TurnAdmissionRefusedError,
} from "../src/activities/agent-turn";
import { workflowFailureMessage } from "../src/workflows/activities";

// Every agent-work admission refuses a denied organization (its own promotion
// decision is `denied` while enforcement is on), whatever started the work
// and whoever pays for it. Held and eligible organizations are unaffected.
useNoSessionUsageLimitForFakeDatabases();

const ACCOUNT = "00000000-0000-4000-8000-0000000000d1";
const WORKSPACE = "00000000-0000-4000-8000-0000000000d2";
const db = {} as opengeniDb.Database;
const billed = () => testSettings({ billingMode: "stripe", usageLimitsMode: "managed" });

let denied: ReturnType<typeof spyOn<typeof accountDenial, "isAccountDenied">>;
let spies: Array<{ mockRestore: () => void }> = [];
beforeEach(() => {
  denied = spyOn(accountDenial, "isAccountDenied").mockResolvedValue(true);
  spies = [
    denied,
    // Funded and within every limit: only the decision can refuse.
    spyOn(opengeniDb, "getSpendableCreditBalance").mockResolvedValue({
      accountId: ACCOUNT,
      balanceMicros: 5_000_000,
      currency: "usd",
      updatedAt: new Date().toISOString(),
    }),
    spyOn(opengeniDb, "checkWorkspaceAllowance").mockResolvedValue(null),
    spyOn(opengeniDb, "isCodexBilledTurn").mockResolvedValue(false),
    spyOn(opengeniDb, "readSubscriptionCoreFunding").mockResolvedValue(false),
    spyOn(opengeniDb, "sumUsageQuantity").mockResolvedValue(0),
  ];
});
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
});

async function rejection(run: Promise<unknown>): Promise<unknown> {
  try {
    await run;
  } catch (error) {
    return error;
  }
  throw new Error("expected a refusal");
}

describe("denied organizations run no agent work", () => {
  test("API turn admission (chat, API key, Slack/Teams, triggers) refuses with a 403", async () => {
    for (const action of ["agent_run:create", "tokens:consume"] as const) {
      expect(await checkLimit({ db, settings: billed() }, { accountId: ACCOUNT, action })).toEqual({
        allowed: false,
        code: accountDenial.ACCOUNT_DENIED_CODE,
        message: accountDenial.ACCOUNT_DENIED_MESSAGE,
      });
    }
    const error = (await rejection(
      requireLimit(
        { db, settings: billed() },
        { accountId: ACCOUNT, workspaceId: WORKSPACE, action: "agent_run:create" },
      ),
    )) as { status: number; message: string };
    expect(error.status).toBe(403);
    expect(error.message).toBe(accountDenial.ACCOUNT_DENIED_MESSAGE);
    // Non-model actions (signing in, reading, buying credit) are untouched.
    expect(
      await checkLimit({ db, settings: billed() }, { accountId: ACCOUNT, action: "file:upload" }),
    ).toEqual({ allowed: true });
  });

  test("the refusal holds whoever pays, including the organization's own model connection", async () => {
    // Unmetered deployment: the credit gate never runs, the decision still does.
    const unmetered = testSettings({ billingMode: "disabled", usageLimitsMode: "none" });
    expect(
      (await checkLimit(
        { db, settings: unmetered },
        {
          accountId: ACCOUNT,
          action: "agent_run:create",
        },
      )) as { code?: string },
    ).toMatchObject({ allowed: false, code: "account_denied" });
  });

  test("scheduled runs, goals and meeting summaries share one non-retryable denial", async () => {
    const input = {
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      model: billed().openaiModel,
    };
    expect(
      await agentRunAdmissionDenial(
        { db, settings: billed() },
        { ...input, requestedAgentRuns: 1 },
      ),
    ).toBe("account_denied");
    // A goal pauses with the reason instead of retrying.
    expect(await goalRunBudgetBlocked({ db, settings: billed() }, input)).toEqual({
      pausedReason: "usage_policy",
      message: accountDenial.ACCOUNT_DENIED_MESSAGE,
    });
  });

  test("the worker refuses every claimed turn with a visible, non-budget failure", async () => {
    for (const externallyBilled of [false, true]) {
      const error = await rejection(
        ensureRunAllowed(billed(), db, ACCOUNT, WORKSPACE, externallyBilled),
      );
      expect(error).toBeInstanceOf(TurnAdmissionRefusedError);
      expect((error as TurnAdmissionRefusedError).stopsAsBudgetLimit).toBe(false);
      expect((error as Error).message).toBe(accountDenial.ACCOUNT_DENIED_MESSAGE);
      // The turn's failure shows the fixed message, not a generic one.
      const failure = new ActivityFailure(
        "Activity task failed",
        "runAgentTurn",
        "activity-1",
        "NON_RETRYABLE_FAILURE",
        "worker-1",
        ApplicationFailure.create({
          message: (error as Error).message,
          type: (error as Error).constructor.name,
          nonRetryable: false,
        }),
      );
      expect(workflowFailureMessage(failure)).toBe(accountDenial.ACCOUNT_DENIED_MESSAGE);
    }
    // A running turn stops before its next model request.
    const between = await rejection(
      ensureRunAllowedBetweenModelCalls({
        settings: billed(),
        db,
        accountId: ACCOUNT,
        workspaceId: WORKSPACE,
        isExternallyBilledTurn: false,
        chargesOpenGeniCredits: true,
        countsTowardTokenCap: true,
        initiatingHumanSubjectId: null,
      }),
    );
    expect(between).toBeInstanceOf(BudgetExhaustedError);
    expect((between as Error).message).toBe(accountDenial.ACCOUNT_DENIED_MESSAGE);
  });

  test("direct model calls (chat/completions, embeddings) and live voice are refused", async () => {
    expect(
      await admitModelCall(
        { db, settings: billed() },
        {
          accountId: ACCOUNT,
          workspaceId: WORKSPACE,
          model: "model-a",
          chargesOpenGeniCredits: false,
          countsTowardTokenCap: false,
          subjectId: null,
          byok: true,
        },
      ),
    ).toEqual({
      allowed: false,
      denial: "account_denied",
      message: accountDenial.ACCOUNT_DENIED_MESSAGE,
    });
    const voice = createRealtimeVoiceBilling({
      db,
      settings: billed(),
      isEuOnly: async () => false,
    });
    const error = (await rejection(
      voice.admit({
        accountId: ACCOUNT,
        workspaceId: WORKSPACE,
        model: "gpt-realtime",
        attribution: { kind: "unknown" },
      } as unknown as Parameters<typeof voice.admit>[0]),
    )) as { status: number; message: string };
    expect(error.status).toBe(403);
    expect(error.message).toBe(accountDenial.ACCOUNT_DENIED_MESSAGE);
  });

  test("held, eligible and undecided organizations are admitted as before", async () => {
    denied.mockResolvedValue(false);
    expect(
      await checkLimit(
        { db, settings: billed() },
        { accountId: ACCOUNT, workspaceId: WORKSPACE, action: "agent_run:create" },
      ),
    ).toEqual({ allowed: true });
    expect(
      await agentRunAdmissionDenial(
        { db, settings: billed() },
        {
          accountId: ACCOUNT,
          workspaceId: WORKSPACE,
          model: billed().openaiModel,
          requestedAgentRuns: 1,
        },
      ),
    ).toBeNull();
    await ensureRunAllowed(billed(), db, ACCOUNT, WORKSPACE, false);
  });
});
