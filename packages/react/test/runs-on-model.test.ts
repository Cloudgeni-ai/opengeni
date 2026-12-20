import { expect, test } from "bun:test";
import { createOpenGeniText } from "../src/messages/runtime";
import { newChatDefaultMachine, workspaceDefaultMachine } from "../src/runs-on-model";
import { machineRunsOnMeta, machineUnavailableLabel } from "../src/sandbox-label-model";

const t = createOpenGeniText();

test("a machine that can run chats is described, never called offline", () => {
  const base = { os: "macos", hasDisplay: true, allowScreenControl: true };
  // A locked Mac or a computer without a desktop session still runs chats.
  expect(machineRunsOnMeta(t, { ...base, state: "display_unavailable" })).toBe(
    "Mac · Agents can use its screen",
  );
  expect(machineRunsOnMeta(t, { ...base, state: "consent_required" }, true)).toBe(
    "This computer · Mac · Agents can use its screen",
  );
  expect(machineUnavailableLabel(t, { state: "online" })).toBeNull();
  expect(machineUnavailableLabel(t, { state: "display_unavailable" })).toBeNull();
  expect(machineRunsOnMeta(t, { ...base, state: "offline" })).toBe("Offline");
  expect(machineRunsOnMeta(t, { ...base, state: "reconnecting" })).toBe("Reconnecting");
  expect(machineRunsOnMeta(t, { ...base, state: "enrolling" })).toBe("Unavailable");
});

test("a new chat starts on the person's own default, then the workspace's", () => {
  const settings = { defaultExecutionTarget: { kind: "machine", targetSandboxId: "box" } };
  expect(workspaceDefaultMachine(settings)).toEqual({ kind: "machine", targetSandboxId: "box" });
  expect(workspaceDefaultMachine({ defaultExecutionTarget: { kind: "machine" } })).toBeNull();
  expect(newChatDefaultMachine(null, settings)).toEqual({
    kind: "machine",
    targetSandboxId: "box",
  });
  expect(newChatDefaultMachine({ kind: "managed" }, settings)).toEqual({ kind: "managed" });
  expect(newChatDefaultMachine(undefined, undefined)).toBeNull();
});
