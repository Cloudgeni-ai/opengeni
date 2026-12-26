import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { AgentBrowserDriver, ManagedBrowserRunner } from "../src";

const e2e = process.env.OPENGENI_BROWSERD_E2E === "1" ? test : test.skip;

// Chrome with a window quits when its last tab closes, so run this headed too
// (OPENGENI_BROWSERD_HEADED_E2E=1).
e2e(
  "a browser whose only tab was closed keeps running and opens the next tab",
  async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response("<!doctype html><title>Page</title><p>Page</p>", {
          headers: { "content-type": "text/html" },
        }),
    });
    const url = `http://127.0.0.1:${server.port}/`;
    const directory = await mkdtemp("/tmp/ogb-last-tab-");
    const runner = await ManagedBrowserRunner.create({
      profileDirectory: join(directory, "profile"),
      headed: process.env.OPENGENI_BROWSERD_HEADED_E2E === "1",
      ...(process.env.OPENGENI_BROWSER_EXECUTABLE
        ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
        : {}),
    });
    const driver = new AgentBrowserDriver({
      browserSessionId: randomUUID(),
      controllerGeneration: randomUUID(),
      runner,
    });
    try {
      await driver.start(url);
      const browser = await driver.ownedProcessIdentity();
      for (let round = 0; round < 3; round += 1) {
        let remaining = await driver.listTargets();
        for (const target of [...remaining]) remaining = await driver.closeTarget(target.id);
        expect(remaining.map((target) => target.url)).toEqual(["about:blank"]);
        // Time for a quitting browser to end its connection.
        await Bun.sleep(1_000);
        const opened = await driver.openTarget(url);
        expect(opened.target.url).toBe(url);
      }
      expect(await driver.ownedProcessIdentity()).toEqual(browser);
    } finally {
      await driver.close();
      server.stop(true);
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);
