import { describe, expect, test } from "bun:test";
import { OpenGeniApiError } from "@opengeni/sdk";

import {
  apiErrorAdvice,
  apiErrorDetailCode,
  apiErrorDetails,
  apiErrorFacts,
  isPermissionDenied,
  serverRefusalText,
  userErrorText,
  userErrorTextWithoutReference,
} from "./api-error";

const REFERENCE = "bc734e3e-0cde-4331-9b15-03e64bf77695";

function apiError(status: number, message: string, code?: string) {
  return new OpenGeniApiError(
    status,
    JSON.stringify({ error: { message, requestId: REFERENCE, ...(code ? { code } : {}) } }),
    { mutation: false },
  );
}

describe("api errors in product words", () => {
  test("splits the raw message into status, server message and reference", () => {
    const error = apiError(403, "missing permission: workspace:admin");
    expect(error.message).toContain("API 403");
    expect(error.message).not.toMatch(/opengeni/i);
    expect(apiErrorFacts(error)).toEqual({
      status: 403,
      code: undefined,
      reference: REFERENCE,
      serverMessage: "missing permission: workspace:admin",
    });
    expect(apiErrorDetails(error)).toEqual({
      reference: REFERENCE,
      details: [
        { label: "Status", value: "HTTP 403" },
        { label: "Message", value: "missing permission: workspace:admin" },
      ],
    });
  });

  test("reads the reference from a plain message too", () => {
    const facts = apiErrorFacts(new Error(`Opengeni API 404: not found Reference: ${REFERENCE}.`));
    expect(facts.reference).toBe(REFERENCE);
    expect(facts.serverMessage).toBe("not found");
    const neutral = apiErrorFacts(new Error(`API 404: not found Reference: ${REFERENCE}.`));
    expect(neutral.reference).toBe(REFERENCE);
    expect(neutral.serverMessage).toBe("not found");
  });

  test("a 403 or a missing permission is a permission refusal, not a failure", () => {
    expect(isPermissionDenied(apiError(403, "Forbidden"))).toBe(true);
    expect(
      isPermissionDenied(new Error("Opengeni API 400: missing permission: secrets:read")),
    ).toBe(true);
    expect(isPermissionDenied(apiError(500, "boom"))).toBe(false);
    expect(isPermissionDenied(new Error("missing permission is a phrase in my own copy"))).toBe(
      false,
    );
  });

  test("advice never repeats the raw API string", () => {
    for (const status of [400, 401, 403, 404, 409, 422, 429, 500, 503]) {
      const advice = apiErrorAdvice(apiError(status, "OPENGENI_SECRET_KEY is required"));
      expect(advice).not.toContain("Opengeni API");
      expect(advice).not.toContain(REFERENCE);
      expect(advice).not.toContain("OPENGENI_SECRET_KEY");
    }
  });

  test("a short validation message is what happened", () => {
    expect(apiErrorAdvice(apiError(422, "URL must use https"))).toBe("URL must use https.");
    expect(apiErrorAdvice(apiError(422, '[{"code":"invalid_string"}]'))).toBe(
      "Check what you entered and try again.",
    );
    const bareCode = Object.assign(new Error("invalid_transaction"), { status: 400 });
    expect(apiErrorAdvice(bareCode)).toBe("Check what you entered and try again.");
    expect(apiErrorAdvice(apiError(422, "field redirect_uri is not allowed"))).toBe(
      "Check what you entered and try again.",
    );
  });

  test("a model refusal names the model, never its routing id", () => {
    expect(apiErrorAdvice(apiError(422, "model is not selectable: codex/gpt-6.1-sol"))).toBe(
      "GPT-6.1 Sol isn't available here. Choose another model.",
    );
    expect(
      apiErrorAdvice(
        apiError(422, "model is not available: organization-claude-subscription/claude-opus-5-5"),
      ),
    ).toBe("Opus 5.5 isn't available here. Choose another model.");
  });

  test("keeps the app's own messages and maps network failures", () => {
    expect(userErrorText(new Error("Pick a workspace first."))).toBe("Pick a workspace first.");
    expect(userErrorText(new TypeError("Failed to fetch"))).toBe(
      "Check your connection and try again.",
    );
    expect(userErrorText(apiError(500, "boom"))).toBe(
      `Opengeni couldn't finish the request. Try again in a moment. Reference: ${REFERENCE}.`,
    );
    expect(userErrorText(undefined, "Couldn't save.")).toBe("Couldn't save.");
  });

  test("a 409 with a readable server sentence says what conflicted", () => {
    expect(apiErrorAdvice(apiError(409, "variable set name is already in use: Prod"))).toBe(
      "Variable set name is already in use: Prod.",
    );
    expect(apiErrorAdvice(apiError(409, "personal GitHub connection must be reconnected"))).toBe(
      "Personal GitHub connection must be reconnected.",
    );
    // No readable sentence: the change-since-load advice.
    expect(apiErrorAdvice(apiError(409, "revision_mismatch"))).toBe(
      "It changed since this page loaded. Reload the page and try again.",
    );
    expect(apiErrorAdvice(apiError(412, '{"etag":"W/1"}'))).toBe(
      "It changed since this page loaded. Reload the page and try again.",
    );
  });

  test("only a fetch transport failure is a connection problem", () => {
    for (const message of [
      "Failed to fetch",
      "NetworkError when attempting to fetch resource.",
      "Load failed",
      "Network request failed",
    ]) {
      expect(userErrorText(new TypeError(message))).toBe("Check your connection and try again.");
    }
    // The SDK's input checks and plain bugs are TypeErrors too.
    expect(userErrorText(new TypeError("customModelId must be a UUID"))).toBe(
      "customModelId must be a UUID",
    );
    expect(
      apiErrorAdvice(new TypeError("Cannot read properties of undefined (reading 'id')")),
    ).toBe("Try again. If it keeps happening, reload the page.");
  });

  test("an expected refusal is only what to do, with no status or reference", () => {
    const error = apiError(409, "variable set name is already in use: Prod");
    expect(userErrorText(error)).toBe("Variable set name is already in use: Prod.");
    expect(userErrorTextWithoutReference(error)).toBe("Variable set name is already in use: Prod.");
    // The toast Bendik saw, from the archive refusal.
    const archive = apiError(
      409,
      "This chat can't be archived. \"Never archive automatically\" is on. Turn it off in the chat's Settings tab first.",
      "session_archive_blocked",
    );
    expect(archive.message).toStartWith("API 409: ");
    expect(userErrorText(archive)).toBe(
      "This chat can't be archived. \"Never archive automatically\" is on. Turn it off in the chat's Settings tab first.",
    );
    for (const status of [400, 401, 403, 404, 422, 429]) {
      expect(userErrorText(apiError(status, "nope"))).not.toContain(REFERENCE);
    }
    // A raw message carries its status in the prefix.
    expect(userErrorText(new Error(`Opengeni API 404: not found Reference: ${REFERENCE}.`))).toBe(
      "Try again. If it keeps happening, reload the page.",
    );
    // No reference, nothing appended; an app error keeps its own message.
    expect(userErrorText(Object.assign(new Error("gone"), { status: 404 }))).toBe(
      "It may have been removed. Reload the page and try again.",
    );
    expect(userErrorText(new Error("Pick a workspace first."))).toBe("Pick a workspace first.");
  });

  test("an unexpected failure keeps its reference for the surface to offer discreetly", () => {
    expect(userErrorText(apiError(503, "upstream down"))).toBe(
      `Opengeni couldn't finish the request. Try again in a moment. Reference: ${REFERENCE}.`,
    );
    expect(
      userErrorText(new Error(`Opengeni API 500: database unavailable Reference: ${REFERENCE}.`)),
    ).toBe(`Try again. If it keeps happening, reload the page. Reference: ${REFERENCE}.`);
    expect(userErrorText(new TypeError("Failed to fetch"))).toBe(
      "Check your connection and try again.",
    );
  });

  test("a 503 says what the server said, and a failure that may have saved says to check first", () => {
    const refusal =
      "The scheduler can't take this schedule right now, so the change was not saved. Try again later.";
    const failure = (status: number, message: string, outcomeUnknown: boolean) =>
      new OpenGeniApiError(
        status,
        JSON.stringify({
          error: {
            message,
            requestId: REFERENCE,
            code: status === 503 ? "upstream_unavailable" : "internal_error",
            retryable: status === 503,
            outcomeUnknown,
            details: { code: "scheduled_task_scheduler_refused" },
          },
        }),
        { mutation: true },
      );
    expect(apiErrorAdvice(failure(503, refusal, false))).toBe(refusal);
    // An unreadable 503 message keeps the generic advice.
    expect(apiErrorAdvice(failure(503, "scheduled_task_scheduler_refused", false))).toBe(
      "Opengeni couldn't finish the request. Try again in a moment.",
    );
    const checkFirst = "It may have gone through. Reload the page and check before trying again.";
    for (const status of [500, 503])
      expect(apiErrorAdvice(failure(status, "The schedule could not be registered.", true))).toBe(
        checkFirst,
      );
  });

  test("a closed passkey prompt says to use a passkey, not that permission is missing", () => {
    const stepUp = (passkeyRegistered: boolean) =>
      new OpenGeniApiError(
        403,
        JSON.stringify({
          error: {
            message: "Confirm it's you with your passkey to change who has access.",
            requestId: REFERENCE,
            code: "forbidden",
            details: { code: "ADMIN_PASSKEY_STEP_UP_REQUIRED", passkeyRegistered },
          },
        }),
        { mutation: true },
      );
    expect(userErrorText(stepUp(true))).toBe("Confirm it's you with your passkey, then try again.");
    expect(userErrorText(stepUp(false))).toBe("Add a passkey to your account, then try again.");
  });

  test("a refusal a route words for people keeps its own sentence when the page knows its code", () => {
    const sentence =
      "Only a Microsoft 365 Global Administrator or Teams Administrator can connect your organization. Ask your admin to message Opengeni in Teams and select Connect your organization. If your admin role must be activated first, activate it and try again.";
    const refusal = (status: number, details?: Record<string, unknown>) =>
      new OpenGeniApiError(
        status,
        JSON.stringify({
          error: { message: sentence, requestId: REFERENCE, code: "forbidden", details },
        }),
        { mutation: true },
      );
    const marked = refusal(403, { code: "teams_connection_refused", reason: "not_tenant_admin" });
    expect(apiErrorDetailCode(marked)).toBe("teams_connection_refused");
    expect(serverRefusalText(marked, ["teams_connection_refused"])).toBe(sentence);
    // The generic advice is unchanged for every other page and code.
    expect(userErrorText(marked)).toBe(
      "You don't have permission to do this. Ask an admin for access.",
    );
    expect(serverRefusalText(marked, ["other_code"])).toBeUndefined();
    expect(serverRefusalText(refusal(403), ["teams_connection_refused"])).toBeUndefined();
    // Only an expected refusal: a server failure never shows its message.
    expect(
      serverRefusalText(refusal(500, { code: "teams_connection_refused" }), [
        "teams_connection_refused",
      ]),
    ).toBeUndefined();
    expect(serverRefusalText(new Error(sentence), ["teams_connection_refused"])).toBeUndefined();
    expect(apiErrorDetailCode(new Error("x"))).toBeUndefined();
  });

  test("a rule, plan or role that stopped it says which, not that access is missing", () => {
    const forbidden = (message: string, details?: Record<string, unknown>) =>
      new OpenGeniApiError(
        403,
        JSON.stringify({ error: { message, requestId: REFERENCE, code: "forbidden", details } }),
        { mutation: true },
      );
    for (const [code, message] of [
      [
        "personal_workspaces_off",
        "Personal workspaces are turned off in this organization. Start new chats and schedules in a shared workspace.",
      ],
      [
        "account_denied",
        "This organization can't run agents after a review. Request a review if you think this is a mistake.",
      ],
      [
        "APPROVAL_REQUIRES_ACCOUNT_OWNER",
        "Only Alice Example can approve this action, because it runs on their own account. Ask them to approve it, or decline it.",
      ],
      [
        "owner_required",
        "Only an organization owner can do this while Require SSO is on or to turn it on.",
      ],
      [
        "sso_not_offered",
        "Single sign-on is part of the Enterprise plan. Contact us to turn it on.",
      ],
    ] as const) {
      expect(userErrorText(forbidden(message, { code }))).toBe(message);
    }
    // Console's sentences come without a full stop.
    expect(
      userErrorText(
        forbidden("Your Console role is Viewer: you can look, not change", {
          code: "console_role_required",
        }),
      ),
    ).toBe("Your Console role is Viewer: you can look, not change.");
    // A missing permission, an unknown code and no code keep the generic advice.
    for (const details of [
      { code: "missing_permission", permission: "rigs:manage" },
      { code: "something_new" },
      undefined,
    ]) {
      expect(userErrorText(forbidden("You don't have permission to manage rigs.", details))).toBe(
        "You don't have permission to do this. Ask an admin for access.",
      );
    }
  });
});
