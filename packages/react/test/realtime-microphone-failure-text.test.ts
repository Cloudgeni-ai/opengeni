import { describe, expect, test } from "bun:test";
import { CodexRealtimeMicrophoneError } from "@opengeni/sdk/realtime";
import { createOpenGeniText } from "../src/messages/runtime";
import {
  realtimeErrorText,
  realtimeMicrophoneFailureCode,
  realtimeMicrophoneFailureText,
  realtimeStartFailureText,
} from "../src/session-realtime";

const en = createOpenGeniText();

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

  test("any other start failure keeps its own text", () => {
    expect(realtimeStartFailureText(en, new Error("Voice isn't connected"), "app")).toBe(
      "Voice isn't connected",
    );
    expect(realtimeStartFailureText(en, "not an error", "app")).toBeUndefined();
    // An error that merely carries a code is not a microphone failure.
    expect(
      realtimeMicrophoneFailureCode(Object.assign(new Error("x"), { code: "permission_denied" })),
    ).toBeNull();
  });

  test("a snapshot error is worded only when the snapshot records a microphone failure", () => {
    expect(
      realtimeErrorText(
        en,
        { error: "Microphone permission was denied", microphone: "permission_denied" },
        "browser",
      ),
    ).toBe("Microphone access is blocked. Allow it in site settings, then try again.");
    expect(
      realtimeErrorText(en, { error: "The provider refused", microphone: "inactive" }, "app"),
    ).toBe("The provider refused");
    expect(realtimeErrorText(en, { error: null, microphone: "permission_denied" }, "app")).toBe(
      null,
    );
  });
});
