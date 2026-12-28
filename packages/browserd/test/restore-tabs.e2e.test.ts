import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserObservation, InteractionSemanticNodeValue } from "@opengeni/contracts";
import { AgentBrowserDriver, ManagedBrowserRunner, restoreTabs } from "../src";
import { CdpConnection } from "../src/cdp";
import { managedChromeArguments } from "../src/runner/chrome-arguments";

const e2e =
  process.env.OPENGENI_BROWSERD_E2E === "1" || process.env.OPENGENI_BROWSERD_HEADED_E2E === "1"
    ? test
    : test.skip;
const headed = process.env.OPENGENI_BROWSERD_HEADED_E2E === "1";

function pages() {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const label = new URL(request.url).pathname.slice(1);
      return new Response(`<!doctype html><title>${label}</title><h1>Saved ${label}</h1>`, {
        headers: { "content-type": "text/html" },
      });
    },
  });
}

function names(observation: BrowserObservation): string[] {
  const found: string[] = [];
  if (observation.semantic?.kind !== "snapshot") return found;
  const visit = (node: InteractionSemanticNodeValue) => {
    if (node.name) found.push(node.name);
    for (const child of node.children ?? []) visit(child);
  };
  for (const root of observation.semantic.roots) visit(root);
  return found;
}

// A checkpoint can hold a tab whose site stopped answering since (a host
// behind a stalled proxy, a black-holed address). Restoring it must not fail
// the whole browser: the tab stays open on the browser's error page for a
// server that took too long, with its URL, and every tab can be used at once.
e2e(
  "restoring a checkpoint keeps saved tabs whose server never answers",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-silent-restore-");
    const site = pages();
    // Accepts connections and never answers; records each page asked for.
    const requested: string[] = [];
    const silent = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(_socket, data) {
          const path = /^GET (\S+)/u.exec(data.toString())?.[1];
          if (path) requested.push(path);
        },
      },
    });
    const runner = await ManagedBrowserRunner.create({
      profileDirectory: join(directory, "profile"),
      headed,
      ...(process.env.OPENGENI_BROWSER_EXECUTABLE
        ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
        : {}),
    });
    const driver = new AgentBrowserDriver({
      browserSessionId: randomUUID(),
      controllerGeneration: randomUUID(),
      runner,
      navigationCommitTimeoutMs: 2_000,
    });
    try {
      const silentSelected = `http://127.0.0.1:${silent.port}/selected`;
      const silentOther = `http://127.0.0.1:${silent.port}/other`;
      const reachable = `${site.url.origin}/reachable`;
      await restoreTabs(driver, [
        { url: reachable, selected: false },
        { url: silentSelected, selected: true },
        { url: silentOther, selected: false },
      ]);
      const tabs = await driver.listTargets();
      expect(tabs).toHaveLength(3);
      const reachableTab = tabs.find((tab) => tab.url === reachable)!;
      expect(names(await driver.observe(reachableTab.id))).toContain("Saved reachable");
      // The kept tabs answer at once, on the browser's timed-out error page.
      const kept: string[] = [];
      for (const tab of tabs.filter((candidate) => candidate.id !== reachableTab.id)) {
        const started = Date.now();
        const observation = await driver.observe(tab.id);
        expect(Date.now() - started).toBeLessThan(5_000);
        expect(observation.target.url).toBe("chrome-error://chromewebdata/");
        kept.push((await driver.errorPageUrl(tab.id)) ?? "");
      }
      expect(kept.sort()).toEqual([silentOther, silentSelected].sort());
      // They stay there: the browser does not reload an error page by itself,
      // which would ask the silent server again and hold every read.
      await Bun.sleep(4_000);
      for (const tab of tabs) {
        const started = Date.now();
        await driver.observe(tab.id);
        expect(Date.now() - started).toBeLessThan(5_000);
      }
      // Each saved page was asked for once; keeping the tab never asks the
      // silent server again.
      expect(requested.sort()).toEqual(["/other", "/selected"]);
      // The next checkpoint keeps every saved page.
      const snapshot = await driver.runtimeSnapshot();
      expect(snapshot.tabs).toContainEqual({ url: silentSelected, selected: true });
      expect(snapshot.tabs).toContainEqual({ url: silentOther, selected: false });
      expect(snapshot.tabs).toContainEqual({ url: reachable, selected: false });
      // Opening a tab outside restore still fails on a server that never answers.
      await expect(
        driver.openTarget(`http://127.0.0.1:${silent.port}/opened`),
      ).rejects.toMatchObject({ code: "timeout", failureReason: "destination_not_answered" });
    } finally {
      await driver.close();
      silent.stop(true);
      site.stop(true);
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

// A checkpoint's profile comes back with the browser's own session restore,
// which reopens the saved tabs but loads a background tab only when it is
// shown. Restoring the checkpoint reuses those tabs; using one before the
// browser loaded it loads its page, as switching to it would, instead of
// reporting the tab as crashed.
e2e(
  "tabs a restored checkpoint reuses load on first use instead of reporting a crash",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-reused-restore-");
    const site = pages();
    const profileDirectory = join(directory, "profile");
    const executable = process.env.OPENGENI_BROWSER_EXECUTABLE ?? "chromium";
    const argumentsList = managedChromeArguments({
      platform: process.platform,
      windowed: headed,
      profileDirectory,
      proxyServer: null,
    });
    expect(argumentsList).toContain("--restore-last-session");
    const launch = async (urls: string[]) => {
      await rm(join(profileDirectory, "DevToolsActivePort"), { force: true });
      const browser = spawn(executable, [...argumentsList, ...urls], { stdio: "ignore" });
      const exited = new Promise((resolve) => browser.once("exit", resolve));
      let endpoint = "";
      for (let attempt = 0; attempt < 1_500 && !endpoint; attempt += 1) {
        const active = await readFile(join(profileDirectory, "DevToolsActivePort"), "utf8").catch(
          () => "",
        );
        const [port, path] = active.trim().split("\n");
        if (port && path) endpoint = `ws://127.0.0.1:${port}${path}`;
        else await Bun.sleep(10);
      }
      expect(endpoint).not.toBe("");
      return { browser, exited, endpoint };
    };
    const stop = async (running: Awaited<ReturnType<typeof launch>>) => {
      // A clean shutdown, as a suspend does, so the next launch restores the tabs.
      const connection = await CdpConnection.connect(running.endpoint);
      await connection.send("Browser.close").catch(() => undefined);
      connection.close();
      await running.exited;
    };
    const labels = ["front", "second", "third", "fourth", "fifth"];
    let running = await launch([`${site.url.origin}/front`]);
    try {
      const opener = await CdpConnection.connect(running.endpoint);
      for (const label of labels.slice(1)) {
        await opener.send("Target.createTarget", {
          url: `${site.url.origin}/${label}`,
          background: true,
        });
      }
      await Bun.sleep(1_000);
      opener.close();
      await stop(running);
      running = await launch([]);
      const endpoint = running.endpoint;
      const driver = new AgentBrowserDriver({
        browserSessionId: randomUUID(),
        controllerGeneration: randomUUID(),
        runner: {
          async run<T>(args: readonly string[]) {
            return (args[0] === "get" ? { cdpUrl: endpoint } : {}) as T;
          },
        },
      });
      try {
        await restoreTabs(
          driver,
          labels.map((label, index) => ({
            url: `${site.url.origin}/${label}`,
            selected: index === 0,
          })),
        );
        const tabs = await driver.listTargets();
        expect(tabs).toHaveLength(labels.length);
        const read = await Promise.all(
          tabs.map(async (tab) => names(await driver.observe(tab.id))),
        );
        for (const label of labels) {
          expect(read.some((found) => found.includes(`Saved ${label}`))).toBe(true);
        }
      } finally {
        await driver.close().catch(() => undefined);
        await stop(running);
      }
    } finally {
      running.browser.kill("SIGKILL");
      site.stop(true);
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);
