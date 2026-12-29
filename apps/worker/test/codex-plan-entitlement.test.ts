import { describe, expect, test } from "bun:test";
import { CODEX_TRANSPORT_ERROR_HEADER } from "@opengeni/codex";
import {
  CodexPlanEntitlementError,
  codexAccountDisplayLabel,
  codexPlanEntitlementAdmissionBlock,
  codexPlanEntitlementFailurePayload,
  codexRequestRejectedFailurePayload,
} from "../src/activities/agent-turn/codex-plan-entitlement";
import { agentRunFailurePayload } from "../src/activities/agent-turn/errors/failure-payload";
import { classifyCodexCredentialFailure } from "../src/activities/agent-turn/errors/codex-credentials";

const model = "codex/gpt-6-sol";
const now = new Date("2026-09-27T12:00:00.000Z");
const freeExclusion = {
  planType: "free",
  models: [{ modelId: model, excludedAt: new Date(now.getTime() - 60 * 60 * 1000) }],
};
const expiredFreeExclusion = {
  planType: "free",
  models: [
    {
      modelId: model,
      excludedAt: new Date(now.getTime() - 48 * 60 * 60 * 1000),
    },
  ],
};

function account(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    label: id,
    accountEmail: `${id}@example.test`,
    planType: "pro",
    allocatorEnabled: true,
    allowedModelIds: null,
    planEntitlementExclusion: null,
    ...overrides,
  };
}

function transportError(status: number, body?: Record<string, unknown>) {
  return Object.assign(
    new Error(body ? `${status} ${JSON.stringify(body)}` : `${status} status code (no body)`),
    {
      status,
      error: body,
      headers: new Headers({ [CODEX_TRANSPORT_ERROR_HEADER]: "1" }),
    },
  );
}

describe("Codex plan entitlement copy", () => {
  test("names the account, the new plan, and the model", () => {
    expect(
      codexPlanEntitlementFailurePayload({
        accountLabel: "Work Pro",
        planType: "free",
        planChanged: true,
        modelId: model,
      }),
    ).toEqual({
      error:
        'The ChatGPT account "Work Pro" is now on the Free plan, which doesn\'t include GPT-6 Sol. ' +
        "Upgrade it, use another connected account, or choose another model.",
      code: "codex_plan_entitlement",
      retryable: false,
      planType: "free",
      model,
    });
  });

  test("stays truthful without a label, a plan, or a model", () => {
    expect(
      codexPlanEntitlementFailurePayload({
        accountLabel: null,
        planType: null,
        planChanged: false,
        modelId: null,
      }).error,
    ).toBe(
      "The connected ChatGPT account no longer has access to this model on its current plan. " +
        "Upgrade it, use another connected account, or choose another model.",
    );
    expect(
      codexRequestRejectedFailurePayload({
        accountLabel: null,
        planType: null,
        rejection: { status: 400, evidence: "empty_body" },
        planChecked: false,
      }).error,
    ).toBe(
      "The Codex backend rejected this request (HTTP 400) without an error message. " +
        "Try again, or choose another model if it keeps failing.",
    );
  });

  test("uses only the user's label, never the account email", () => {
    expect(codexAccountDisplayLabel({ label: " Work " })).toBe("Work");
    const emailOnly = { label: null, accountEmail: "member@example.test" };
    expect(codexAccountDisplayLabel(emailOnly)).toBeNull();
    expect(
      codexPlanEntitlementFailurePayload({
        accountLabel: codexAccountDisplayLabel(emailOnly),
        planType: "free",
        planChanged: true,
        modelId: model,
      }).error,
    ).not.toContain("member@example.test");
    expect(codexAccountDisplayLabel(undefined)).toBeNull();
  });
});

describe("Codex plan entitlement assessment", () => {});

describe("Codex plan entitlement admission", () => {
  const base = {
    modelId: model,
    credentialId: null,
    rotationEnabled: true,
    activeCredentialId: "a",
    pinnedCredentialId: null,
    pinSource: null,
    now,
  } as const;

  test("blocks a manual pin whose plan excludes the model, even with other accounts", () => {
    const accounts = [
      account("a", {
        planType: "free",
        planEntitlementExclusion: freeExclusion,
      }),
      account("b"),
    ];
    expect(
      codexPlanEntitlementAdmissionBlock({
        ...base,
        accounts,
        pinnedCredentialId: "a",
        pinSource: "manual",
      })?.map((candidate) => candidate.id),
    ).toEqual(["a"]);
  });

  test("blocks a rotation-off active account whose plan excludes the model", () => {
    const accounts = [
      account("a", {
        planType: "free",
        planEntitlementExclusion: freeExclusion,
      }),
      account("b"),
    ];
    expect(
      codexPlanEntitlementAdmissionBlock({
        ...base,
        accounts,
        rotationEnabled: false,
      })?.map((candidate) => candidate.id),
    ).toEqual(["a"]);
  });

  test("blocks rotation only when every allocatable account is plan-excluded", () => {
    const excluded = account("a", {
      planType: "free",
      planEntitlementExclusion: freeExclusion,
    });
    expect(
      codexPlanEntitlementAdmissionBlock({
        ...base,
        accounts: [excluded, account("b")],
      }),
    ).toBeNull();
    expect(
      codexPlanEntitlementAdmissionBlock({
        ...base,
        accounts: [excluded, account("b", { allocatorEnabled: false })],
      })?.map((candidate) => candidate.id),
    ).toEqual(["a"]);
    // A policy pin is a sharded home, not user intent.
    expect(
      codexPlanEntitlementAdmissionBlock({
        ...base,
        accounts: [excluded, account("b")],
        pinnedCredentialId: "a",
        pinSource: "policy",
      }),
    ).toBeNull();
  });

  test("never blocks a selected credential, another model, or an upgraded plan", () => {
    const excluded = account("a", {
      planType: "free",
      planEntitlementExclusion: freeExclusion,
    });
    expect(
      codexPlanEntitlementAdmissionBlock({
        ...base,
        accounts: [excluded],
        credentialId: "a",
      }),
    ).toBeNull();
    expect(
      codexPlanEntitlementAdmissionBlock({
        ...base,
        accounts: [excluded],
        modelId: "codex/gpt-6-luna",
      }),
    ).toBeNull();
    expect(
      codexPlanEntitlementAdmissionBlock({
        ...base,
        accounts: [
          account("a", {
            planType: "pro",
            planEntitlementExclusion: freeExclusion,
          }),
        ],
      }),
    ).toBeNull();
    // An expired exclusion lets one request re-probe the account.
    expect(
      codexPlanEntitlementAdmissionBlock({
        ...base,
        accounts: [
          account("a", {
            planType: "free",
            planEntitlementExclusion: expiredFreeExclusion,
          }),
        ],
      }),
    ).toBeNull();
  });
});

describe("Codex entitlement failures outside settlement", () => {
  test("an empty 400 is never a credential failure and never surfaces the raw SDK text", () => {
    const error = transportError(400);
    expect(classifyCodexCredentialFailure(error)).toBeNull();
    expect(agentRunFailurePayload(error, { isCodexTurn: true })).toEqual({
      error:
        "The Codex backend rejected this request (HTTP 400) without an error message. " +
        "Try again, or choose another model if it keeps failing.",
      code: "codex_request_rejected",
      retryable: false,
      planType: null,
      detail: "The Codex backend answered HTTP 400 with no error body.",
    });
  });

  test("an explicit plan 403 is plan evidence, not a forbidden account", () => {
    const error = transportError(403, {
      code: "model_not_available_on_plan",
      message: "This model is not available on your current plan.",
    });
    expect(classifyCodexCredentialFailure(error)).toBeNull();
    expect(agentRunFailurePayload(error)).toMatchObject({
      code: "codex_plan_entitlement",
      retryable: false,
    });
    expect(classifyCodexCredentialFailure(transportError(403, { code: "forbidden" }))).toEqual({
      kind: "forbidden",
      cooldownSeconds: null,
    });
  });

  test("admission refusals carry their typed payload", () => {
    const payload = codexPlanEntitlementFailurePayload({
      accountLabel: "Solo",
      planType: "free",
      planChanged: false,
      modelId: model,
    });
    expect(agentRunFailurePayload(new CodexPlanEntitlementError(payload))).toEqual(payload);
  });

  test("a client-version refusal fails the turn visibly and never benches the account or model", () => {
    const versionText =
      "The 'gpt-6.1-sol' model requires a newer version of Codex. Please upgrade to the latest app or CLI and try again.";
    for (const body of [
      { type: "invalid_request_error", message: versionText },
      // Even if the backend tags it with an upgrade code, it is not about the plan.
      { type: "invalid_request_error", code: "upgrade_required", message: versionText },
    ]) {
      const error = transportError(400, body);
      // Not an account refusal: no quota, health or failover state is written.
      expect(classifyCodexCredentialFailure(error)).toBeNull();
      expect(agentRunFailurePayload(error, { isCodexTurn: true })).toEqual({
        error:
          "The Codex service needs a newer client than this Opengeni version for this model. " +
          "Choose another model for now; this one works again once Opengeni is updated.",
        code: "codex_client_version_rejected",
        retryable: false,
        detail: versionText,
      });
    }
  });
});
