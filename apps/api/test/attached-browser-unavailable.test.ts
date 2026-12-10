import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { ErrorCode, userSetupBlocker } from "@opengeni/contracts";
import { attachedBrowserUnavailableError } from "../src/attached-browser-viewer";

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

test("opening a person's Chrome refuses a disconnected profile or offline machine that way", async () => {
  const source = await readFile(
    new URL("../src/routes/browser-sessions.ts", import.meta.url),
    "utf8",
  );
  const placement = source.slice(
    source.indexOf("async function withBrowserPlacement"),
    source.indexOf("const placementInstanceId = attachedEndPlacementInstanceId("),
  );
  expect(placement).toContain('throw attachedBrowserUnavailableError("disconnected")');
  expect(placement).toContain('throw attachedBrowserUnavailableError("machine_unavailable")');
  expect(placement).not.toContain('"Attached browser is disconnected"');
});
