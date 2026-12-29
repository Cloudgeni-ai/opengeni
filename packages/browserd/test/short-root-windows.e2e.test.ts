import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shortControllerRoot } from "../src/short-root";
import { BrowserSupervisor } from "../src/supervisor";

const enabled = process.env.OPENGENI_BROWSERD_E2E === "1" && process.platform === "win32";

test.skipIf(!enabled)(
  "Chrome starts in a profile folder too deep for it, reached through the short root",
  async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "bsr-")));
    // With "\sessions\<id>\profile" added, the profile path is over 260 characters.
    let scope = join(base, "scopes");
    while (scope.length < 210) scope = join(scope, "d".repeat(Math.min(60, 214 - scope.length)));
    await mkdir(scope, { recursive: true });
    const root = join(scope, "state");
    const rootDirectory = await shortControllerRoot(root, join(base, "l"));
    const supervisor = await BrowserSupervisor.open({ rootDirectory });
    const session = {
      browserSessionId: randomUUID(),
      controllerGeneration: randomUUID(),
      headed: false,
      transport: { kind: "managed" as const, engine: "chromium" as const },
      initialUrl: "data:text/html,<title>Deep</title>",
    };
    const profile = join(root, "sessions", session.browserSessionId, "profile");
    try {
      expect(profile.length).toBeGreaterThan(260);
      await supervisor.createSession(session);
      // The profile is in the deep folder itself, not only behind the link.
      expect((await lstat(join(profile, "Default"))).isDirectory()).toBe(true);
      await supervisor.endSession(session, { removeState: true });
      await expect(lstat(profile)).rejects.toThrow("ENOENT");
    } finally {
      await supervisor.close();
      await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    }
  },
  120_000,
);
