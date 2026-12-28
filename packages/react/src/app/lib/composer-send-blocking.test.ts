import { expect, test } from "bun:test";
import { getComposerSendBlocker } from "./composer-send-blocking";

test("each synchronous composer blocker identifies its recovery reason", () => {
  const ready = {
    uploadPending: false,
    repositoryError: null,
    policyValid: true,
    personalDecision: false,
    personalLoading: false,
  };
  expect(getComposerSendBlocker(ready)).toBeNull();
  for (const [change, expected] of [
    [{ uploadPending: true }, "upload"],
    [{ repositoryError: "Repository access expired" }, "repository"],
    [{ repositoryError: "" }, "repository"],
    [{ policyValid: false }, "policy"],
    [{ personalDecision: true }, "personal_decision"],
    [{ personalLoading: true }, "personal_loading"],
    [{ machineAccessDenied: true }, "machine_permission"],
    // Nothing else on the page can fix it, so it is the one reason shown.
    [{ noPermission: true, uploadPending: true, policyValid: false }, "no_permission"],
  ] as const) {
    expect(getComposerSendBlocker({ ...ready, ...change })).toBe(expected);
  }
});
