import { expect, test } from "bun:test";
import { ErrorCode, userSetupBlocker } from "@opengeni/contracts";
import { attachedBrowserUnavailableError } from "../src/attached-browser-viewer";
import { moduleSource, sourceUnit } from "@opengeni/testing/module-source";

test("a person's Chrome that isn't connected now is a refusal they fix with the Chrome card", () => {
  for (const reason of ["disconnected", "machine_unavailable"] as const) {
    const error = attachedBrowserUnavailableError(reason);
    expect(error.status).toBe(409);
    expect(error.retryable).toBe(false);
    expect(ErrorCode.parse(error.code)).toBe("attached_browser_unavailable");
    // An agent's tool that gets it posts the Chrome setup card.
    expect(userSetupBlocker(error.code)).toMatchObject({
      capabilityId: "api:connected-machine",
      purpose: "chrome",
    });
    expect(error.message).toContain("The person reconnects it on that computer.");
  }
});

test("opening a person's Chrome refuses a disconnected profile or offline machine that way", () => {
  const placement = sourceUnit(
    moduleSource("apps/api/src/routes/browser-sessions"),
    "async function withBrowserPlacement",
  );
  expect(placement).toContain('throw attachedBrowserUnavailableError("disconnected")');
  expect(placement).toContain('throw attachedBrowserUnavailableError("machine_unavailable")');
  expect(placement).not.toContain('"Attached browser is disconnected"');
});
