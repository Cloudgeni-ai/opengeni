import { describe, expect, test } from "bun:test";
import { resolveWorkspaceBusySend } from "../src/index";

describe("resolveWorkspaceBusySend", () => {
  test("a workspace that never saved the setting steers", () => {
    expect(resolveWorkspaceBusySend(undefined)).toBe("steer");
    expect(resolveWorkspaceBusySend(null)).toBe("steer");
    expect(resolveWorkspaceBusySend({})).toBe("steer");
    expect(resolveWorkspaceBusySend({ memoryEnabled: true })).toBe("steer");
  });

  test("an invalid value steers", () => {
    expect(resolveWorkspaceBusySend({ busySend: "later" })).toBe("steer");
    expect(resolveWorkspaceBusySend({ busySend: 1 })).toBe("steer");
  });

  test("a saved choice is kept", () => {
    expect(resolveWorkspaceBusySend({ busySend: "queue" })).toBe("queue");
    expect(resolveWorkspaceBusySend({ busySend: "steer" })).toBe("steer");
  });
});
