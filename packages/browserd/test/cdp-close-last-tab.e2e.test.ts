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
      // Closing only what was opened never gathers blank tabs.
      for (const target of await driver.listTargets())
        if (target.url === url) await driver.closeTarget(target.id);
      for (let round = 0; round < 3; round += 1) {
        const opened = await driver.openTarget(url);
        const remaining = await driver.closeTarget(opened.target.id);
        expect(remaining.map((target) => target.url)).toEqual(["about:blank"]);
      }
      // Closed at the same moment, no tab counts on another that is going too.
      for (const count of [2, 3]) {
        for (let opened = 0; opened < count; opened += 1) await driver.openTarget(url);
        const tabs = await driver.listTargets();
        await Promise.all(tabs.map((target) => driver.closeTarget(target.id)));
        await Bun.sleep(1_000);
        expect((await driver.listTargets()).map((target) => target.url)).toEqual(["about:blank"]);
      }
      // The blank tab itself can be closed too: a new one takes its place.
      const [blank] = await driver.listTargets();
      const replaced = await driver.closeTarget(blank!.id);
      expect(replaced.map((target) => target.url)).toEqual(["about:blank"]);
      expect(replaced[0]!.id).not.toBe(blank!.id);
      await Bun.sleep(1_000);
      expect(await driver.listTargets()).toHaveLength(1);
      expect(await driver.ownedProcessIdentity()).toEqual(browser);
    } finally {
      await driver.close();
      server.stop(true);
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);
