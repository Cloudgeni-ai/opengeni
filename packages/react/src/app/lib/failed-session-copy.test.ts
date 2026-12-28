import { expect, test } from "bun:test";
import { machineAccessNeededMessage } from "@opengeni/contracts/machine-access";
import {
  chatComposerPlaceholder,
  detailBeyondHeadline,
  failedSessionCopy,
  failureFallbackReason,
} from "./failed-session-copy";

const summary = { failedAt: null, consecutiveRecoveryCount: null };
test("Details never repeats the headline it sits under", () => {
  expect(detailBeyondHeadline("Machine access needed.", " Machine  access needed.\n")).toBe(
    undefined,
  );
  expect(detailBeyondHeadline("This model isn’t available.", "HTTP 404 model_not_found")).toBe(
    "HTTP 404 model_not_found",
  );
  expect(detailBeyondHeadline("Anything", undefined)).toBe(undefined);
});
test("only explicit model availability evidence suggests another model", () => {
  for (const reason of [
    "The model is not supported with this account.",
    "The model `example` is not available.",
    "The 'example' model does not exist.",
    "Fixture model unavailable before execution",
  ]) {
    expect(failedSessionCopy({ ...summary, reason }, false, false, true)).toEqual({
      reason: "This model isn’t available. Choose another below.",
      unavailableModel: true,
      detail: reason,
    });
  }
  for (const reason of [
    "The model connection is unavailable.",
    "The model service is not available.",
    "Connection failed.",
    "An unknown response was received.",
  ]) {
    expect(failedSessionCopy({ ...summary, reason })).toEqual({
      reason: "The session stopped unexpectedly.",
      unavailableModel: false,
      detail: reason,
    });
  }
});
test("unusable picker does not receive unavailable-model guidance", () => {
  expect(failedSessionCopy({ ...summary, reason: "The model is not supported." }).reason).toBe(
    "This model isn’t available.",
  );
});
test("the model_unavailable code, not its wording, names an unavailable model", () => {
  for (const reason of [
    "This model connection is no longer available",
    "This model connection changed; reconnect and select its model",
    "Turn execution policy model is no longer configured",
  ]) {
    const failure = {
      ...summary,
      reason,
      recordedDetail: reason,
      failureCode: "model_unavailable",
    };
    expect(failedSessionCopy(failure, false, false, true)).toEqual({
      reason: "This model isn’t available. Choose another below.",
      unavailableModel: true,
      detail: reason,
    });
    expect(failedSessionCopy(failure, false, true, true)).toEqual({
      reason: "The previous model isn’t available.",
      unavailableModel: true,
      detail: reason,
    });
    // Uncoded, the same connection wording keeps today's behaviour.
    expect(failedSessionCopy({ ...summary, reason }, false, false, true).unavailableModel).toBe(
      false,
    );
  }
});
test("unknown errors have a plain headline and complete recorded details", () => {
  const recorded = "Connection interrupted. ".repeat(100);
  const result = failedSessionCopy({ ...summary, reason: recorded });
  expect(result.reason.length).toBeLessThanOrEqual(160);
  expect(result.detail).toBe(recorded);
  expect(failedSessionCopy({ ...summary, reason: null }).reason).toBe(
    "The session stopped unexpectedly.",
  );
});
test("a provider stream that failed mid-response shows its copy, or what its provider text proves", () => {
  const reason = "The model provider ended its response with an error.";
  const providerText = "The model failed to generate a complete response.";
  expect(
    failedSessionCopy({
      ...summary,
      reason,
      recordedDetail: providerText,
      failureCode: "provider_stream_failed",
    }),
  ).toEqual({ reason, unavailableModel: false, detail: providerText });
  // The provider's own text is still classified, as it was before the code.
  const quota = failedSessionCopy({
    ...summary,
    reason,
    recordedDetail: "You exceeded your current quota, please check your plan.",
    failureCode: "provider_stream_failed",
  });
  expect(quota.reason).not.toBe(reason);
  expect(quota.detail).toBe("You exceeded your current quota, please check your plan.");
});

const openAiKey =
  "401 Incorrect API key provided: sk-proj-****abcd. You can find your API key at https://platform.openai.com/account/api-keys.";
const openRouterCredits =
  "402 This request requires more credits, or fewer max_tokens. You requested up to 32000 tokens, but can only afford 1200. To increase, visit https://openrouter.ai/settings/credits and upgrade to a paid account";
const orgVerification =
  "400 Your organization must be verified to use the model `gpt-image-1`. Please go to: https://platform.openai.com/settings/organization/general and click on Verify Organization.";

test("known provider failures get plain copy with the exact recorded text as detail", () => {
  const credentials = failedSessionCopy({
    ...summary,
    reason:
      "The model provider rejected this deployment's engine credentials. Sending messages won't help until the deployment's engine configuration is fixed.",
    recordedDetail: openAiKey,
  });
  expect(credentials).toEqual({
    reason: "The model provider rejected the credentials for this model.",
    unavailableModel: false,
    retryUnhelpful: true,
    detail: openAiKey,
  });
  expect(
    failedSessionCopy(
      { ...summary, reason: openAiKey, recordedDetail: openAiKey },
      false,
      false,
      true,
    ).reason,
  ).toBe("The model provider rejected the credentials for this model. Choose another model below.");
  expect(
    failedSessionCopy(
      { ...summary, reason: openAiKey, recordedDetail: openAiKey },
      false,
      true,
      true,
    ).reason,
  ).toBe("The model provider rejected the credentials for this model.");

  // Billing, access and limits can clear (a top-up, verification, a reset), so
  // they keep Retry and only point at the model picker.
  for (const [recorded, reason] of [
    [openRouterCredits, "The model provider account for this model is out of credits."],
    [orgVerification, "The model provider denied access to this model."],
  ] as const) {
    const copy = failedSessionCopy({ ...summary, reason: recorded, recordedDetail: recorded });
    expect(copy).toEqual({
      reason,
      unavailableModel: false,
      retryUnhelpful: false,
      detail: recorded,
    });
    expect(
      failedSessionCopy(
        { ...summary, reason: recorded, recordedDetail: recorded },
        false,
        false,
        true,
      ).reason,
    ).toBe(`${reason} Choose another model below.`);
  }
});

test("encrypted reasoning another model or account left in the chat points at the model picker", () => {
  // Recorded in production when a chat moved from a Codex subscription to Azure OpenAI.
  const azure =
    "400 The encrypted content gAAA...aiQ= could not be verified. Reason: Encrypted content could not be decrypted or parsed.";
  const openAi =
    "400 Could not decrypt the provided encrypted_content. Ensure the value is the unmodified encrypted_content from a previous response.";
  for (const recorded of [
    azure,
    openAi,
    "400 Failed to parse encrypted_content.",
    "400 The reasoning artifact could not be decrypted.",
    "400 {'code': 'invalid_encrypted_content'}",
  ]) {
    // Retry stays: the worker resends the reasoning as readable text where it can.
    expect(failedSessionCopy({ ...summary, reason: recorded }, false, false, true)).toEqual({
      reason: "This model can’t read earlier reasoning in this chat. Choose another model below.",
      unavailableModel: false,
      retryUnhelpful: false,
      detail: recorded,
    });
  }
  // Once another model is selected, the headline stands alone.
  expect(failedSessionCopy({ ...summary, reason: azure }, false, true, true).reason).toBe(
    "This model can’t read earlier reasoning in this chat.",
  );
  // Request-shape errors that only mention the field, other statuses, and
  // coded failures keep their own copy.
  for (const failure of [
    { reason: "400 Unsupported parameter: encrypted_content could not be parsed." },
    { reason: "400 Unknown parameter: 'include[0]' (reasoning.encrypted_content)." },
    { reason: "500 encrypted_content decryption failed upstream." },
    { reason: "400 Encrypted content could not be decrypted.", failureCode: "codex_unavailable" },
  ])
    expect(failedSessionCopy({ ...summary, ...failure }).reason).not.toContain("earlier reasoning");
  expect(
    failedSessionCopy({
      ...summary,
      reason: "400 Encrypted content could not be decrypted.",
      failureCode: "provider_unavailable",
    }).reason,
  ).toBe("This model is temporarily unavailable. Try again in a few minutes.");
});

test("a bare HTTP status classifies only 401, 402, 403 and 429", () => {
  expect(failedSessionCopy({ ...summary, reason: "403 Forbidden" })).toMatchObject({
    reason: "The model provider denied access to this model.",
    retryUnhelpful: false,
  });
  expect(failedSessionCopy({ ...summary, reason: "429 Too Many Requests" }).reason).toBe(
    "This model is throttled due to high demand. Try again in a few minutes.",
  );
  // Other statuses say nothing about the cause: keep the evidence in Details.
  for (const reason of [
    "400 Invalid 'input[12].name': string too long. See https://platform.openai.com/docs",
    "404 Not Found",
    "409 Conflict: the resource changed",
    "413 Payload Too Large",
  ]) {
    expect(failedSessionCopy({ ...summary, reason, recordedDetail: reason })).toEqual({
      reason: "The session stopped unexpectedly.",
      unavailableModel: false,
      detail: reason,
    });
  }
});

test("provider rate limits separate daily limits and quota from transient throttling", () => {
  const coded = (detail: string) => ({
    ...summary,
    reason: `Model provider rate limit hit. Try again in a minute or lower the reasoning effort. ${detail}`,
    recordedDetail: `Model provider rate limit hit. Try again in a minute or lower the reasoning effort.\n${detail}`,
    failureCode: "provider_rate_limited",
  });
  expect(
    failedSessionCopy(
      coded("429 Rate limit exceeded: free-models-per-day. Add 10 credits to unlock more."),
    ),
  ).toMatchObject({ reason: "This model's daily limit has been reached.", retryUnhelpful: false });
  // Quota and 402 billing are the same "no budget" state: both keep Retry.
  expect(
    failedSessionCopy(coded("429 You exceeded your current quota, please check your plan.")),
  ).toMatchObject({
    reason: "The model provider's usage quota for this model is used up.",
    retryUnhelpful: false,
  });
  expect(failedSessionCopy(coded("429 Too Many Requests"))).toMatchObject({
    reason: "This model is throttled due to high demand. Try again in a few minutes.",
    retryUnhelpful: false,
  });
});

test("temporary model capacity failures offer the existing model picker, without promising a reset", () => {
  for (const [failureCode, message, chooseMessage] of [
    [
      "provider_rate_limited",
      "This model is throttled due to high demand. Try again in a few minutes.",
      "This model is throttled due to high demand. Select a different model, or try again in a few minutes.",
    ],
    [
      "provider_unavailable",
      "This model is temporarily unavailable. Try again in a few minutes.",
      "This model is temporarily unavailable. Select a different model, or try again in a few minutes.",
    ],
  ] as const) {
    const failure = { ...summary, reason: "Temporary provider failure", failureCode };
    expect(failedSessionCopy(failure, false, false, true).reason).toBe(chooseMessage);
    expect(failedSessionCopy(failure, false, true, true).reason).toBe(message);
    expect(failedSessionCopy(failure, false, false, false).reason).toBe(message);
    expect(failedSessionCopy(failure, true, false, true).reason).toBe(
      "This workspace is out of Opengeni credits.",
    );
  }
});

test("typed quota scope stays authoritative over a recorded rate-limit recovery streak", () => {
  const failure = {
    ...summary,
    reason: "Automatic recovery stopped",
    failureCode: "provider_rate_limited",
    consecutiveRecoveryCount: 5,
    quotaScope: "daily",
    recordedDetail: "429 temporary rate limit",
  };
  expect(failedSessionCopy(failure, false, false, true).reason).toBe(
    "This model's daily limit has been reached. Choose another model below.",
  );
  expect(failedSessionCopy({ ...failure, quotaScope: "credits" }).reason).toBe(
    "The model provider account for this model is out of credits.",
  );
});

test("an exhausted provider quota is terminal copy that points at the model picker", () => {
  // The worker's turn.failed payload: authored copy in `error`, provider text in `detail`.
  const exhausted = (error: string, detail: string, quotaScope: string) => ({
    ...summary,
    reason: `${error} ${detail}`,
    recordedDetail: `${error}\n${detail}`,
    failureCode: "provider_quota_exhausted",
    quotaScope,
  });
  const daily = exhausted(
    "This model's daily limit at the model provider has been reached, so automatic retries stopped. Choose another model, or try again after the limit resets.",
    "429 Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day",
    "daily",
  );
  expect(failedSessionCopy(daily, false, false, true)).toEqual({
    reason: "This model's daily limit has been reached. Choose another model below.",
    unavailableModel: false,
    retryUnhelpful: false,
    detail: daily.recordedDetail,
    dailyLimit: true,
  });
  // Once another model is chosen the hint is dropped; Retry stays available.
  expect(failedSessionCopy(daily, false, true, true)).toMatchObject({
    reason: "This model's daily limit has been reached.",
    retryUnhelpful: false,
  });

  const monthly = exhausted(
    "This model's monthly limit at the model provider has been reached, so automatic retries stopped. Choose another model, or try again after the limit resets.",
    "429 Quota exceeded: requests per month limit reached for this API key.",
    "monthly",
  );
  expect(failedSessionCopy(monthly, false, false, true).reason).toBe(
    "This model's monthly limit has been reached. Choose another model below.",
  );
  // Only a daily allowance lets the banner name the deployment's free model.
  expect(failedSessionCopy(monthly, false, false, true).dailyLimit).toBeUndefined();
  expect(failedSessionCopy(daily, true, false, true).dailyLimit).toBeUndefined();

  const credits = exhausted(
    "The model provider account for this model is out of credits, so automatic retries stopped. Choose another model, or add credits with the provider and try again.",
    "429 Your team has either used all available credits or reached its monthly spending limit.",
    "credits",
  );
  expect(failedSessionCopy(credits, false, false, true)).toMatchObject({
    reason:
      "The model provider account for this model is out of credits. Choose another model below.",
    retryUnhelpful: false,
  });

  const quota = exhausted(
    "The model provider's usage quota for this model is used up, so automatic retries stopped. Choose another model, or try again after the quota resets.",
    "429 You exceeded your current quota, please check your plan and billing details.",
    "quota",
  );
  expect(failedSessionCopy(quota, false, false, true).reason).toBe(
    "The model provider's usage quota for this model is used up. Choose another model below.",
  );

  // A failure recorded without the marker still gets the quota copy.
  const { quotaScope: _unmarked, ...legacy } = quota;
  expect(failedSessionCopy(legacy, false, false, true).reason).toBe(
    "The model provider's usage quota for this model is used up. Choose another model below.",
  );

  // A quota refusal of a compaction request carries the same marker, so it
  // gets the same short copy instead of the truncated compaction text.
  const compactionError =
    "compaction summarization failed: This model's daily limit at the model provider has been reached, so automatic retries stopped. Choose another model, or try again after the limit resets. Active history was preserved.";
  const compaction = {
    ...summary,
    reason: compactionError,
    recordedDetail: compactionError,
    failureCode: "context_compaction_failed",
    quotaScope: "daily",
  };
  expect(failedSessionCopy(compaction, false, false, true)).toEqual({
    reason: "This model's daily limit has been reached. Choose another model below.",
    unavailableModel: false,
    retryUnhelpful: false,
    detail: compactionError,
    dailyLimit: true,
  });
  // An unknown marker value is ignored rather than trusted: the compaction
  // failure keeps its own short copy instead of a quota headline.
  expect(
    failedSessionCopy({ ...compaction, quotaScope: "constructor" }, false, false, true).reason,
  ).toBe(
    "Couldn’t compact conversation history. If the next message fails too, start a new session.",
  );
});

test("a provider-rejected compaction names the outcome and keeps the raw text behind Details", () => {
  const recorded =
    "compaction summarization failed: 400 Missing required parameter: 'input[116].status'.";
  expect(
    failedSessionCopy(
      {
        ...summary,
        reason: recorded,
        recordedDetail: recorded,
        failureCode: "context_compaction_failed",
      },
      false,
      false,
      true,
    ),
  ).toEqual({
    reason:
      "Couldn’t compact conversation history. If the next message fails too, start a new session.",
    unavailableModel: false,
    compaction: true,
    detail: recorded,
  });
});

test("authored worker copy and Opengeni credit failures keep their own wording", () => {
  const codex = "Your ChatGPT/Codex subscription usage limit has been reached. Access resets soon.";
  expect(
    failedSessionCopy({
      ...summary,
      reason: codex,
      recordedDetail: `${codex}\n429 You exceeded your current quota`,
      failureCode: "codex_usage_limit_reached",
    }),
  ).toEqual({
    reason: codex,
    unavailableModel: false,
    detail: `${codex}\n429 You exceeded your current quota`,
  });
  const credits = "Insufficient Opengeni credits for this turn";
  expect(failedSessionCopy({ ...summary, reason: credits, recordedDetail: credits })).toEqual({
    reason: credits,
    unavailableModel: false,
  });
  expect(
    failedSessionCopy({
      ...summary,
      reason: "Connection interrupted.",
      recordedDetail: "Connection interrupted.",
    }),
  ).toEqual({
    reason: "The session stopped unexpectedly.",
    unavailableModel: false,
    detail: "Connection interrupted.",
  });
});

test("Codex plan copy stays whole, keeps Retry, and keeps the recorded detail", () => {
  const plan =
    'The ChatGPT account "Work Pro" is now on the Free plan, which doesn\'t include GPT-6 Sol. ' +
    "Upgrade it, use another connected account, or choose another model.";
  expect(
    failedSessionCopy(
      {
        ...summary,
        reason: plan,
        recordedDetail: `${plan}\nThe Codex backend answered HTTP 400 with no error body.`,
        failureCode: "codex_plan_entitlement",
      },
      false,
      false,
      true,
    ),
  ).toEqual({
    reason: plan,
    unavailableModel: false,
    detail: `${plan}\nThe Codex backend answered HTTP 400 with no error body.`,
  });
  const rejected =
    "The Codex backend rejected this request (HTTP 400) without an error message. " +
    'The ChatGPT account "Work Pro" still reports the Pro plan, so Opengeni did not switch accounts. ' +
    "Try again, or choose another model if it keeps failing.";
  expect(rejected.length).toBeGreaterThan(160);
  expect(
    failedSessionCopy({ ...summary, reason: rejected, failureCode: "codex_request_rejected" }),
  ).toEqual({
    reason: "Codex rejected this request. Try again when you're ready.",
    unavailableModel: false,
    detail: rejected,
  });
});

test("Modal transport headline makes no command-outcome or retry claim", () => {
  const detail =
    "Failed to run function tools: ClientError: /modal.task_command_router.TaskCommandRouter/TaskExecStart UNAVAILABLE: Name resolution failed for target dns:execution.example.test:443";
  const failure = { ...summary, reason: detail, recordedDetail: detail };
  const before = JSON.stringify(failure);
  expect(failedSessionCopy(failure)).toEqual({
    reason: "Opengeni lost contact with the execution environment.",
    unavailableModel: false,
    detail,
  });
  expect(JSON.stringify(failure)).toBe(before);
});

test("unknown failure headline preserves diagnostic whitespace behind Details", () => {
  const detail = "Upstream failure\n  exact diagnostic\n";
  expect(failedSessionCopy({ ...summary, reason: detail })).toEqual({
    reason: "The session stopped unexpectedly.",
    unavailableModel: false,
    detail,
  });
});

test("uncategorized preclaim diagnostics stay behind Details without changing failure truth", () => {
  for (const detail of [
    "Failed query: INSERT INTO fixture_records VALUES ($1)\nparams: synthetic-marker",
    "getaddrinfo ENOTFOUND database.example.test",
  ]) {
    const failure = {
      ...summary,
      reason: detail,
      recordedDetail: detail,
      failureCode: "pre_claim_failure",
    };
    const before = JSON.stringify(failure);
    expect(failedSessionCopy(failure)).toEqual({
      reason: "The session stopped unexpectedly.",
      unavailableModel: false,
      detail,
    });
    expect(JSON.stringify(failure)).toBe(before);
  }
});

test("preclaim presentation preserves existing authored database and structural remedies", () => {
  const authored = "Earlier execution is still settling.";
  expect(
    failedSessionCopy({
      ...summary,
      reason: authored,
      failureCode: "pre_claim_failure",
      structuralSandboxFailure: true,
    }),
  ).toEqual({ reason: authored, unavailableModel: false });
  const database = "Opengeni encountered a database error.";
  expect(
    failedSessionCopy({
      ...summary,
      reason: database,
      failureCode: "db_failure",
      recordedDetail: "synthetic diagnostic",
    }),
  ).toEqual({ reason: database, unavailableModel: false, detail: "synthetic diagnostic" });
  expect(
    failedSessionCopy({
      ...summary,
      reason: "synthetic refusal",
      failureCode: "pre_claim_failure",
      safetyRefusal: true,
    }).reason,
  ).toBe("The model provider declined this request.");
});

test("a sandbox that didn't start says so and keeps the operator text behind Details", () => {
  const detail =
    "This compute sandbox's agent is too old: it does not support releasing command output (capabilities.op_release).";
  expect(
    failedSessionCopy({
      ...summary,
      reason: detail,
      recordedDetail: detail,
      sandboxStartFailed: true,
    }),
  ).toEqual({ reason: "The sandbox didn’t start.", unavailableModel: false, detail });
});

test("codes that record operator text get the plain headline, like unclassified failures", () => {
  const detail = "Retired interrupted turn after operator review (lease 42 expired).";
  for (const failureCode of [
    "interrupted_turn_retired",
    "worker_death_redispatch_exhausted",
    "attempt_returned_exhausted",
    "sandbox_command_observation_unavailable",
    "invalid_sse_terminal",
  ]) {
    expect(
      failedSessionCopy({ ...summary, reason: detail, recordedDetail: detail, failureCode }),
    ).toEqual({ reason: "The session stopped unexpectedly.", unavailableModel: false, detail });
  }
});

test("own-key and API credit stops name their one fix, never another model's free credit", () => {
  const gap = {
    modelLabel: "Claude Opus 5.5",
    covered: [{ id: "free-model", label: "Free model" }],
    selectionUsable: false,
  } as never;
  expect(
    failedSessionCopy(
      { ...summary, reason: "Activity task failed: Add credits to use your own key." },
      true,
      false,
      true,
      gap,
    ),
  ).toEqual({
    reason: "Add credits to use your own key.",
    unavailableModel: false,
    creditRefusal: "byok_paid_credit_required",
  });
  expect(
    failedSessionCopy(
      { ...summary, reason: "Activity task failed: Upgrade to Pro to use your own key." },
      true,
      false,
      true,
      gap,
    ),
  ).toMatchObject({
    reason: "Upgrade to Pro to use your own key.",
    creditRefusal: "byok_upgrade_required",
  });
  expect(
    failedSessionCopy(
      { ...summary, reason: "API usage uses credits, not your plan credit." },
      true,
    ),
  ).toMatchObject({
    // The short sentence names its fix too: it is the whole message where no button shows.
    reason: "API usage uses credits, not your plan credit. Add credits to continue.",
    creditRefusal: "api_credits_required",
  });
});

test("a stopped chat's composer names the refusal's one fix, or who can fix it", () => {
  const stopped = {
    cancelled: false,
    creditStopped: true,
    stopRefusal: null,
    creditGap: null,
    canBuyCredits: true,
  } as const;
  const gap = {
    modelLabel: "Claude",
    covered: [{ id: "m", label: "Free" }],
    selectionUsable: false,
  };
  expect(chatComposerPlaceholder({ ...stopped, cancelled: true })).toBe(
    "This session was cancelled.",
  );
  expect(chatComposerPlaceholder({ ...stopped, creditStopped: false })).toBe("Send a follow-up…");
  expect(chatComposerPlaceholder(stopped)).toBe(
    "Out of Opengeni credits — add credits to continue.",
  );
  expect(chatComposerPlaceholder({ ...stopped, creditGap: gap })).toBe(
    "Your free credits don't cover this model — choose another model or add credits.",
  );
  expect(
    chatComposerPlaceholder({ ...stopped, creditGap: { ...gap, selectionUsable: true } }),
  ).toBe("Send a follow-up…");
  // An own-key or API stop never suggests another model, even with free credit left.
  expect(
    chatComposerPlaceholder({ ...stopped, creditGap: gap, stopRefusal: "byok_upgrade_required" }),
  ).toBe("Upgrade to Pro to use your own key.");
  expect(chatComposerPlaceholder({ ...stopped, stopRefusal: "byok_paid_credit_required" })).toBe(
    "Add credits to use your own key.",
  );
  expect(chatComposerPlaceholder({ ...stopped, stopRefusal: "api_credits_required" })).toBe(
    "API usage uses credits, not your plan credit. Add credits to continue.",
  );
  const member = { ...stopped, canBuyCredits: false };
  expect(chatComposerPlaceholder({ ...member, stopRefusal: "byok_upgrade_required" })).toBe(
    "Ask an organization owner to upgrade to Pro to use your own key.",
  );
  expect(chatComposerPlaceholder({ ...member, stopRefusal: "byok_paid_credit_required" })).toBe(
    "Ask an organization owner to add credits to use your own key.",
  );
  expect(chatComposerPlaceholder({ ...member, stopRefusal: "api_credits_required" })).toBe(
    "API usage uses credits, not your plan credit. Ask an organization owner to add credits.",
  );
});

test("the plain failure line tells a member who can't fix a refusal to ask an owner", () => {
  const copy = failedSessionCopy(
    { ...summary, reason: null },
    true,
    false,
    true,
    null,
    "byok_upgrade_required",
  );
  expect(failureFallbackReason(copy, true)).toBe("Upgrade to Pro to use your own key.");
  expect(failureFallbackReason(copy, false)).toBe(
    "Ask an organization owner to upgrade to Pro to use your own key.",
  );
  const generic = failedSessionCopy({ ...summary, reason: null }, true, false, true, null, null);
  expect(failureFallbackReason(generic, false)).toBe(generic.reason);
});

test("a turn refused for machine access says so, never a database error", () => {
  const recorded = "Machine access needed: this chat isn’t allowed to use “Studio Mac” right now.";
  expect(
    failedSessionCopy({ ...summary, reason: recorded, failureCode: "machine_access_required" }),
  ).toEqual({ reason: recorded, unavailableModel: false, machineAccess: true, detail: recorded });
  expect(
    failedSessionCopy({ ...summary, reason: null, failureCode: "machine_access_required" }),
  ).toEqual({
    reason: "Machine access needed: this chat isn’t allowed to use its machine right now.",
    unavailableModel: false,
    machineAccess: true,
  });
  // The banner, this fallback and the worker's recorded reason share one sentence.
  expect(machineAccessNeededMessage("Studio Mac")).toBe(recorded);
  expect(
    failedSessionCopy({ ...summary, reason: null, failureCode: "machine_access_required" }).reason,
  ).toBe(machineAccessNeededMessage());
});
