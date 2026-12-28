import { describe, expect, test } from "bun:test";
import {
  interactionDriverDiagnostic,
  parseInteractionDriverDiagnostic,
  redactInteractionDriverMessage,
} from "../src";

describe("interaction driver diagnostics", () => {
  test.each([
    ["CUA returned no exact window capture", "CUA returned no exact window capture"],
    [
      "CUA stopped the batch at action 3: the window Payroll 2026 closed",
      "CUA stopped the batch at action 3: [redacted]",
    ],
    [
      "native window 'Inbox (12) — Mail' is not on screen",
      "native window [redacted] is not on screen",
    ],
    ['JSON Parse error: Unexpected identifier "Inbox"', "JSON Parse error: [redacted]"],
    [
      "undefined is not an object (evaluating 'window.title')",
      "undefined is not an object (evaluating [redacted])",
    ],
    ["open /Users/user/Documents/plan.pdf failed", "open [redacted] failed"],
    ["fetch https://example.test/private?q=1 failed", "fetch [redacted] failed"],
    ["Fenêtre introuvable", "Fen[redacted]tre introuvable"],
  ])("redacts %s", (message, expected) => {
    expect(redactInteractionDriverMessage(message)).toBe(expected);
    expect(redactInteractionDriverMessage(expected)).toBe(expected);
  });

  test("bounds a long message", () => {
    expect(redactInteractionDriverMessage("x".repeat(1_000))).toHaveLength(200);
  });

  test("names the error class and its innermost named function, never its message", () => {
    class ComputerBackendError extends Error {
      override name = "ComputerBackendError";
    }
    function captureWindow(): never {
      throw new ComputerBackendError("window Secret Plans is hidden");
    }
    let thrown: unknown;
    try {
      captureWindow();
    } catch (error) {
      thrown = error;
    }
    const diagnostic = interactionDriverDiagnostic(thrown);
    expect(diagnostic).toEqual({ errorClass: "ComputerBackendError", frame: "captureWindow" });
    expect(JSON.stringify(diagnostic)).not.toContain("Secret");
    expect(interactionDriverDiagnostic("Secret Plans")).toEqual({ errorClass: "NonError" });
  });

  test.each([
    "CDP connection closed",
    "CDP connection closed by browserd",
    "CDP returned an invalid message",
    "CDP pending-command bound was reached",
    "CDP Target.createTarget timed out",
    "CDP Page.navigate target session detached",
  ])("keeps the connection's own reason: %s", (message) => {
    const { reason } = interactionDriverDiagnostic(new Error(message));
    expect(reason).toBe(message);
    expect(parseInteractionDriverDiagnostic({ errorClass: "Error", reason })).toEqual({
      errorClass: "Error",
      reason: message,
    });
  });

  test.each([
    "Cannot navigate to https://example.test/private",
    "CDP connection closed: Secret Plans",
    "CDP connection closed Secret",
    "CDP Page.navigate https://example.test/private",
    "CDP Runtime.evaluate failed for user@example.test",
    "CDP connection closed\nSecret",
  ])("drops any other text: %s", (message) => {
    expect(interactionDriverDiagnostic(new Error(message))).not.toHaveProperty("reason");
    expect(parseInteractionDriverDiagnostic({ errorClass: "Error", reason: message })).toEqual({
      errorClass: "Error",
    });
  });

  test("a browser's refusal keeps its method and code, never its text", () => {
    const refusal = Object.assign(new Error("Cannot open Secret Plans"), {
      name: "CdpProtocolError",
      method: "Target.createTarget",
      code: -32000,
    });
    const diagnostic = interactionDriverDiagnostic(refusal);
    expect(diagnostic.reason).toBe("CDP Target.createTarget refused with code -32000");
    expect(JSON.stringify(diagnostic)).not.toContain("Secret");
    expect(
      interactionDriverDiagnostic(Object.assign(refusal, { method: "Secret Plans" })),
    ).not.toHaveProperty("reason");
  });

  test("accepts only code names from another process", () => {
    expect(
      parseInteractionDriverDiagnostic({ errorClass: "TypeError", frame: "Backend.observe" }),
    ).toEqual({ errorClass: "TypeError", frame: "Backend.observe" });
    expect(
      parseInteractionDriverDiagnostic({ errorClass: "TypeError", frame: "/Users/user/b c" }),
    ).toEqual({ errorClass: "TypeError" });
    expect(parseInteractionDriverDiagnostic({ errorClass: "Secret Plans" })).toBeNull();
    expect(parseInteractionDriverDiagnostic(["TypeError"])).toBeNull();
  });
});
