import { describe, expect, test } from "bun:test";
import {
  COMPOSER_MODEL_UNAVAILABLE_MESSAGE,
  COMPOSER_PAYMENT_REQUIRED_MESSAGE,
  COMPOSER_SITE_REFUSAL_MESSAGES,
  ComposerReconciliationRequiredError,
  ComposerStateError,
  ComposerWorkspaceControlUnavailableError,
  CREDIT_EXHAUSTION_MESSAGE,
  creditExhaustionText,
  composerSubmissionErrorMessage,
  composerSubmissionCanRetry,
  isModelUnavailableSubmissionError,
  formatRelativeTime,
  humanizeFailureReason,
  isDiagnosticFailureCode,
  newConversationErrorMessage,
  presentFailure,
  isCreditExhaustion,
  stringifyPayload,
  truncate,
  tryParseJson,
} from "../src/lib/format";
import { formatClockTime } from "../src/lib/clock-time";
import { OpenGeniApiError } from "@opengeni/sdk";
import { englishMessages } from "../src/messages/en";
import { createOpenGeniText } from "../src/messages/runtime";

const englishText = createOpenGeniText();

// A refused or waiting message stays visible in the chat or composer, so no
// refusal or status line reassures that it is saved. (The admission notice's
// own copy has the same rule in its tests.)
test("no send refusal or chat status says the message is saved", () => {
  const saying = Object.entries(englishMessages).filter(
    ([key, value]) =>
      !key.startsWith("sessionAdmission.") &&
      /\b(?:your|the|their) messages?(?: and attachments)? (?:is|are|stays?) saved\b/i.test(value),
  );
  expect(saying).toEqual([]);
});

describe("failure presentation", () => {
  test("the purchase-free presentation keeps failure reasons but drops billing remedies", () => {
    const payload = Object.freeze({
      code: "provider_billing_error",
      error: "The model provider refused payment. Add a card in your provider account.",
      detail: "Open the provider's billing page.",
    });
    expect(presentFailure(englishText, payload, false)).toEqual({
      reason: "The model provider couldn’t bill this request.",
      safetyRefusal: false,
      diagnostic: false,
    });
    expect(presentFailure(englishText, payload).reason).toContain("Add a card");
  });

  test("a refused Claude reasoning replay never shows Claude's signature text", () => {
    // The transport falls back to plain history, so this failure is not
    // expected to reach a person; if it ever does, only the generic line shows.
    const error = "Claude request failed (HTTP 400)";
    const payload = {
      error,
      code: "anthropic_reasoning_replay_rejected",
      retryable: false,
      // The ae0245f3 failure detail, kept on the event for operators.
      detail:
        'invalid_request_error: messages.7.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to "drop_block".',
      requestId: "req_011CguQf5TQuNQgLey4zxpQp",
    };
    expect(presentFailure(englishText, payload)).toEqual({
      reason: error,
      safetyRefusal: false,
      diagnostic: false,
    });
  });

  test("database failures show a safe explanation without altering stored diagnostics", () => {
    for (const classification of [
      { code: "db_deadlock" },
      { code: "db_serialization_failure" },
      { code: "db_failure" },
      { sqlState: "40P01", database: { severity: "ERROR", routine: "DeadLockReport" } },
    ]) {
      const payload = Object.freeze({
        ...classification,
        error: "Failed query: INSERT INTO runtime_records VALUES ($1)",
        detail: "params: fixture-value",
        lastRetryableError: "fixture-value",
      });
      const before = JSON.stringify(payload);
      expect(presentFailure(englishText, payload)).toEqual({
        reason: "The service encountered a database error.",
        safetyRefusal: false,
        diagnostic: false,
      });
      expect(JSON.stringify(payload)).toBe(before);
    }
  });
  const refusal =
    "This request was blocked by our safety systems. Reason: Potentially unintended activity.";
  test("a coded capacity-recovery failure reads in the host's language, not server English", () => {
    const stored =
      "Automatic capacity recovery stopped after 10 resumptions returned immediately to unavailable capacity. Use Retry or send Continue after checking subscription capacity.";
    for (const code of [
      "codex_capacity_recovery_exhausted",
      "xai_capacity_recovery_exhausted",
      "claude_capacity_recovery_exhausted",
    ]) {
      const payload = {
        error: stored,
        code,
        recovery: "user_message",
        recoveryExhausted: true,
        retryable: false,
      };
      const before = JSON.stringify(payload);
      expect(presentFailure(englishText, payload).reason).toBe(
        "The connected subscription kept running out of capacity, so automatic retries stopped. Retry, or send a message to continue, once it has capacity again.",
      );
      const norwegian = createOpenGeniText({
        locale: "nb",
        messages: { "lib.format.capacityRecoveryExhausted": "Abonnementet er tomt for kapasitet." },
      });
      expect(presentFailure(norwegian, payload)).toEqual({
        reason: "Abonnementet er tomt for kapasitet.",
        safetyRefusal: false,
        diagnostic: false,
      });
      expect(JSON.stringify(payload)).toBe(before);
    }
  });
  test("exposes the actual reason in legacy exhausted-retry failures", () => {
    expect(
      presentFailure(englishText, {
        error: "Upstream unavailable. Send a message to retry.",
        lastRetryableError: refusal,
      }),
    ).toEqual({
      reason: `The model provider blocked this request. ${refusal}`,
      safetyRefusal: true,
      diagnostic: false,
    });
  });
  test("retains the exact diagnostic on new safety failures", () => {
    expect(
      presentFailure(englishText, {
        code: "provider_safety_refusal",
        error: "Automatic retries stopped.",
        detail: refusal,
      }),
    ).toEqual({
      reason: `The model provider blocked this request. ${refusal}`,
      safetyRefusal: true,
      diagnostic: false,
    });
  });
  test("keeps other underlying failures and ignores nontext details", () => {
    expect(
      presentFailure(englishText, {
        error: "Retries exhausted.",
        lastRetryableError: "Connection reset.",
      }).reason,
    ).toBe("Retries exhausted. Connection reset.");
    expect(presentFailure(englishText, { error: "Failed.", detail: { nested: true } }).reason).toBe(
      "Failed.",
    );
    expect(presentFailure(englishText, {})).toEqual({
      reason: null,
      safetyRefusal: false,
      diagnostic: false,
    });
  });
  test("marks unclassified and operator-text failures as diagnostic, never authored copy", () => {
    const operatorText =
      "This compute sandbox's agent is too old: it does not support releasing command output (capabilities.op_release).";
    const payload = Object.freeze({ error: operatorText });
    expect(presentFailure(englishText, payload)).toEqual({
      reason: operatorText,
      safetyRefusal: false,
      diagnostic: true,
    });
    for (const code of [
      "pre_claim_failure",
      "interrupted_turn_retired",
      "worker_death_redispatch_exhausted",
      "attempt_returned_exhausted",
      "sandbox_command_observation_unavailable",
      "sandbox_command_start_outcome_unknown",
      "sandbox_materialization_verification_failed",
      "invalid_sse_terminal",
    ]) {
      expect(isDiagnosticFailureCode(code)).toBe(true);
      expect(presentFailure(englishText, { code, error: operatorText }).diagnostic).toBe(true);
    }
    expect(isDiagnosticFailureCode(undefined)).toBe(true);
    expect(isDiagnosticFailureCode(" ")).toBe(true);
    // Copy the worker wrote for people stays the headline.
    for (const code of [
      "mcp_server_unavailable",
      "provider_rate_limited",
      "codex_plan_entitlement",
    ]) {
      expect(isDiagnosticFailureCode(code)).toBe(false);
      expect(presentFailure(englishText, { code, error: "Authored copy." }).diagnostic).toBe(false);
    }
    // Text the client already rewrites for people is no diagnostic either.
    expect(
      presentFailure(englishText, { error: "Error: 401 Incorrect API key provided" }),
    ).toMatchObject({ diagnostic: false });
  });
});

describe("formatClockTime", () => {
  test("formats date + time and rejects invalid input", () => {
    expect(formatClockTime(englishText, "not-a-date")).toBe("");
    const formatted = formatClockTime(englishText, "2026-07-15T08:04:00");
    expect(formatted.toLowerCase()).toMatch(/jul/);
    expect(formatted).toMatch(/15/);
    expect(formatted).toMatch(/\d/);
  });
});

describe("formatRelativeTime", () => {
  const now = new Date("2026-06-12T12:00:00Z");

  test("scales from now to days on the shared rule, then shows the date", () => {
    expect(formatRelativeTime(englishText, "2026-06-12T11:59:55Z", now)).toBe("now");
    // Under a minute is "now", never seconds.
    expect(formatRelativeTime(englishText, "2026-06-12T11:59:01Z", now)).toBe("now");
    expect(formatRelativeTime(englishText, "2026-06-12T11:59:00Z", now)).toBe("1m");
    expect(formatRelativeTime(englishText, "2026-06-12T11:53:00Z", now)).toBe("7m");
    expect(formatRelativeTime(englishText, "2026-06-12T11:00:01Z", now)).toBe("59m");
    expect(formatRelativeTime(englishText, "2026-06-12T09:00:00Z", now)).toBe("3h");
    expect(formatRelativeTime(englishText, "2026-06-11T12:00:01Z", now)).toBe("23h");
    expect(formatRelativeTime(englishText, "2026-06-10T12:00:00Z", now)).toBe("2d");
    // Local noon six and seven calendar days back.
    const localNoon = new Date(2026, 5, 12, 12, 0);
    expect(formatRelativeTime(englishText, new Date(2026, 5, 6, 9).toISOString(), localNoon)).toBe(
      "6d",
    );
    expect(formatRelativeTime(englishText, new Date(2026, 5, 5, 20).toISOString(), localNoon)).toBe(
      "5\u00a0Jun",
    );
    expect(formatRelativeTime(englishText, new Date(2025, 10, 3, 9).toISOString(), localNoon)).toBe(
      "3\u00a0Nov 2025",
    );
  });

  test("handles invalid and future timestamps gracefully", () => {
    expect(formatRelativeTime(englishText, "not-a-date", now)).toBe("");
    expect(formatRelativeTime(englishText, "2026-06-12T12:30:00Z", now)).toBe("now");
  });
});

describe("truncate", () => {
  test("collapses whitespace and appends an ellipsis", () => {
    expect(truncate("deploy   the\nstaging cluster", 100)).toBe("deploy the staging cluster");
    expect(truncate("abcdefghij", 5)).toBe("abcd…");
  });
});

describe("stringifyPayload", () => {
  test("pretty-prints objects and embedded json strings, passes plain text through", () => {
    expect(stringifyPayload({ a: 1 })).toBe('{\n  "a": 1\n}');
    expect(stringifyPayload('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(stringifyPayload("plain output")).toBe("plain output");
    expect(stringifyPayload(null)).toBe("");
  });
});

describe("tryParseJson", () => {
  test("parses json and returns undefined otherwise", () => {
    expect(tryParseJson('{"x":1}')).toEqual({ x: 1 });
    expect(tryParseJson("[1,2]")).toEqual([1, 2]);
    expect(tryParseJson("nope")).toBeUndefined();
    expect(tryParseJson("{broken")).toBeUndefined();
  });
});

describe("isCreditExhaustion", () => {
  test("matches the engine error text, bare and wrapped, case-insensitively", () => {
    expect(isCreditExhaustion("insufficient workspace credits")).toBe(true);
    expect(isCreditExhaustion("Activity task failed: insufficient workspace credits")).toBe(true);
    expect(isCreditExhaustion("insufficient Opengeni credits")).toBe(true);
    expect(isCreditExhaustion("Activity task failed: insufficient Opengeni credits")).toBe(true);
    expect(isCreditExhaustion("INSUFFICIENT OPENGENI CREDITS")).toBe(true);
    expect(
      isCreditExhaustion({ error: "Activity task failed: insufficient Opengeni credits" }),
    ).toBe(true);
    expect(isCreditExhaustion({ detail: "insufficient Opengeni credits" })).toBe(true);
  });

  test("matches the refusal of an own-key turn that has no paid credit", () => {
    expect(isCreditExhaustion("Add credits to use your own key.")).toBe(true);
    expect(
      isCreditExhaustion({ error: "Activity task failed: Upgrade to Pro to use your own key." }),
    ).toBe(true);
  });

  test("matches the refusal of an API turn that has no credits", () => {
    expect(isCreditExhaustion("API usage uses credits, not your plan credit.")).toBe(true);
    expect(
      isCreditExhaustion({
        error: "Activity task failed: API usage uses credits, not your plan credit.",
      }),
    ).toBe(true);
  });

  test("matches the budget_exhausted segment limit on its own", () => {
    expect(isCreditExhaustion({ segmentLimit: "budget_exhausted" })).toBe(true);
    expect(
      isCreditExhaustion({
        detail: "insufficient Opengeni credits",
        segmentLimit: "budget_exhausted",
      }),
    ).toBe(true);
  });

  test("rejects unrelated failures and limits", () => {
    expect(isCreditExhaustion("insufficient_quota")).toBe(false);
    expect(isCreditExhaustion({ error: "connection reset by peer" })).toBe(false);
    expect(isCreditExhaustion({ segmentLimit: "max_turns" })).toBe(false);
    expect(isCreditExhaustion({ error: null, detail: null, segmentLimit: null })).toBe(false);
  });

  test("own-key and API refusals are credit stops with their own sentences", () => {
    const ownKey = "Activity task failed: Add credits to use your own key.";
    const api = "API usage uses credits, not your plan credit.";
    expect(isCreditExhaustion(ownKey)).toBe(true);
    expect(isCreditExhaustion({ detail: api })).toBe(true);
    expect(humanizeFailureReason(englishText, ownKey)).toBe(
      "Add credits to use your own key. The conversation is preserved.",
    );
    expect(humanizeFailureReason(englishText, api)).toBe(
      "API usage uses credits, not your plan credit. Add credits to continue. The conversation is preserved.",
    );
    expect(creditExhaustionText(englishText, null, ownKey)).toBe(
      "Add credits to use your own key. The conversation is preserved.",
    );
    expect(creditExhaustionText(englishText, "insufficient workspace credits")).toBe(
      CREDIT_EXHAUSTION_MESSAGE(englishText),
    );
    const upgrade = "Activity task failed: Upgrade to Pro to use your own key.";
    expect(isCreditExhaustion(upgrade)).toBe(true);
    expect(humanizeFailureReason(englishText, upgrade)).toBe(
      "Upgrade to Pro to use your own key. The conversation is preserved.",
    );
  });
});

describe("composer own-key and API refusals", () => {
  const refusal = (message: string, details: Record<string, unknown>) =>
    new OpenGeniApiError(
      402,
      JSON.stringify({
        error: { status: 402, code: "payment_required", message, retryable: false, details },
      }),
    );

  test("name their one fix instead of suggesting another model", () => {
    expect(
      composerSubmissionErrorMessage(
        englishText,
        refusal("Add credits to use your own key.", {
          code: "byok_paid_credit_required",
          action: { type: "add_credits", href: "/billing" },
        }),
      ),
    ).toBe("Add credits to use your own key.");
    expect(
      composerSubmissionErrorMessage(
        englishText,
        refusal("Upgrade to Pro to use your own key.", {
          code: "byok_paid_credit_required",
          action: { type: "upgrade_plan", href: "/billing" },
        }),
      ),
    ).toBe("Upgrade to Pro to use your own key.");
    expect(
      composerSubmissionErrorMessage(
        englishText,
        refusal("Upgrade to Pro to use your own subscription.", {
          code: "subscription_plan_required",
          action: { type: "upgrade_plan", href: "/billing" },
        }),
      ),
    ).toBe("Upgrade to Pro to use your own subscription.");
    const api = composerSubmissionErrorMessage(
      englishText,
      refusal("API usage uses credits, not your plan credit.", {
        code: "api_credits_required",
        action: { type: "add_credits", href: "/billing" },
      }),
    );
    expect(api).toBe("API usage uses credits, not your plan credit. Add credits to continue.");
    expect(api).not.toContain("another model");
  });

  test("tell a member who can't buy credits to ask an organization owner", () => {
    const member = (message: string, details: Record<string, unknown>) =>
      composerSubmissionErrorMessage(englishText, refusal(message, details), false);
    expect(
      member("Add credits to use your own key.", {
        code: "byok_paid_credit_required",
        action: { type: "add_credits", href: "/billing" },
      }),
    ).toBe("Ask an organization owner to add credits to use your own key.");
    expect(
      member("Upgrade to Pro to use your own key.", {
        code: "byok_paid_credit_required",
        action: { type: "upgrade_plan", href: "/billing" },
      }),
    ).toBe("Ask an organization owner to upgrade to Pro to use your own key.");
    expect(
      member("Upgrade to Pro to use your own subscription.", {
        code: "subscription_plan_required",
        action: { type: "upgrade_plan", href: "/billing" },
      }),
    ).toBe("Ask an organization owner to upgrade to Pro to use your own subscription.");
    expect(
      member("API usage uses credits, not your plan credit.", {
        code: "api_credits_required",
        action: { type: "add_credits", href: "/billing" },
      }),
    ).toBe(
      "API usage uses credits, not your plan credit. Ask an organization owner to add credits.",
    );
  });
});

describe("composerSubmissionErrorMessage", () => {
  test("explains managed-credit admission and preserves typed API identity", () => {
    const error = new OpenGeniApiError(
      402,
      JSON.stringify({
        error: {
          status: 402,
          code: "payment_required",
          message: "insufficient Opengeni credits",
          retryable: false,
        },
      }),
    );

    expect(error.code).toBe("payment_required");
    expect(composerSubmissionErrorMessage(englishText, error)).toBe(
      COMPOSER_PAYMENT_REQUIRED_MESSAGE(englishText),
    );
    expect(composerSubmissionCanRetry(error)).toBe(false);
    expect(COMPOSER_PAYMENT_REQUIRED_MESSAGE(englishText)).not.toContain("free");
    expect(COMPOSER_PAYMENT_REQUIRED_MESSAGE(englishText)).not.toContain("Codex");
  });

  test("the credit sentences stay true with no credit at all and with credit for other models", () => {
    // The app's credit notice beside them says which of the two applies.
    for (const sentence of [
      COMPOSER_PAYMENT_REQUIRED_MESSAGE(englishText),
      CREDIT_EXHAUSTION_MESSAGE(englishText),
    ]) {
      expect(sentence).toStartWith("There aren't enough credits for this model.");
      expect(sentence).toContain("Add credits, or choose another model.");
      expect(sentence).not.toContain("they cover");
      expect(sentence).not.toContain("remaining");
    }
  });

  test("a published Site's assistant refusals read plainly; only busy is retryable", () => {
    const refusal = (status: number, code: string) =>
      new OpenGeniApiError(
        status,
        JSON.stringify({
          error: {
            status,
            code: status === 429 ? "rate_limited" : "forbidden",
            message: "Internal wording",
            retryable: status === 429,
            requestId: "req-site",
            details: { code },
          },
        }),
        { mutation: true },
      );
    for (const [status, code, retry] of [
      [403, "not_available_for_viewer", false],
      [402, "site_budget_exhausted", false],
      [429, "site_budget_busy", true],
      [503, "site_platform_brake_engaged", false],
    ] as const) {
      const error = refusal(status, code);
      expect({ code, message: composerSubmissionErrorMessage(englishText, error) }).toEqual({
        code,
        message: COMPOSER_SITE_REFUSAL_MESSAGES(englishText)[code]!,
      });
      expect({ code, retry: composerSubmissionCanRetry(error) }).toEqual({ code, retry });
    }
  });

  test("a model removed from the catalog asks for another model instead of a retry", () => {
    const error = new OpenGeniApiError(
      422,
      JSON.stringify({
        error: {
          status: 422,
          code: "validation_failed",
          message: "model is not available: openrouter/vendor/retired-model:free",
          retryable: false,
          requestId: "req-model-unavailable",
          details: { code: "model_unavailable", modelId: "openrouter/vendor/retired-model:free" },
        },
      }),
      { mutation: true },
    );
    expect(error.details).toEqual({
      code: "model_unavailable",
      modelId: "openrouter/vendor/retired-model:free",
    });
    expect(isModelUnavailableSubmissionError(error)).toBe(true);
    expect(composerSubmissionErrorMessage(englishText, error)).toBe(
      COMPOSER_MODEL_UNAVAILABLE_MESSAGE,
    );
    expect(composerSubmissionErrorMessage(englishText, error)).not.toMatch(
      /422|Reference|retired-model/,
    );
    expect(composerSubmissionCanRetry(error)).toBe(false);

    // Only the stored text survives a reload, and older APIs omit the detail code.
    for (const text of [
      COMPOSER_MODEL_UNAVAILABLE_MESSAGE,
      // The earlier wording, from before the line stopped saying the message is saved.
      "This chat's model is no longer available. Choose another model to continue. Your message is saved.",
      "Opengeni API 422: model is not available: gpt-old Reference: abc.",
    ]) {
      expect(composerSubmissionErrorMessage(englishText, new Error(text))).toBe(
        COMPOSER_MODEL_UNAVAILABLE_MESSAGE,
      );
      expect(composerSubmissionCanRetry(new Error(text))).toBe(false);
    }

    // Other validation failures keep their text and stay retryable.
    const other = new OpenGeniApiError(
      422,
      JSON.stringify({
        error: {
          status: 422,
          code: "validation_failed",
          message: "text too long",
          retryable: false,
        },
      }),
    );
    expect(isModelUnavailableSubmissionError(other)).toBe(false);
    expect(composerSubmissionCanRetry(other)).toBe(true);
  });

  test("keeps unrelated submission diagnostics out of default UI copy", () => {
    expect(composerSubmissionErrorMessage(englishText, new Error("network unavailable"))).toBe(
      "The request could not be completed.",
    );
    expect(composerSubmissionCanRetry(new Error("network unavailable"))).toBe(true);
  });

  test("a follow-up refused for a repository that lost GitHub access names it and keeps Retry", () => {
    const refusal = (repositories?: unknown) =>
      new OpenGeniApiError(
        422,
        JSON.stringify({
          error: {
            status: 422,
            code: "validation_failed",
            message:
              "GitHub App repository resources must be authorized for a GitHub App installation linked to this workspace",
            retryable: false,
            outcomeUnknown: false,
            details: {
              code: "github_repository_unavailable",
              ...(repositories === undefined ? {} : { repositories }),
            },
          },
        }),
      );
    const generic = "The request could not be accepted. Check your input and try again.";
    const one = composerSubmissionErrorMessage(englishText, refusal(["benyhh/grocery-bot"]));
    expect(one).toBe(
      "benyhh/grocery-bot is no longer available to this workspace. Remove the repository from this chat, or restore its GitHub access, then retry.",
    );
    expect(
      composerSubmissionErrorMessage(
        englishText,
        refusal(["acme/a", "acme/b", "acme/c", "acme/d"]),
      ),
    ).toBe(
      "These repositories are no longer available to this workspace: acme/a, acme/b, acme/c, …. Remove them from this chat, or restore their GitHub access, then retry.",
    );
    expect(composerSubmissionErrorMessage(englishText, refusal())).toBe(
      "A repository in this chat is no longer available to this workspace. Remove it from this chat, or restore its GitHub access, then retry.",
    );
    expect(one).not.toBe(generic);
    // Removing the repository or restoring its access makes the same Send succeed.
    expect(composerSubmissionCanRetry(refusal(["benyhh/grocery-bot"]))).toBe(true);
  });

  test("a follow-up 422 the server explains shows the server's reason, not 'check your input'", () => {
    const explained = new OpenGeniApiError(
      422,
      JSON.stringify({
        error: {
          status: 422,
          code: "validation_failed",
          message: "composer draft resources must be included in the accepted resource set",
          retryable: false,
          outcomeUnknown: false,
        },
      }),
    );
    expect(composerSubmissionErrorMessage(englishText, explained)).toBe(
      "Composer draft resources must be included in the accepted resource set.",
    );
    const bare = new OpenGeniApiError(400, "");
    expect(composerSubmissionErrorMessage(englishText, bare)).toBe(
      "The request could not be accepted. Check your input and try again.",
    );
  });

  test("a refused new chat says the refusal's own reason; typed and uncertain failures keep theirs", () => {
    const host = (status: number, error: string, options: { outcomeUnknown?: boolean } = {}) =>
      new OpenGeniApiError(
        status,
        JSON.stringify({ error, code: "BAD_REQUEST", details: { field: "latencyMode" } }),
        { outcomeUnknown: false, ...options },
      );
    // A host endpoint's `{ error: "sentence" }` refusal of the input or state.
    for (const status of [400, 409, 422]) {
      expect(
        newConversationErrorMessage(
          englishText,
          host(status, "the chosen speed is not available for this model"),
        ),
      ).toBe("The chosen speed is not available for this model.");
    }
    // Opengeni's own create refusal body.
    expect(
      newConversationErrorMessage(
        englishText,
        new OpenGeniApiError(
          409,
          JSON.stringify({
            code: "SESSION_CREATE_REJECTED",
            message: "The chosen connection is no longer selectable",
          }),
          { outcomeUnknown: false },
        ),
      ),
    ).toBe("The chosen connection is no longer selectable.");
    // Typed refusals keep their worded copy.
    expect(
      newConversationErrorMessage(
        englishText,
        new OpenGeniApiError(
          422,
          JSON.stringify({
            code: "SESSION_CREATE_REJECTED",
            message: "latency mode ultrafast is not supported",
            details: { code: "UNSUPPORTED_LATENCY_MODE" },
          }),
          { outcomeUnknown: false },
        ),
      ),
    ).toBe("This model can't run at the selected speed. Choose another speed.");
    // A new chat whose machine is offline names the machine, never its id.
    const machineOffline = (details: Record<string, unknown>) =>
      new OpenGeniApiError(
        422,
        JSON.stringify({
          code: "SESSION_CREATE_REJECTED",
          message: "build-box is offline. Reconnect it or choose another machine.",
          details: { code: "machine_offline", ...details },
        }),
        { outcomeUnknown: false },
      );
    expect(
      newConversationErrorMessage(
        englishText,
        machineOffline({
          sandboxId: "00000000-0000-4000-8000-000000000001",
          machineName: "build-box",
        }),
      ),
    ).toBe("build-box is offline. Reconnect it, or choose another place to run this chat.");
    expect(newConversationErrorMessage(englishText, machineOffline({}))).toBe(
      "The machine this chat runs on is offline. Reconnect it, or choose another place to run this chat.",
    );
    // A bare marker is not a reason; the status copy stays.
    expect(newConversationErrorMessage(englishText, host(400, "invalid_request"))).toBe(
      "The request could not be accepted. Check your input and try again.",
    );
    // Permission, missing-item and sign-in refusals keep their neutral copy.
    expect(newConversationErrorMessage(englishText, host(401, "Your sign-in expired"))).toBe(
      "Sign in to continue.",
    );
    expect(
      newConversationErrorMessage(englishText, host(403, "Opengeni denied sessions:create")),
    ).toBe("You don’t have permission to do that.");
    // A known rule is not a missing permission: the server's sentence stays.
    expect(
      newConversationErrorMessage(
        englishText,
        new OpenGeniApiError(
          403,
          JSON.stringify({
            error: {
              code: "forbidden",
              message: "Personal workspaces are off",
              details: { code: "personal_workspaces_off" },
            },
          }),
          { outcomeUnknown: false },
        ),
      ),
    ).toBe(
      "Personal workspaces are turned off in this organization. Start new chats and schedules in a shared workspace.",
    );
    expect(newConversationErrorMessage(englishText, host(404, "Opengeni route missing"))).toBe(
      "The requested item is unavailable.",
    );
    // Typed SDK copy at an explained status is not replaced by the body's text.
    expect(
      newConversationErrorMessage(
        englishText,
        new OpenGeniApiError(
          409,
          JSON.stringify({ code: "OPENGENI_SETUP_REQUIRED", message: "tenancy row missing" }),
          { outcomeUnknown: false },
        ),
      ),
    ).toBe("Private conversations are unavailable. Ask an administrator to enable them.");
    // Uncertain outcomes keep the plain copy that goes with Retry.
    expect(
      newConversationErrorMessage(
        englishText,
        host(400, "the chosen speed is not available", { outcomeUnknown: true }),
      ),
    ).toBe("Couldn't confirm it was sent.");
    expect(newConversationErrorMessage(englishText, new TypeError("Failed to fetch"))).toBe(
      "The request could not be completed.",
    );
  });

  test("uncertain delivery takes precedence over model-unavailable details", () => {
    const error = new OpenGeniApiError(
      422,
      JSON.stringify({
        error: {
          code: "validation_failed",
          message: "model is not available: retired-model",
          details: { code: "model_unavailable" },
        },
      }),
      { outcomeUnknown: true, correlationId: "uncertain-model" },
    );
    expect(error.details).toEqual({ code: "model_unavailable" });
    expect(composerSubmissionErrorMessage(englishText, error)).toContain(
      "Check its status before retrying",
    );
    expect(composerSubmissionErrorMessage(englishText, error)).toContain(
      "Reference: uncertain-model.",
    );
    // A new chat says it in the same plain words as a message in a chat.
    expect(newConversationErrorMessage(englishText, error)).toBe(
      "Couldn't confirm it was sent. Reference: uncertain-model.",
    );
    expect(composerSubmissionErrorMessage(englishText, error)).not.toContain(
      "Choose another model",
    );
  });

  test("preserves composer-owned validation and safe reconciliation guidance", () => {
    expect(
      composerSubmissionErrorMessage(
        englishText,
        new ComposerStateError("Wait for the current message to finish sending."),
      ),
    ).toContain("Wait for the current message");
    expect(
      composerSubmissionErrorMessage(englishText, new ComposerReconciliationRequiredError()),
    ).toContain("cannot safely retry");
    expect(
      composerSubmissionErrorMessage(englishText, new ComposerReconciliationRequiredError()),
    ).toContain("reconcile the session");
    expect(new ComposerReconciliationRequiredError().message).toContain("Opengeni");
    expect(
      composerSubmissionErrorMessage(englishText, new ComposerWorkspaceControlUnavailableError()),
    ).toContain("Ask your administrator");
    expect(new ComposerWorkspaceControlUnavailableError().message).toContain(
      "setWorkspaceInferenceState",
    );
  });

  test("recognizes retained legacy credit errors without their API object", () => {
    const legacy = new Error("Opengeni API 402: insufficient Opengeni credits");
    expect(composerSubmissionErrorMessage(englishText, legacy)).toBe(
      COMPOSER_PAYMENT_REQUIRED_MESSAGE(englishText),
    );
    expect(composerSubmissionCanRetry(legacy)).toBe(false);
  });

  test("allowance refusals require an admin change, but transient throttles remain retryable", () => {
    const allowance = new OpenGeniApiError(402, "", {
      code: "allowance_exhausted",
      retryable: false,
      outcomeUnknown: false,
      displayMessage: "Member allowance exhausted",
    });
    expect(composerSubmissionCanRetry(allowance)).toBe(false);
    expect(composerSubmissionErrorMessage(englishText, allowance)).toContain("workspace admin");
    expect(composerSubmissionCanRetry(new OpenGeniApiError(429, "rate limited"))).toBe(true);
    expect(composerSubmissionCanRetry(new OpenGeniApiError(503, "unavailable"))).toBe(true);
  });
});

describe("humanizeFailureReason", () => {
  test("maps credit exhaustion to the canonical sentence", () => {
    expect(humanizeFailureReason(englishText, "insufficient Opengeni credits")).toBe(
      CREDIT_EXHAUSTION_MESSAGE(englishText),
    );
    expect(
      humanizeFailureReason(englishText, "Activity task failed: insufficient Opengeni credits"),
    ).toBe(CREDIT_EXHAUSTION_MESSAGE(englishText));
  });

  test("keeps auth/quota mappings and passes other reasons through", () => {
    expect(humanizeFailureReason(englishText, "Incorrect API key provided")).toContain(
      "engine credentials",
    );
    expect(humanizeFailureReason(englishText, "insufficient_quota")).toContain("provider quota");
    expect(humanizeFailureReason(englishText, "something else broke")).toBe("something else broke");
    expect(humanizeFailureReason(englishText, null)).toBeNull();
  });

  test("a turn refused for a retired or removed model names the fix", () => {
    for (const reason of [
      "Turn execution policy model is retired from new selection",
      "Turn execution policy model is not present in the configured catalog",
    ]) {
      expect(humanizeFailureReason(englishText, reason)).toBe(
        englishText("lib.format.modelUnavailable"),
      );
    }
  });
});
