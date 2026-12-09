import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserActionCommand, BrowserObservation } from "@opengeni/contracts";
import { BrowserInteractionController } from "@opengeni/interaction";
import { AgentBrowserDriver, BrowserSupervisor, ManagedBrowserRunner } from "../src";

const e2e = process.env.OPENGENI_BROWSERD_E2E === "1" ? test : test.skip;

// Every page here polls its server and keeps one request open forever, as
// live consoles and dashboards do, so its network never goes idle.
const livePage = (name: string) => `<!doctype html><title>Page ${name}</title>
<h1>Page ${name}</h1>
<button onclick="fetch('/mutate?page=${name}',{method:'POST'})">Grant access</button>
<script>
setInterval(()=>fetch('/tick').catch(()=>{}),150);
fetch('/hang').catch(()=>{});
</script>`;

const spaPage = `<!doctype html><title>Wizard</title>
<h1>Step 1</h1>
<button onclick="history.pushState({},'','/spa/2');render()">Next</button>
<script>
function render(){document.querySelector('h1').textContent='Step '+location.pathname.split('/').pop()}
addEventListener('popstate',render);
render();
setInterval(()=>fetch('/tick').catch(()=>{}),150);
</script>`;

e2e(
  "navigation completes only once its page committed, and never-idle pages say so",
  async () => {
    const mutations: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/mutate") {
          mutations.push(url.searchParams.get("page") ?? "?");
          return new Response("ok");
        }
        if (url.pathname === "/tick") return new Response("tick");
        if (url.pathname === "/hang") return await new Promise<Response>(() => {});
        // An HTTP error status with no body: the browser shows its own page
        // naming the status.
        if (url.pathname === "/status/500") return new Response(null, { status: 500 });
        if (url.pathname.startsWith("/spa/"))
          return new Response(spaPage, { headers: { "content-type": "text/html" } });
        if (url.pathname.startsWith("/slow/")) await Bun.sleep(1_500);
        const name = url.pathname.split("/").pop() || "a";
        return new Response(livePage(name), { headers: { "content-type": "text/html" } });
      },
    });
    const directory = await mkdtemp("/tmp/ogb-navigation-commit-");
    const browserSessionId = randomUUID();
    const controllerGeneration = `controller-${randomUUID()}`;
    const runner = await ManagedBrowserRunner.create({
      profileDirectory: join(directory, "profile"),
      headed: false,
      ...(process.env.OPENGENI_BROWSER_EXECUTABLE
        ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
        : {}),
    });
    const driver = new AgentBrowserDriver({ browserSessionId, controllerGeneration, runner });
    const controller = new BrowserInteractionController({
      browserSessionId,
      controllerGeneration,
      driver,
    });
    const origin = `http://127.0.0.1:${server.port}`;
    const run = async (action: BrowserActionCommand["action"]) => {
      const observation: BrowserObservation = await driver.observe(targetId);
      return await controller.run({
        protocolVersion: 1,
        operationId: randomUUID(),
        browserSessionId,
        controllerGeneration,
        targetId,
        expectedTargetGeneration: observation.target.targetGeneration,
        expectedDocumentGeneration: observation.target.documentGeneration!,
        expectedFrameId: observation.frameId!,
        actor: { kind: "human", subjectId: "navigation-commit-fixture" },
        action,
      });
    };
    const heading = async () =>
      (await driver.observe(targetId)).semantic?.kind === "snapshot"
        ? JSON.stringify((await driver.observe(targetId)).semantic).match(/Step \d|Page \w+/)?.[0]
        : undefined;
    let targetId = "";
    try {
      targetId = (await driver.start(`${origin}/page/a`)).target.id;

      // network_idle on a page that never idles: the page loaded, so the wait
      // ends at its timeout and the batch carries on, and the receipt says the
      // network was still busy instead of reporting an idle network.
      const started = Date.now();
      const idle = await run({
        type: "batch",
        actions: [
          { type: "navigate", url: `${origin}/page/b` },
          { type: "wait", condition: "network_idle", timeoutMs: 2_000 },
          { type: "hover", locator: { kind: "role", role: "button", name: "Grant access" } },
        ],
      });
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
      expect(idle.error ?? null).toBeNull();
      expect(idle.state).toBe("completed");
      expect(idle.notes).toEqual([
        {
          actionIndex: 1,
          kind: "network_busy",
          message: expect.stringContaining("its network was still busy after 2 s"),
        },
      ]);
      expect(idle.observation?.target.url).toBe(`${origin}/page/b`);
      expect(await heading()).toBe("Page b");

      // waitUntil 'load' on the same kind of page completes on the new page.
      const loaded = await run({
        type: "batch",
        actions: [
          { type: "navigate", url: `${origin}/page/c` },
          { type: "wait", condition: "load" },
        ],
      });
      expect(loaded.error ?? null).toBeNull();
      expect(loaded.state).toBe("completed");
      expect(loaded.observation?.target.url).toBe(`${origin}/page/c`);

      // An action after a slow navigation resolves its element in the page
      // the navigation committed, never in the page it left.
      const clicked = await run({
        type: "batch",
        actions: [
          { type: "navigate", url: `${origin}/slow/d` },
          { type: "click", locator: { kind: "role", role: "button", name: "Grant access" } },
        ],
      });
      expect(clicked.error ?? null).toBeNull();
      expect(clicked.state).toBe("completed");
      for (let index = 0; index < 40 && mutations.length === 0; index += 1) await Bun.sleep(50);
      await Bun.sleep(300);
      expect(mutations).toEqual(["d"]);

      // Soft navigations: pushState entries and fragments commit within the
      // document, and history steps wait for the entry they asked for.
      expect((await run({ type: "navigate", url: `${origin}/spa/1` })).state).toBe("completed");
      const next = await run({
        type: "click",
        locator: { kind: "role", role: "button", name: "Next" },
      });
      expect(next.state).toBe("completed");
      expect(next.observation?.target.url).toBe(`${origin}/spa/2`);
      expect(await heading()).toBe("Step 2");
      const back = await run({ type: "history", direction: "back" });
      expect(back.error ?? null).toBeNull();
      expect(back.observation?.target.url).toBe(`${origin}/spa/1`);
      expect(await heading()).toBe("Step 1");
      const forward = await run({ type: "history", direction: "forward" });
      expect(forward.error ?? null).toBeNull();
      expect(forward.observation?.target.url).toBe(`${origin}/spa/2`);
      expect(await heading()).toBe("Step 2");
      const fragment = await run({ type: "navigate", url: `${origin}/spa/2#details` });
      expect(fragment.error ?? null).toBeNull();
      expect(fragment.state).toBe("completed");
      expect(await heading()).toBe("Step 2");

      // Back across documents, from the single-page app to a live page.
      const across = await run({
        type: "batch",
        actions: [
          { type: "history", direction: "back" },
          { type: "history", direction: "back" },
          { type: "history", direction: "back" },
        ],
      });
      expect(across.error ?? null).toBeNull();
      expect(across.observation?.target.url).toBe(`${origin}/slow/d`);
      expect(await heading()).toBe("Page d");

      // A server that answered with an HTTP error status gave the page its
      // answer: navigate completes on the page naming that status.
      const status = await run({ type: "navigate", url: `${origin}/status/500` });
      expect(status.error ?? null).toBeNull();
      expect(status.state).toBe("completed");
      // The tab shows the browser's own page, whose text names the status.
      expect(status.observation?.target.url).toStartWith("chrome-error:");
      expect(JSON.stringify(status.observation?.semantic)).toContain("HTTP ERROR 500");

      // A page no server answered fails, and its failure shows the error page
      // the tab committed for it, not the page it left.
      const freed = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
      const refused = `http://127.0.0.1:${freed.port}/refused`;
      freed.stop(true);
      const failed = await run({ type: "navigate", url: refused });
      // The request went out, so the outcome stays conservative.
      expect(failed.state).toBe("outcome_unknown");
      expect(failed.error?.message).toContain("net::ERR_CONNECTION_REFUSED");
      expect(failed.observation?.target.url).toStartWith("chrome-error:");
      expect(JSON.stringify(failed.observation?.semantic)).toContain("ERR_CONNECTION_REFUSED");
    } finally {
      await driver.close();
      server.stop(true);
      await rm(directory, { recursive: true, force: true });
    }
  },
  90_000,
);

e2e(
  "navigating to a file the browser downloads completes and keeps the tab on its page",
  async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const url = new URL(request.url);
        // A document link that answers with a file to save, as document
        // archives do with `?download=true`.
        if (url.pathname === "/document.pdf")
          return new Response("%PDF-1.4\n%%EOF\n", {
            headers: {
              "content-type": "application/pdf",
              "content-disposition": 'attachment; filename="document.pdf"',
            },
          });
        return new Response(livePage("list"), { headers: { "content-type": "text/html" } });
      },
    });
    const root = await mkdtemp("/tmp/ogb-navigation-download-");
    const supervisor = await BrowserSupervisor.open({ rootDirectory: root, maxSessions: 1 });
    const origin = `http://127.0.0.1:${server.port}`;
    const browserSessionId = randomUUID();
    const controllerGeneration = randomUUID();
    const reference = { browserSessionId, controllerGeneration };
    try {
      const status = await supervisor.createSession({
        ...reference,
        headed: false,
        transport: { kind: "managed", engine: "chromium" },
        ...(process.env.OPENGENI_BROWSER_EXECUTABLE
          ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
          : {}),
        initialUrl: `${origin}/list`,
      });
      const targetId = status.observation!.target.id;
      const files = ["/document.pdf", "/document.pdf?download=true"];
      for (const file of files) {
        const observation = await supervisor.observe(reference, targetId);
        const downloaded = await supervisor.action({
          protocolVersion: 1,
          operationId: randomUUID(),
          browserSessionId,
          controllerGeneration,
          targetId,
          expectedTargetGeneration: observation.target.targetGeneration,
          expectedDocumentGeneration: observation.target.documentGeneration!,
          expectedFrameId: observation.frameId!,
          actor: { kind: "human", subjectId: "navigation-download-fixture" },
          action: { type: "navigate", url: `${origin}${file}` },
        });
        // The browser saved the file instead of showing it. The navigation
        // did what was asked, as a click on a download link does.
        expect(downloaded.error ?? null).toBeNull();
        expect(downloaded.state).toBe("completed");
        expect(downloaded.observation?.target.url).toBe(`${origin}/list`);
      }
      // Each file is among the session's downloads, ready to read.
      let downloads = await supervisor.listDownloads(reference);
      for (
        let attempt = 0;
        attempt < 100 &&
        (downloads.length < files.length ||
          downloads.some((download) => download.status !== "completed"));
        attempt++
      ) {
        await Bun.sleep(100);
        downloads = await supervisor.listDownloads(reference);
      }
      expect(downloads.map((download) => download.status)).toEqual(["completed", "completed"]);
    } finally {
      await supervisor.close();
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
  90_000,
);

e2e(
  "a browser opens on its first page even when that page fails to load",
  async () => {
    const root = await mkdtemp("/tmp/ogb-open-error-");
    const supervisor = await BrowserSupervisor.open({ rootDirectory: root, maxSessions: 3 });
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(null, { status: 503 }),
    });
    const freed = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const refused = `http://127.0.0.1:${freed.port}/`;
    freed.stop(true);
    // Accepts connections and never answers, like a sign-in redirect whose
    // next hop hangs behind a stalled proxy.
    const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const redirecting = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response(null, {
          status: 307,
          headers: { location: `http://127.0.0.1:${silent.port}/login` },
        }),
    });
    const open = (initialUrl: string) => ({
      browserSessionId: randomUUID(),
      controllerGeneration: randomUUID(),
      headed: false,
      transport: { kind: "managed" as const, engine: "chromium" as const },
      ...(process.env.OPENGENI_BROWSER_EXECUTABLE
        ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
        : {}),
      initialUrl,
    });
    try {
      // The session and its tab exist, and the tab shows what went wrong.
      const status = await supervisor.createSession(open(`http://127.0.0.1:${server.port}/`));
      expect(status.observation.target.url).toStartWith("chrome-error:");
      expect(JSON.stringify(status.observation.semantic)).toContain("HTTP ERROR 503");
      // The site answered with its status: that is a page, not a load error.
      expect(status.notice ?? "").not.toContain("did not load");
      const unreachable = await supervisor.createSession(open(refused));
      expect(unreachable.observation.target.url).toStartWith("chrome-error:");
      expect(JSON.stringify(unreachable.observation.semantic)).toContain("ERR_CONNECTION_REFUSED");
      // The result names the load error in plain words.
      expect(unreachable.notice).toContain(
        "initialUrl did not load (net::ERR_CONNECTION_REFUSED); the tab shows the browser's error page.",
      );
      // A first page whose server (here the end of a redirect) never answers
      // still opens the browser, on the browser's timed-out error page, and
      // the tab answers at once.
      const initialUrl = `http://127.0.0.1:${redirecting.port}/protected`;
      const unanswered = await supervisor.createSession(open(initialUrl));
      expect(unanswered.observation.target.url).toStartWith("chrome-error:");
      expect(unanswered.notice).toContain(
        "initialUrl did not load (net::ERR_TIMED_OUT); the tab shows the browser's error page.",
      );
      const started = Date.now();
      const tabs = await supervisor.listTargets(unanswered);
      expect(tabs).toHaveLength(1);
      await supervisor.observe(unanswered, tabs[0]!.id);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await supervisor.close();
      server.stop(true);
      redirecting.stop(true);
      silent.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);
