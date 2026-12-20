import { describe, expect, test } from "bun:test";
import { OpenGeniApiError, stopNeedsConfirmation } from "../src/index";

function apiError(status: number, body: unknown): OpenGeniApiError {
  return new OpenGeniApiError(status, JSON.stringify(body), { mutation: true });
}

describe("stopNeedsConfirmation", () => {
  test("reads what a refused stop would also end", () => {
    const error = apiError(409, {
      code: "stop_needs_confirmation",
      message: "Stop would also end 6 working sub-sessions and 2 running background commands.",
      details: { subSessionCount: 6, backgroundCommandCount: 2 },
    });
    expect(stopNeedsConfirmation(error)).toEqual({ subSessionCount: 6, backgroundCommandCount: 2 });
  });

  test("treats missing or malformed counts as zero", () => {
    const error = apiError(409, {
      code: "stop_needs_confirmation",
      message: "Stop would also end more.",
      details: { subSessionCount: "6", backgroundCommandCount: -1 },
    });
    expect(stopNeedsConfirmation(error)).toEqual({ subSessionCount: 0, backgroundCommandCount: 0 });
  });

  test("is null for any other error", () => {
    expect(stopNeedsConfirmation(apiError(409, { code: "control_conflict" }))).toBeNull();
    expect(stopNeedsConfirmation(apiError(500, { code: "stop_needs_confirmation" }))).toBeNull();
    expect(stopNeedsConfirmation(new Error("stop_needs_confirmation"))).toBeNull();
  });
});
