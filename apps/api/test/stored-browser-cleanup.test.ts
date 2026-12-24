import type { AccessGrant, BrowserSession, Session } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import { expect, spyOn, test } from "bun:test";
import type { BrowserPlacements } from "../src/routes/browser-sessions/placements";
import { createStoredBrowserCleanup } from "../src/routes/browser-sessions/stored-browsers";

test("a failed pass is tried again at the next browser, a finished one waits its turn", async () => {
  const outcomes = ["fail", "finish"];
  let passes = 0;
  const placements = {
    withBrowserPlacement: async () => {
      if (outcomes[passes++] === "fail") throw new Error("machine went offline");
      return 0;
    },
  } as unknown as BrowserPlacements;
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const cleanUp = createStoredBrowserCleanup({} as ApiRouteDeps, placements);
    const session = {
      workspaceId: crypto.randomUUID(),
      placement: { kind: "connected_machine", sandboxId: crypto.randomUUID() },
      controller: null,
    } as unknown as BrowserSession;
    const open = async () => await cleanUp({} as AccessGrant, {} as Session, session);
    // A second browser opened during a pass does not start another.
    await Promise.all([open(), open()]);
    expect(passes).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    await open();
    expect(passes).toBe(2);
    await open();
    expect(passes).toBe(2);
  } finally {
    warn.mockRestore();
  }
});
