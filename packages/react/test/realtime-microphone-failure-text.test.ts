import { describe, expect, test } from "bun:test";
import { OpenGeniAllowanceExhaustedError, OpenGeniApiError } from "@opengeni/sdk";
import { CodexRealtimeMicrophoneError } from "@opengeni/sdk/realtime";
import { createOpenGeniText } from "../src/messages/runtime";
import { realtimeUnavailableText } from "../src/realtime/microphone-failure-text";
import {
  realtimeErrorText,
  realtimeFailureText,
  realtimeMicrophoneFailureCode,
  realtimeMicrophoneFailureText,
  realtimeStartFailureText,
} from "../src/session-realtime";

const en = createOpenGeniText();

describe("a call a busy voice service makes wait", () => {
  test("says it is trying again, and asks the person to only once it gave up", () => {
    const refused = {
      error: "Hosted voice connection was rejected",
      microphone: "active",
      failureCode: "rate_limited",
    } as const;
    const say = (
      status: "recovering" | "error",
      busyRetry: { reconnecting: boolean; retryAt: null } | null,
      t = en,
    ) => realtimeErrorText(t, { ...refused, status, busyRetry }, "browser");
    expect(say("recovering", { reconnecting: false, retryAt: null })).toBe(
      "Voice calls are busy. Trying again…",
    );
    expect(say("recovering", { reconnecting: true, retryAt: null })).toBe(
      "Voice calls are busy. Reconnecting…",
    );
    expect(say("error", null)).toBe("Voice calls are busy right now. Try again in a minute.");
    // A host that translates, but not these words yet, still shows the reason.
    const nb = createOpenGeniText({ locale: "nb", messages: {} });
    expect(say("recovering", { reconnecting: false, retryAt: null }, nb)).toBe(
      "Voice calls are busy. Trying again…",
    );
  });
});

describe("voice call microphone failures read in the host's words", () => {
  test.each([
    [
      "permission_denied",
      "browser",
      "Microphone access is blocked. Allow it in site settings, then try again.",
    ],
    [
      "permission_denied",
      "app",
      "Microphone access is off for this app. Allow it in Settings, then try again.",
    ],
    ["device_not_found", "app", "No microphone was found. Connect one, then try again."],
    [
      "device_unavailable",
      "browser",
      "Your microphone is busy or unavailable. Close other apps using it, then try again.",
    ],
    ["track_ended", "app", "The microphone was disconnected."],
    ["acquisition_failed", "app", "The microphone could not start. Try again."],
  ] as const)("%s (%s)", (code, surface, text) => {
    expect(realtimeMicrophoneFailureText(en, code, surface)).toBe(text);
  });

  test("a rejected start with a microphone error is worded from its code", () => {
    const error = new CodexRealtimeMicrophoneError(
      "acquisition_failed",
      "Microphone capture could not be started",
    );
    expect(realtimeMicrophoneFailureCode(error)).toBe("acquisition_failed");
    expect(realtimeStartFailureText(en, error, "app")).toBe(
      "The microphone could not start. Try again.",
    );
    const nb = createOpenGeniText({
      locale: "nb",
      messages: {
        "realtime.microphoneFailure.permissionDeniedApp":
          "Mikrofonen er slått av for appen. Slå den på i Innstillinger.",
      },
    });
    expect(
      realtimeStartFailureText(
        nb,
        new CodexRealtimeMicrophoneError("permission_denied", "Microphone permission was denied"),
        "app",
      ),
    ).toBe("Mikrofonen er slått av for appen. Slå den på i Innstillinger.");
  });

  test("a start failure the host or hook already worded keeps its text", () => {
    expect(realtimeStartFailureText(en, new Error("Voice isn't connected"), "app")).toBe(
      "Voice isn't connected",
    );
    // An error that merely carries a code is not a microphone failure.
    expect(
      realtimeMicrophoneFailureCode(Object.assign(new Error("x"), { code: "permission_denied" })),
    ).toBeNull();
  });

  test("a snapshot error is worded from its microphone failure", () => {
    expect(
      realtimeErrorText(
        en,
        { error: "Microphone permission was denied", microphone: "permission_denied" },
        "browser",
      ),
    ).toBe("Microphone access is blocked. Allow it in site settings, then try again.");
    // Without a status (an older host), an uncoded error keeps its text.
    expect(
      realtimeErrorText(en, { error: "The provider refused", microphone: "inactive" }, "app"),
    ).toBe("The provider refused");
    expect(realtimeErrorText(en, { error: null, microphone: "permission_denied" }, "app")).toBe(
      null,
    );
  });
});

function apiError(status: number, error: Record<string, unknown>): OpenGeniApiError {
  return new OpenGeniApiError(status, JSON.stringify({ error: { status, ...error } }), {
    correlationId: "req_1234567890",
  });
}

describe("voice call start failures read in the host's words, never the server's", () => {
  test("a subscription that can't do voice reads plainly, without the API prefix", () => {
    const error = apiError(422, {
      code: "validation_failed",
      message: "Connected Codex subscription is not compatible with realtime V3",
      retryable: false,
      details: { reason: "incompatible" },
    });
    expect(error.message).toContain("API 422");
    expect(realtimeStartFailureText(en, error, "app")).toBe(
      "Your connected subscription doesn't include voice calls.",
    );
  });

  test.each([
    ["entitlement_denied", "app", "Your connected subscription doesn't include voice calls."],
    ["subscription_disabled", "app", "Voice calls are turned off for your connected subscription."],
    ["reconnect_required", "browser", "Reconnect your subscription to use voice calls."],
    [
      "credential_unavailable",
      "app",
      "This voice model's account isn't available. Check the connection in settings, or choose another voice model.",
    ],
    ["model_unavailable", "app", "Voice calls aren't available right now."],
    [
      "voice_unavailable",
      "browser",
      "The chosen voice can't be used. Choose another voice in voice settings.",
    ],
    ["rate_limited", "app", "Voice calls are busy right now. Try again in a minute."],
    ["provider_error", "app", "The voice service couldn't be reached."],
    ["timeout", "browser", "The voice service couldn't be reached."],
    [
      "invalid_request",
      "app",
      "Voice calls don't work in this chat right now. Write here instead, or call from a new chat.",
    ],
    [
      "realtime_active",
      "app",
      "Voice is already on for this chat somewhere else. End it there, or try again in a minute.",
    ],
    ["control_not_active", "app", "Resume this chat to start voice."],
    ["session_cancelled", "browser", "This chat was cancelled, so voice can't start."],
  ] as const)("reason %s (%s)", (reason, surface, text) => {
    expect(
      realtimeStartFailureText(
        en,
        apiError(409, { code: "conflict", message: "server text", details: { reason } }),
        surface,
      ),
    ).toBe(text);
    expect(realtimeFailureText(en, reason, surface)).toBe(text);
  });

  test("refusal codes read without purchase wording in apps", () => {
    const credits = apiError(402, { code: "insufficient_credits", message: "server text" });
    expect(realtimeStartFailureText(en, credits, "browser")).toBe(
      "Voice calls need credits. Add credits to continue.",
    );
    expect(realtimeStartFailureText(en, credits, "app")).toBe(
      "Voice calls aren't available right now.",
    );
    expect(realtimeFailureText(en, "monthly_model_cost_limit", "app")).toBe(
      "You've reached the usage limit for voice calls.",
    );
    expect(realtimeFailureText(en, "region_restricted", "browser")).toBe(
      "Voice calls aren't available in this workspace's region.",
    );
  });

  test("an uncoded server or network failure falls back to the generic message", () => {
    const generic = "The call couldn't start. Try again.";
    expect(
      realtimeStartFailureText(
        en,
        apiError(409, { code: "GATEWAY_REALTIME_SOMETHING_NEW", message: "server text" }),
        "app",
      ),
    ).toBe(generic);
    expect(
      realtimeStartFailureText(
        en,
        apiError(409, { code: "conflict", message: "server text", details: { reason: "new" } }),
        "app",
      ),
    ).toBe(generic);
    expect(realtimeStartFailureText(en, new TypeError("Network request failed"), "app")).toBe(
      generic,
    );
    expect(realtimeStartFailureText(en, "not an error", "app")).toBe(generic);
  });

  test("a used-up allowance reads in the host's words, otherwise with the server's detail", () => {
    const message =
      "The workspace usage allowance is exhausted. It resets at 2027-01-01 00:00 UTC.";
    const refused = new OpenGeniAllowanceExhaustedError(
      402,
      JSON.stringify({
        code: "allowance_exhausted",
        message,
        scope: "workspace",
        resetsAt: "2027-01-01T00:00:00.000Z",
      }),
    );
    const nb = createOpenGeniText({
      locale: "nb",
      messages: { "realtime.startFailure.usageLimitReached": "Bruksgrensen er nådd." },
    });
    const snapshot = {
      error: message,
      microphone: "inactive",
      status: "error",
      failureCode: "allowance_exhausted",
    } as const;
    expect(realtimeStartFailureText(nb, refused, "browser")).toBe("Bruksgrensen er nådd.");
    expect(realtimeErrorText(nb, snapshot, "browser")).toBe("Bruksgrensen er nådd.");
    expect(realtimeStartFailureText(en, refused, "browser")).toBe(message);
    expect(realtimeErrorText(en, snapshot, "browser")).toBe(message);
  });

  test("an unavailable voice model reads in the host's words, otherwise the server's", () => {
    const model = {
      unavailableReason: "Voice needs credits. Add credits to continue.",
      unavailableCode: "insufficient_credits",
    };
    const nb = createOpenGeniText({
      locale: "nb",
      messages: {
        "realtime.startFailure.insufficientCredits": "Taleanrop krever kreditt.",
        "realtime.sessionRealtime.thisVoiceModelIsUnavailable": "Kan ikke brukes nå.",
      },
    });
    expect(realtimeUnavailableText(nb, model, true)).toBe("Taleanrop krever kreditt.");
    expect(realtimeUnavailableText(nb, model, false)).toBe("Kan ikke brukes nå.");
    expect(realtimeUnavailableText(en, model, true)).toBe(model.unavailableReason);
    const unknown = { unavailableReason: "Something new.", unavailableCode: "new_code" };
    // A code from a newer server: the host's general words, never the server's English among them.
    expect(realtimeUnavailableText(nb, unknown, true)).toBe("Kan ikke brukes nå.");
    expect(realtimeUnavailableText(en, unknown, true)).toBe("Something new.");
    expect(
      realtimeUnavailableText(nb, { unavailableReason: null, unavailableCode: null }, true),
    ).toBeNull();
  });

  test("a host translates the codes through its own messages", () => {
    const nb = createOpenGeniText({
      locale: "nb",
      messages: {
        "realtime.startFailure.subscriptionNotSupported": "Abonnementet ditt har ikke taleanrop.",
        "realtime.startFailure.generic": "Samtalen kunne ikke starte. Prøv igjen.",
      },
    });
    expect(
      realtimeStartFailureText(
        nb,
        apiError(422, {
          code: "validation_failed",
          message: "x",
          details: { reason: "incompatible" },
        }),
        "app",
      ),
    ).toBe("Abonnementet ditt har ikke taleanrop.");
    expect(
      realtimeErrorText(
        nb,
        {
          error: "Codex realtime request is invalid.",
          microphone: "inactive",
          status: "error",
          failureCode: null,
        },
        "app",
      ),
    ).toBe("Samtalen kunne ikke starte. Prøv igjen.");
  });

  test("a snapshot's coded failure is worded; a live reconnect without a code keeps its detail", () => {
    expect(
      realtimeErrorText(
        en,
        {
          error: "Codex realtime is rate limited.",
          microphone: "active",
          status: "recovering",
          failureCode: "rate_limited",
        },
        "browser",
      ),
    ).toBe("Voice calls are busy right now. Try again in a minute.");
    expect(
      realtimeErrorText(
        en,
        {
          error: "Recovering the realtime provider connection",
          microphone: "active",
          status: "recovering",
          failureCode: null,
        },
        "browser",
      ),
    ).toBe("Recovering the realtime provider connection");
    expect(
      realtimeErrorText(
        createOpenGeniText({
          locale: "nb",
          messages: {
            "realtime.realtimeControl.keepingThisVoiceConversationConnected":
              "Holder samtalen tilkoblet.",
          },
        }),
        {
          error: "Recovering the realtime provider connection",
          microphone: "active",
          status: "recovering",
          failureCode: null,
        },
        "browser",
      ),
    ).toBe("Holder samtalen tilkoblet.");
    expect(
      realtimeErrorText(
        en,
        { error: "Some server text.", microphone: "inactive", status: "error", failureCode: null },
        "app",
      ),
    ).toBe("The call couldn't start. Try again.");
    // A host's own controller that reports no codes words its own error.
    expect(
      realtimeErrorText(
        en,
        { error: "The demo rejected the connection.", microphone: "inactive", status: "error" },
        "app",
      ),
    ).toBe("The demo rejected the connection.");
  });
});
