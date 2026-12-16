import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type {
  BrowserActionCommand,
  BrowserObservation,
  InteractionSemanticNodeValue,
} from "@opengeni/contracts";
import { BrowserInteractionController } from "@opengeni/interaction";
import {
  AgentBrowserDriver,
  ManagedBrowserRunner,
  BrowserSupervisor,
  imageDimensions,
  restoreTabs,
} from "../src";
import { CdpConnection, CdpProtocolError, type CdpSendOptions } from "../src/cdp";

const e2e = process.env.OPENGENI_BROWSERD_E2E === "1" ? test : test.skip;
const headedE2e = process.env.OPENGENI_BROWSERD_HEADED_E2E === "1" ? test : test.skip;
const chromiumE2e =
  process.env.OPENGENI_BROWSERD_E2E === "1" || process.env.OPENGENI_BROWSERD_HEADED_E2E === "1"
    ? test
    : test.skip;

e2e(
  "replaces existing editable text and honors select-all on the browser platform",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-replace-text-");
    const runner = await ManagedBrowserRunner.create({
      profileDirectory: join(directory, "profile"),
      headed: false,
      ...(process.env.OPENGENI_BROWSER_EXECUTABLE
        ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
        : {}),
    });
    const driver = new AgentBrowserDriver({
      browserSessionId: randomUUID(),
      controllerGeneration: `controller-${randomUUID()}`,
      runner,
    });
    try {
      let observation = await driver.start(
        dataUrl(`<!doctype html>
        <input aria-label="Input" value="first">
        <textarea aria-label="Textarea">first</textarea>
        <div contenteditable role="textbox" aria-label="Rich text">first</div>
        <output></output>
        <script>
          document.addEventListener('input', event => {
            document.querySelector('output').textContent = 'Received: ' +
              (event.target.value ?? event.target.textContent);
          });
        </script>`),
      );
      for (const name of ["Input", "Textarea", "Rich text"]) {
        const locator = { kind: "role", role: "textbox", name } as const;
        for (const value of ["replacement", "", "Norwegian æøå 🦊"]) {
          observation = await driver.dispatch(
            command(observation, {
              type: "fill",
              locator,
              value,
            }),
          );
          expect(names(observation)).toContain(`Received: ${value}`.trimEnd());
        }
        observation = await driver.dispatch(
          command(observation, {
            type: "press",
            locator,
            key: "Mod+A",
          }),
        );
        observation = await driver.dispatch(
          command(observation, {
            type: "type",
            locator,
            text: "selected replacement",
          }),
        );
        expect(names(observation)).toContain("Received: selected replacement");
      }
    } finally {
      await driver.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

e2e(
  "runs one batch across a page load, a late element and a form that enables late",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-locator-wait-");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const page =
          new URL(request.url).pathname === "/account"
            ? `<!doctype html><title>Account</title><main></main>
              <script>
                setTimeout(() => {
                  const edit = document.createElement("button");
                  edit.textContent = "Edit billing";
                  edit.onclick = () => {
                    document.querySelector("main").innerHTML =
                      '<label>Seats <input disabled></label><button disabled>Save changes</button><output></output>';
                    const [input, save] = [document.querySelector("input"), document.querySelector("button")];
                    save.onclick = () => { document.querySelector("output").textContent = "Saved " + input.value; };
                    setTimeout(() => { input.disabled = false; save.disabled = false; }, 400);
                  };
                  document.querySelector("main").append(edit);
                }, 300);
              </script>`
            : `<!doctype html><title>Accounts</title><a href="/account">Birch Holdings</a>`;
        return new Response(page, { headers: { "content-type": "text/html" } });
      },
    });
    const runner = await ManagedBrowserRunner.create({
      profileDirectory: join(directory, "profile"),
      headed: false,
      ...(process.env.OPENGENI_BROWSER_EXECUTABLE
        ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
        : {}),
    });
    const driver = new AgentBrowserDriver({
      browserSessionId: randomUUID(),
      controllerGeneration: `controller-${randomUUID()}`,
      runner,
    });
    try {
      const initial = await driver.start(String(server.url));
      const observation = await driver.dispatch(
        command(initial, {
          type: "batch",
          actions: [
            { type: "click", locator: { kind: "role", role: "link", name: "Birch Holdings" } },
            { type: "click", locator: { kind: "role", role: "button", name: "Edit billing" } },
            { type: "fill", locator: { kind: "label", text: "Seats" }, value: "21" },
            { type: "click", locator: { kind: "role", role: "button", name: "Save changes" } },
          ],
        }),
      );
      expect(names(observation)).toContain("Saved 21");
    } finally {
      await driver.close();
      server.stop(true);
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

e2e(
  "a fenced action's locator wait stops at a navigation instead of acting on the next document",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-locator-wait-fence-");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const page =
          new URL(request.url).pathname === "/next"
            ? `<!doctype html><title>Next</title>
              <input id="next" aria-label="Next field" oninput="document.querySelector('output').textContent = 'Got ' + this.value"><output></output>`
            : `<!doctype html><title>Start</title>
              <button onclick="setTimeout(() => { location.href = '/next'; }, 1000)">Go later</button>`;
        return new Response(page, { headers: { "content-type": "text/html" } });
      },
    });
    const runner = await ManagedBrowserRunner.create({
      profileDirectory: join(directory, "profile"),
      headed: false,
      ...(process.env.OPENGENI_BROWSER_EXECUTABLE
        ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
        : {}),
    });
    const driver = new AgentBrowserDriver({
      browserSessionId: randomUUID(),
      controllerGeneration: `controller-${randomUUID()}`,
      runner,
    });
    const goLater = { kind: "role", role: "button", name: "Go later" } as const;
    const restart = async () => {
      const observation = await driver.dispatch(
        command(await driver.observe(initial.target.id), {
          type: "navigate",
          url: String(server.url),
        }),
      );
      return observation!;
    };
    const afterNavigation = async () => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const observation = await driver.observe(initial.target.id);
        if (new URL(observation.target.url).pathname === "/next") return observation;
        await Bun.sleep(50);
      }
      throw new Error("the page did not navigate");
    };
    let initial!: BrowserObservation;
    try {
      initial = await driver.start(String(server.url));
      for (const locator of [
        { kind: "css", selector: "#next" },
        { kind: "label", text: "Next field" },
      ] as const) {
        const start = await restart();
        await expect(
          driver.dispatch(
            command(start, {
              type: "batch",
              fenceEachAction: true,
              actions: [
                { type: "click", locator: goLater },
                { type: "fill", locator, value: "crossed" },
              ],
            }),
          ),
        ).rejects.toMatchObject({
          code: "outcome_unknown",
          message: expect.stringContaining("document_stale"),
        });
        expect(names(await afterNavigation())).not.toContain("Got crossed");
      }

      const clicked = await driver.dispatch(
        command(await restart(), { type: "click", locator: goLater }),
      );
      await expect(
        driver.dispatch(
          command(clicked!, {
            type: "fill",
            locator: { kind: "css", selector: "#next" },
            value: "crossed",
          }),
        ),
      ).rejects.toMatchObject({ code: "document_stale" });
      expect(names(await afterNavigation())).not.toContain("Got crossed");

      // Without fenceEachAction, a later action still follows the page.
      const followed = await driver.dispatch(
        command(await restart(), {
          type: "batch",
          actions: [
            { type: "click", locator: goLater },
            { type: "fill", locator: { kind: "css", selector: "#next" }, value: "crossed" },
          ],
        }),
      );
      expect(names(followed!)).toContain("Got crossed");
    } finally {
      await driver.close();
      server.stop(true);
      await rm(directory, { recursive: true, force: true });
    }
  },
  90_000,
);

e2e(
  "counts a page's own failed request but not the browser's missing-icon fetch",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-icon-failure-");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname === "/") {
          return new Response(
            '<!doctype html><title>Icons</title><link rel="icon" href="/brand.png"><img src="/missing.png" alt="Missing">',
            { headers: { "content-type": "text/html" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    const runner = await ManagedBrowserRunner.create({
      profileDirectory: join(directory, "profile"),
      headed: false,
      ...(process.env.OPENGENI_BROWSER_EXECUTABLE
        ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
        : {}),
    });
    const driver = new AgentBrowserDriver({
      browserSessionId: randomUUID(),
      controllerGeneration: `controller-${randomUUID()}`,
      runner,
    });
    try {
      let observation = await driver.start(`http://127.0.0.1:${server.port}/`);
      // The icon fetches (declared and /favicon.ico) settle after load.
      await Bun.sleep(1_000);
      observation = await driver.observe(observation.target.id);
      expect(observation.diagnostics.failedRequestCount).toBe(1);
      const diagnostics = await driver.debug(observation.target.id);
      const failed = diagnostics.entries.filter((entry) => entry.kind === "failed_request");
      expect(failed.map((entry) => new URL(entry.url!).pathname)).toEqual(["/missing.png"]);
    } finally {
      await driver.close();
      server.stop(true);
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

e2e(
  "an explicit load wait returns only after slow subresources and load handlers finish",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-load-wait-");
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname === "/slow.png") {
          await Bun.sleep(1_500);
          return new Response(png, { headers: { "content-type": "image/png" } });
        }
        return new Response(
          `<!doctype html><title>Load wait</title><p id="state">Loading</p>
          <img src="/slow.png" alt="Slow">
          <script>addEventListener("load", () => { state.textContent = "Loaded"; });</script>`,
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const runner = await ManagedBrowserRunner.create({
      profileDirectory: join(directory, "profile"),
      headed: false,
      ...(process.env.OPENGENI_BROWSER_EXECUTABLE
        ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
        : {}),
    });
    const driver = new AgentBrowserDriver({
      browserSessionId: randomUUID(),
      controllerGeneration: `controller-${randomUUID()}`,
      runner,
    });
    try {
      let observation = await driver.start("about:blank");
      observation = await driver.dispatch(
        command(observation, { type: "navigate", url: `http://127.0.0.1:${server.port}/` }),
      );
      observation = await driver.dispatch(
        command(observation, { type: "wait", condition: "load" }),
      );
      expect(names(observation)).toContain("Loaded");
    } finally {
      await driver.close();
      server.stop(true);
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

e2e(
  "a browser started on about:blank shows a blank page, not the browser's startup page",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-blank-start-");
    const runner = await ManagedBrowserRunner.create({
      profileDirectory: join(directory, "profile"),
      headed: false,
      ...(process.env.OPENGENI_BROWSER_EXECUTABLE
        ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
        : {}),
    });
    const driver = new AgentBrowserDriver({
      browserSessionId: randomUUID(),
      controllerGeneration: `controller-${randomUUID()}`,
      runner,
    });
    try {
      const observation = await driver.start("about:blank");
      expect(observation.target.url).toBe("about:blank");
      const tabs = (await driver.listTargets()).filter((target) => target.kind === "page");
      expect(tabs.map((tab) => [tab.id, tab.url])).toEqual([
        [observation.target.id, "about:blank"],
      ]);
    } finally {
      await driver.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

headedE2e(
  "parks an idle windowed browser so its animated page stops rendering, and presents it for the next use",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-park-");
    const runner = await ManagedBrowserRunner.create({
      profileDirectory: join(directory, "profile"),
      headed: true,
      ...(process.env.OPENGENI_BROWSER_EXECUTABLE
        ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
        : {}),
    });
    const driver = new AgentBrowserDriver({
      browserSessionId: randomUUID(),
      controllerGeneration: `controller-${randomUUID()}`,
      runner,
      focusEmulation: true,
      parkIdleWindowsAfterMs: 500,
    });
    // Timers keep running in a hidden page; animation frames do not.
    const page = dataUrl(`<!doctype html><title>Animated</title>
      <div style="width:80px;height:80px;background:red;animation:spin 1s linear infinite"></div>
      <output>pending</output>
      <style>@keyframes spin { to { transform: rotate(360deg) } }</style>
      <script>
        let frames = 0;
        const tick = () => { frames += 1; requestAnimationFrame(tick); };
        requestAnimationFrame(tick);
        setInterval(() => {
          document.querySelector('output').textContent = 'State ' + document.visibilityState + ' ' + frames;
        }, 100);
      </script>`);
    const state = async (targetId: string) => {
      const text = names(await driver.observe(targetId)).find((name) => name.startsWith("State "));
      const [, visibility, frames] = (text ?? "State unknown -1").split(" ");
      return { visibility, frames: Number(frames) };
    };
    try {
      const started = await driver.start(page);
      const targetId = started.target.id;
      await Bun.sleep(400);
      expect((await state(targetId)).visibility).toBe("visible");
      // Nothing uses the browser: its window parks and the page stops drawing.
      await Bun.sleep(1_500);
      const parked = await state(targetId);
      expect(parked.visibility).toBe("hidden");
      await Bun.sleep(600);
      expect((await state(targetId)).frames).toBe(parked.frames);
      // A parked page still answers screenshots.
      const shot = await driver.captureScreenshot(targetId);
      expect(shot.data.byteLength).toBeGreaterThan(0);
      // The next use presents the window again before it acts.
      const release = await driver.acquirePresence();
      try {
        await Bun.sleep(400);
        const presented = await state(targetId);
        expect(presented.visibility).toBe("visible");
        expect(presented.frames).toBeGreaterThan(parked.frames);
        // Held: the window never parks while in use.
        await Bun.sleep(1_200);
        expect((await state(targetId)).visibility).toBe("visible");
      } finally {
        release();
      }
    } finally {
      await driver.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  40_000,
);

headedE2e(
  "opens a slow-response tab without applying the blank-document creation deadline to navigation",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-slow-tab-");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        await Bun.sleep(6_200);
        return new Response("<!doctype html><title>Slow tab</title><button>Ready</button>", {
          headers: { "content-type": "text/html" },
        });
      },
    });
    const runner = await ManagedBrowserRunner.create({
      profileDirectory: join(directory, "profile"),
      headed: true,
      ...(process.env.OPENGENI_BROWSER_EXECUTABLE
        ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
        : {}),
    });
    const driver = new AgentBrowserDriver({
      browserSessionId: randomUUID(),
      controllerGeneration: `controller-${randomUUID()}`,
      runner,
      focusEmulation: true,
    });
    try {
      await driver.start(fixture("First"));
      const opened = await driver.openTarget(String(server.url));
      expect(opened.target.url).toBe(String(server.url));
      expect(names(opened)).toContain("Ready");
      expect(await driver.listTargets()).toHaveLength(2);
    } finally {
      server.stop(true);
      await driver.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  40_000,
);

headedE2e(
  "streams a mobile headed tab continuously while another tab stays foregrounded",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-hidden-stream-");
    const runner = await ManagedBrowserRunner.create({
      profileDirectory: join(directory, "profile"),
      headed: true,
      ...(process.env.OPENGENI_BROWSER_EXECUTABLE
        ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
        : {}),
    });
    const driver = new AgentBrowserDriver({
      browserSessionId: randomUUID(),
      controllerGeneration: `controller-${randomUUID()}`,
      runner,
      focusEmulation: true,
    });
    let cdp: CdpConnection | null = null;
    let frames: import("../src").BrowserFrameSubscription | null = null;
    try {
      const initial = await driver.start(
        dataUrl(
          '<!doctype html><meta name="viewport" content="width=device-width"><title>Hidden form</title><input aria-label="Name">',
        ),
      );
      const mobile = await driver.dispatch(
        command(initial, {
          type: "viewport",
          width: 390,
          height: 844,
          deviceScaleFactor: 1,
          mobile: true,
        }),
      );
      const typed = await driver.dispatch(
        command(mobile, {
          type: "type",
          locator: { kind: "role", role: "textbox", name: "Name" },
          text: "Preserved input",
        }),
      );
      const endpoint = await runner.run<{ cdpUrl: string }>(["get", "cdp-url"]);
      cdp = await CdpConnection.connect(endpoint.cdpUrl);
      const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: typed.target.id,
        flatten: true,
      });
      const foreground = await cdp.send<{ targetId: string }>("Target.createTarget", {
        url: fixture("Foreground sentinel"),
        background: false,
      });
      const foregroundAttached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: foreground.targetId,
        flatten: true,
      });
      const foregroundVisibility = async () => {
        const state = await cdp!.send<{ result: { value: string } }>(
          "Runtime.evaluate",
          { expression: "document.visibilityState", returnByValue: true },
          { sessionId: foregroundAttached.sessionId },
        );
        return state.result.value;
      };
      expect(await foregroundVisibility()).toBe("visible");
      frames = await driver.subscribeFrames(typed.target.id, { format: "jpeg" });
      const iterator = frames[Symbol.asyncIterator]();
      let latest = await frameWithin(iterator, 3_000);
      const deadline = Date.now() + 60_000;
      let received = 0;
      while (Date.now() < deadline) {
        latest = await frameAfter(iterator, latest.sequence, 3_000);
        expect(latest).toMatchObject({
          targetId: typed.target.id,
          targetGeneration: typed.target.targetGeneration,
          documentGeneration: typed.target.documentGeneration,
          width: 390,
          height: 844,
        });
        received += 1;
        if (received % 20 === 0) {
          expect(await foregroundVisibility()).toBe("visible");
        }
      }
      expect(received).toBeGreaterThan(50);
      const state = await cdp.send<{ result: { value: { visibility: string; value: string } } }>(
        "Runtime.evaluate",
        {
          expression:
            "({visibility:document.visibilityState,value:document.querySelector('input').value})",
          returnByValue: true,
        },
        { sessionId: attached.sessionId, timeoutMs: 2_000 },
      );
      expect(state.result.value).toEqual({ visibility: "visible", value: "Preserved input" });
      expect(await foregroundVisibility()).toBe("visible");
      expect(await driver.listTargets()).toContainEqual(
        expect.objectContaining({ id: foreground.targetId }),
      );
    } finally {
      await frames?.close();
      cdp?.close();
      await driver.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  90_000,
);

headedE2e.each([
  { headed: false, passkeys: false },
  { headed: true, passkeys: false },
  { headed: true, passkeys: true },
])(
  "streams a mobile headed tab continuously while managed input stays in the background unless passkeys need the front (%j)",
  async ({ headed, passkeys }) => {
    const directory = await mkdtemp("/tmp/ogb-background-input-");
    const reference = {
      browserSessionId: randomUUID(),
      controllerGeneration: `controller-${randomUUID()}`,
    };
    const supervisor = await BrowserSupervisor.open({
      rootDirectory: join(directory, "state"),
      // A passkey placement brings the acted-on tab to the front (Chromium
      // refuses WebAuthn in a background tab); without passkeys managed
      // input never switches the real tab.
      passkeys,
    });
    const actedFront = passkeys ? "hidden" : "visible";
    let cdp: CdpConnection | null = null;
    let frames: import("../src").BrowserFrameSubscription | null = null;
    let detachedDriver: AgentBrowserDriver | null = null;
    try {
      const foreground = await supervisor.createSession({
        ...reference,
        headed,
        initialUrl: fixture("Foreground"),
        ...(process.env.OPENGENI_BROWSER_EXECUTABLE
          ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
          : {}),
      });
      const [port, browserPath] = (
        await Bun.file(
          join(
            directory,
            "state",
            "sessions",
            reference.browserSessionId,
            "profile",
            "DevToolsActivePort",
          ),
        ).text()
      )
        .trim()
        .split("\n");
      if (!port || !/^[0-9]{1,5}$/u.test(port) || !browserPath?.startsWith("/devtools/browser/")) {
        throw new Error("owned Chromium did not publish its debugger endpoint");
      }
      cdp = await CdpConnection.connect(`ws://127.0.0.1:${port}${browserPath}`);
      // This independent page has no active-state emulation. Its visibility
      // therefore proves that managed actions did not switch the real tab.
      const front = await cdp.send<{ targetId: string }>("Target.createTarget", {
        url: fixture("Foreground sentinel"),
        background: false,
      });
      const frontAttached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: front.targetId,
        flatten: true,
      });
      const background = await supervisor.openTarget(
        reference,
        dataUrl(`<!doctype html>
        <meta name="viewport" content="width=device-width"><title>Background form</title>
        <input aria-label="Name"><button onclick="requestAnimationFrame(() => {
          const output = document.querySelector('output');
          output.textContent = 'Clicked in background ' + (Number(output.dataset.count || 0) + 1);
          output.dataset.count = String(Number(output.dataset.count || 0) + 1);
        })">Update</button><output></output>`),
      );
      const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: background.target.id,
        flatten: true,
      });
      const frontVisibility = async () => {
        const state = await cdp!.send<{ result: { value: string } }>(
          "Runtime.evaluate",
          {
            expression: "document.visibilityState",
            returnByValue: true,
          },
          { sessionId: frontAttached.sessionId },
        );
        return state.result.value;
      };
      expect(await frontVisibility()).toBe("visible");
      let observed = background;
      const act = async (action: BrowserActionCommand["action"]) => {
        const result = await supervisor.action(command(observed, action));
        expect(result.state).toBe("completed");
        expect(result.observation).not.toBeNull();
        observed = result.observation!;
        expect(await frontVisibility()).toBe(actedFront);
      };
      await act({ type: "viewport", width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      const locator = { kind: "role", role: "textbox", name: "Name" } as const;
      const inputValue = async () => {
        const result = await cdp!.send<{ result: { value: string } }>(
          "Runtime.evaluate",
          { expression: "document.querySelector('input').value", returnByValue: true },
          { sessionId: attached.sessionId },
        );
        return result.result.value;
      };
      await act({ type: "fill", locator, value: "first" });
      expect(await inputValue()).toBe("first");
      await act({ type: "fill", locator, value: "replacement" });
      expect(await inputValue()).toBe("replacement");
      await act({ type: "press", locator, key: "Mod+A" });
      await act({ type: "type", locator, text: "Background æøå 🦊" });
      await act({ type: "click", locator: { kind: "role", role: "button", name: "Update" } });
      const deadline = Date.now() + 3_000;
      while (!names(observed).includes("Clicked in background 1") && Date.now() < deadline) {
        await Bun.sleep(25);
        observed = await supervisor.observe(reference, background.target.id);
      }
      // No screenshot or preview stream has run before this animation callback.
      expect(names(observed)).toContain("Clicked in background 1");
      const state = await cdp.send<{ result: { value: { visibility: string; value: string } } }>(
        "Runtime.evaluate",
        {
          expression:
            "({visibility:document.visibilityState,value:document.querySelector('input').value})",
          returnByValue: true,
        },
        { sessionId: attached.sessionId },
      );
      expect(state.result.value).toEqual({ visibility: "visible", value: "Background æøå 🦊" });
      expect(await frontVisibility()).toBe(actedFront);
      // Disconnecting one controller restores its override without closing
      // the shared owned browser or touching another controller's tab.
      detachedDriver = new AgentBrowserDriver({
        browserSessionId: randomUUID(),
        controllerGeneration: `detached-${randomUUID()}`,
        targetLifecycle: "cdp",
        focusEmulation: true,
        runner: {
          async run<T>(args: readonly string[]): Promise<T> {
            if (args[0] === "get" && args[1] === "cdp-url") {
              return { cdpUrl: `ws://127.0.0.1:${port}${browserPath}` } as T;
            }
            throw new Error("unexpected detached-controller runner command");
          },
        },
      });
      const cleanup = await detachedDriver.start(fixture("Detached background"));
      const cleanupAttached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: cleanup.target.id,
        flatten: true,
      });
      const cleanupVisibility = async () => {
        const current = await cdp!.send<{ result: { value: string } }>(
          "Runtime.evaluate",
          { expression: "document.visibilityState", returnByValue: true },
          { sessionId: cleanupAttached.sessionId },
        );
        return current.result.value;
      };
      expect(await cleanupVisibility()).toBe("visible");
      await detachedDriver.close();
      const cleanupDeadline = Date.now() + 3_000;
      while ((await cleanupVisibility()) !== "hidden" && Date.now() < cleanupDeadline) {
        await Bun.sleep(25);
      }
      expect(await cleanupVisibility()).toBe("hidden");
      expect(await frontVisibility()).toBe(actedFront);
      await cdp.send("Target.closeTarget", { targetId: cleanup.target.id });
      frames = await supervisor.subscribeFrames(reference, background.target.id, {
        format: "jpeg",
      });
      const iterator = frames[Symbol.asyncIterator]();
      const first = await frameWithin(iterator, 3_000);
      const screenshot = await supervisor.screenshot(reference, background.target.id);
      expect([...screenshot.data.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
      const next = await frameAfter(iterator, first.sequence, 3_000);
      expect([next.width, next.height]).toEqual([390, 844]);
      expect(await frontVisibility()).toBe(actedFront);
      // Explicit activation remains available for a human choosing direct control.
      const activated = await supervisor.action(command(observed, { type: "activate" }));
      expect(activated.state).toBe("completed");
      expect(await frontVisibility()).toBe("hidden");
      expect(await supervisor.listTargets(reference)).toContainEqual(
        expect.objectContaining({
          id: foreground.observation.target.id,
          targetGeneration: foreground.observation.target.targetGeneration,
        }),
      );
    } finally {
      await detachedDriver?.close();
      await frames?.close();
      cdp?.close();
      await supervisor.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

headedE2e(
  "keeps a headed managed tab active for frame-scheduled interaction",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-headed-tab-");
    const runner = await ManagedBrowserRunner.create({
      profileDirectory: join(directory, "profile"),
      headed: true,
    });
    const driver = new AgentBrowserDriver({
      browserSessionId: randomUUID(),
      controllerGeneration: `controller-${randomUUID()}`,
      runner,
      focusEmulation: true,
    });
    let cdp: CdpConnection | null = null;
    try {
      const first = await driver.start(fixture("First"));
      const opened = await driver.openTarget(
        dataUrl(`<!doctype html>
        <title>Deferred control</title>
        <button onclick="requestAnimationFrame(() => { this.textContent = 'Deferred 1' })">Deferred 0</button>`),
      );
      const endpoint = await runner.run<{ cdpUrl: string }>(["get", "cdp-url"]);
      cdp = await CdpConnection.connect(endpoint.cdpUrl);
      const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: opened.target.id,
        flatten: true,
      });
      const visible = await cdp.send<{ result: { value: string } }>(
        "Runtime.evaluate",
        {
          expression: "document.visibilityState",
          returnByValue: true,
        },
        { sessionId: attached.sessionId },
      );
      expect(visible.result.value).toBe("visible");
      let clicked = await driver.dispatch(
        command(opened, {
          type: "click",
          locator: { kind: "role", role: "button", name: "Deferred 0" },
        }),
      );
      for (let attempt = 0; attempt < 20 && !names(clicked).includes("Deferred 1"); attempt += 1) {
        await Bun.sleep(25);
        clicked = await driver.observe(opened.target.id);
      }
      expect(names(clicked)).toContain("Deferred 1");
      await driver.selectTarget(first.target.id);
      const screenshot = await driver.captureScreenshot(first.target.id);
      expect([...screenshot.data.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
      const selected = await cdp.send<{ result: { value: string } }>(
        "Runtime.evaluate",
        {
          expression: "document.visibilityState",
          returnByValue: true,
        },
        { sessionId: attached.sessionId },
      );
      expect(selected.result.value).toBe("visible");
    } finally {
      cdp?.close();
      await driver.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

e2e(
  "a screenshot taken right after a viewport change shows the new viewport",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-viewport-shot-");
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
      const observation = await driver.start(
        dataUrl(`<!doctype html><meta name="viewport" content="width=device-width">
        <title>Viewport shot</title><body style="margin:0;background:#2a6"><h1>Resize me</h1>`),
      );
      const sizes = [
        { width: 390, height: 844, mobile: true },
        { width: 1280, height: 633, mobile: false },
        { width: 768, height: 1024, mobile: true },
        { width: 1024, height: 700, mobile: false },
      ];
      for (let round = 0; round < 3; round += 1) {
        for (const size of sizes) {
          // The agent asks for no observation, then captures straight away.
          await driver.dispatch({
            ...command(observation, { type: "viewport", deviceScaleFactor: 1, ...size }),
            observationMode: "none",
          });
          const shot = await driver.captureScreenshot(observation.target.id, {
            format: "jpeg",
            quality: 50,
          });
          expect([shot.width, shot.height]).toEqual([size.width, size.height]);
        }
      }
    } finally {
      await driver.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

e2e(
  "explicit viewport changes win over panel fits, and only fitted sizes carry to new tabs",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-viewport-tab-");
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
    const page = (title: string) =>
      dataUrl(`<!doctype html><meta name="viewport" content="width=device-width">
        <title>${title}</title><body style="margin:0"><h1>${title}</h1>`);
    try {
      const first = await driver.start(page("First"));
      const earlier = await driver.openTarget(page("Earlier"));
      const earlierSize = [earlier.viewport?.width, earlier.viewport?.height];
      await driver.dispatch({
        ...command(first, {
          type: "viewport",
          width: 1600,
          height: 1000,
          deviceScaleFactor: 1,
          mobile: false,
        }),
        observationMode: "none",
      });
      const dimensions = (observation: BrowserObservation) => [
        observation.viewport?.width,
        observation.viewport?.height,
      ];
      const fit = {
        type: "viewport",
        width: 440,
        height: 680,
        mobile: false,
        mode: "fit",
      } as const;
      const explicit = await driver.observe(first.target.id);
      await driver.dispatch({ ...command(explicit, fit), observationMode: "none" });
      expect(dimensions(await driver.observe(first.target.id))).toEqual([1600, 1000]);

      const native = await driver.openTarget(page("After explicit change"));
      expect(dimensions(native)).toEqual(earlierSize);
      await driver.dispatch({ ...command(native, fit), observationMode: "none" });
      expect(dimensions(await driver.observe(native.target.id))).toEqual([440, 680]);
      const opened = await driver.openTarget(page("After fit"));
      expect(dimensions(opened)).toEqual([440, 680]);
      const shot = await driver.captureScreenshot(opened.target.id, {
        format: "jpeg",
        quality: 50,
      });
      expect([shot.width, shot.height]).toEqual([440, 680]);
      const unchanged = await driver.observe(earlier.target.id);
      expect(dimensions(unchanged)).toEqual(earlierSize);

      // Even with the same frame fence, the explicit action takes priority
      // over a later fit on this tab and does not replace the inherited size.
      const current = await driver.observe(opened.target.id);
      await Promise.all([
        driver.dispatch({
          ...command(current, { type: "viewport", width: 960, height: 640, mobile: false }),
          observationMode: "none",
        }),
        driver.dispatch({
          ...command(current, { ...fit, width: 500 }),
          observationMode: "none",
        }),
      ]);
      expect(dimensions(await driver.observe(opened.target.id))).toEqual([960, 640]);
      expect(dimensions(await driver.openTarget(page("After both")))).toEqual([440, 680]);
    } finally {
      await driver.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

e2e(
  "keeps scaled mobile frames stable during pointer interaction",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-scale-");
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
    let frames: Awaited<ReturnType<typeof driver.subscribeFrames>> | undefined;
    try {
      let observation = await driver.start(
        dataUrl(`<!doctype html><meta name="viewport" content="width=device-width">
      <body style="margin:0"><div style="width:469px;height:1400px">
      <button style="position:absolute;left:200px;top:400px;width:30px;height:30px" onclick="this.textContent='Hit'">Aim</button></div>`),
      );
      observation = await driver.dispatch(
        command(observation, {
          type: "viewport",
          width: 390,
          height: 844,
          mobile: true,
          deviceScaleFactor: 1,
        }),
      );
      frames = await driver.subscribeFrames(observation.target.id, {
        format: "jpeg",
        maxWidth: 1280,
        maxHeight: 900,
      });
      const iterator = frames[Symbol.asyncIterator]();
      const first = await frameWithin(iterator, 3_000);
      for (let index = 0; index < 20; index += 1) {
        const frame = await frameWithin(iterator, 3_000);
        expect([frame.width, frame.height, frame.deviceScaleFactor]).toEqual([
          first.width,
          first.height,
          first.deviceScaleFactor,
        ]);
        expect(frame.documentGeneration).toBe(first.documentGeneration);
      }
      // The button center in the streamed image converts back through its published
      // scale, exactly as the human browser surface sends viewport pointer actions.
      const pixelX = Math.round(215 * first.deviceScaleFactor);
      const pixelY = Math.round(415 * first.deviceScaleFactor);
      const clicked = await driver.dispatch(
        command(observation, {
          type: "pointer",
          action: "click",
          x: pixelX / first.deviceScaleFactor,
          y: pixelY / first.deviceScaleFactor,
        }),
      );
      expect(names(clicked)).toContain("Hit");
      expect(first.width).toBeLessThanOrEqual(1280);
      expect(first.height).toBeLessThanOrEqual(900);
    } finally {
      await frames?.close();
      await driver.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  30_000,
);

e2e(
  "covered click preparation preserves scroll effects without pointer input or replay",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-covered-scroll-");
    const effects = { scroll: 0, pointer: 0, later: 0 };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (request.method === "POST") {
          if (path === "/scroll") effects.scroll += 1;
          if (path === "/pointer") effects.pointer += 1;
          if (path === "/later") effects.later += 1;
          return new Response(null, { status: 204 });
        }
        return new Response(
          `<!doctype html><title>Covered scroll effects</title>
          <style>
            #covered { position: relative; margin-top: 1800px; width: 180px; height: 40px; }
            #covered button, #cover { position: absolute; inset: 0; }
            #cover { z-index: 2; background: gray; }
          </style>
          <button onclick="fetch('/later', {method:'POST'})">Later target</button>
          <div id="covered"><button>Covered target</button><div id="cover">Cover</div></div>
          <script>
            addEventListener('scroll', () => fetch('/scroll', {method:'POST'}));
            for (const type of ['pointerdown', 'pointerup', 'click'])
              document.addEventListener(type, () => fetch('/pointer', {method:'POST'}));
          </script>`,
          { headers: { "content-type": "text/html" } },
        );
      },
    });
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
    let cdp: CdpConnection | null = null;
    const waitForScroll = async (previous: number) => {
      const deadline = Date.now() + 5_000;
      while (effects.scroll <= previous && Date.now() < deadline) await Bun.sleep(25);
      expect(effects.scroll).toBeGreaterThan(previous);
    };
    try {
      const initial = await driver.start(String(server.url));
      const beforeEffect = await controller.run(
        command(initial, {
          type: "click",
          locator: { kind: "role", role: "button", name: "Missing target", exact: true },
        }),
      );
      expect(beforeEffect.state).toBe("failed");
      expect(beforeEffect.error?.code).toBe("locator_not_found");
      expect(effects).toEqual({ scroll: 0, pointer: 0, later: 0 });

      const operation = command(initial, {
        type: "batch",
        actions: [
          {
            type: "click",
            locator: { kind: "role", role: "button", name: "Covered target", exact: true },
          },
          {
            type: "click",
            locator: { kind: "role", role: "button", name: "Later target", exact: true },
          },
        ],
      });
      const receipt = await controller.run(operation);
      // Only the driver's own scroll ran before the refusal. That scroll is
      // not input, so the refusal is definite, though the page saw it scroll.
      expect(receipt.state).toBe("failed");
      expect(receipt.error?.code).toBe("invalid_action");
      await waitForScroll(0);
      expect(effects.pointer).toBe(0);
      expect(effects.later).toBe(0);

      // Restore the offscreen condition through the native inspection API. A
      // redispatched click would scroll again and emit another local request.
      const endpoint = await runner.run<{ cdpUrl: string }>(["get", "cdp-url"]);
      cdp = await CdpConnection.connect(endpoint.cdpUrl);
      const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: initial.target.id,
        flatten: true,
      });
      const scrollCount = effects.scroll;
      await cdp.send(
        "Runtime.evaluate",
        { expression: "scrollTo(0, 0)" },
        { sessionId: attached.sessionId },
      );
      await waitForScroll(scrollCount);
      const settledEffects = { ...effects };
      expect(await controller.run(operation)).toEqual(receipt);
      await driver.observe(initial.target.id);
      const position = await cdp.send<{ result: { value: number } }>(
        "Runtime.evaluate",
        { expression: "scrollY", returnByValue: true },
        { sessionId: attached.sessionId },
      );
      expect(position.result.value).toBe(0);
      expect(effects).toEqual(settledEffects);
      expect(effects.pointer).toBe(0);
      expect(effects.later).toBe(0);
    } finally {
      cdp?.close();
      await driver.close();
      server.stop(true);
      await rm(directory, { recursive: true, force: true });
    }
  },
  30_000,
);

e2e(
  "preserves partial batch uncertainty without claiming controller loss or replaying actions",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-partial-");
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
    try {
      const initial = await driver.start(
        dataUrl(`<!doctype html><title>Partial batch</title>
        <button onclick="this.textContent = 'Already opened'; document.querySelector('p').textContent = 'Actions 1'">Open menu</button>
        <p>Actions 0</p>`),
      );
      const locator = { kind: "role", role: "button", name: "Open menu", exact: true } as const;
      const operation = command(initial, {
        type: "batch",
        actions: [
          { type: "click", locator },
          { type: "click", locator },
        ],
      });
      const receipt = await controller.run(operation);
      expect(receipt.state).toBe("outcome_unknown");
      expect(receipt.error).toMatchObject({ code: "outcome_unknown", retryable: false });
      expect(receipt.error?.message).toContain("1 action");
      expect(receipt.error?.message).toContain("locator_not_found");
      expect(names(await driver.observe(initial.target.id))).toContain("Actions 1");
      expect(await controller.run(operation)).toEqual(receipt);
      expect(names(await driver.observe(initial.target.id))).toContain("Actions 1");
      const firstActionFailure = await controller.run(command(initial, { type: "click", locator }));
      expect(firstActionFailure.state).toBe("failed");
      expect(firstActionFailure.error?.code).toBe("locator_not_found");
    } finally {
      await driver.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

e2e(
  "drives independent Chrome targets through the target-scoped causal controller",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-cdp-");
    const browserSessionId = randomUUID();
    const controllerGeneration = `controller-${randomUUID()}`;
    const runner = await ManagedBrowserRunner.create({
      profileDirectory: join(directory, "profile"),
      headed: false,
    });
    const cdpMethods: string[] = [];
    const driver = new AgentBrowserDriver({
      browserSessionId,
      controllerGeneration,
      runner,
      downloadDirectory: join(directory, "downloads"),
      connect: async (endpoint) => {
        const connection = await CdpConnection.connect(endpoint);
        return {
          send: async <T = Record<string, unknown>>(
            method: string,
            params?: Readonly<Record<string, unknown>>,
            options?: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal },
          ): Promise<T> => {
            cdpMethods.push(method);
            return await connection.send<T>(method, params, options);
          },
          on: connection.on.bind(connection),
          waitForEvent: connection.waitForEvent.bind(connection),
          close: connection.close.bind(connection),
        };
      },
    });
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    let barrierArrivals = 0;
    let loginBody = "";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 30,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/barrier") {
          barrierArrivals += 1;
          if (barrierArrivals === 2) releaseBarrier();
          await barrier;
          const title = url.searchParams.get("title") ?? "Parallel";
          return new Response(parallelFixture(title), {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        if (url.pathname === "/auth") {
          return new Response(authFixture(), {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        if (url.pathname === "/logged-in" && request.method === "POST") {
          loginBody = await request.text();
          return new Response("<!doctype html><title>Logged in</title><p>Authenticated</p>", {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const initial = await driver.start(fixture("First"));
      expect(names(initial)).toContain("Static page content");
      expect(initial.target.title).toBe("First");
      const screenshot = await driver.captureScreenshot(initial.target.id);
      expect(screenshot).toMatchObject({
        targetId: initial.target.id,
        documentGeneration: initial.target.documentGeneration,
        mediaType: "image/png",
      });
      expect([...screenshot.data.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
      const fullAxBefore = cdpMethods.filter(
        (method) => method === "Accessibility.getFullAXTree",
      ).length;
      const state = await driver.targetState(initial.target.id);
      expect(state).toMatchObject({
        browserSessionId,
        controllerGeneration,
        targetId: initial.target.id,
        targetGeneration: initial.target.targetGeneration,
        documentGeneration: initial.target.documentGeneration,
        frameId: initial.frameId,
      });
      const readFence = {
        expectedTargetGeneration: state.targetGeneration,
        expectedDocumentGeneration: state.documentGeneration!,
        expectedFrameId: state.frameId!,
      };
      expect(
        await driver.readDom(initial.target.id, {
          kind: "count",
          selector: "button",
          ...readFence,
        }),
      ).toMatchObject({ kind: "count", count: 4, truncated: false });
      expect(
        await driver.readDom(initial.target.id, {
          kind: "element",
          locator: { kind: "css", selector: "#message" },
          attributes: ["placeholder", "type"],
          ...readFence,
        }),
      ).toMatchObject({
        kind: "element",
        count: 1,
        value: "",
        redacted: null,
        attributes: { placeholder: "Say something", type: null },
        truncated: false,
      });
      expect(cdpMethods.filter((method) => method === "Accessibility.getFullAXTree")).toHaveLength(
        fullAxBefore,
      );
      expect(
        await driver.readDom(initial.target.id, {
          kind: "element",
          locator: { kind: "css", selector: "#static-copy" },
          maxChars: 6,
          ...readFence,
        }),
      ).toMatchObject({ kind: "element", text: "Static", truncated: true });
      await expect(
        driver.readDom(initial.target.id, {
          kind: "count",
          selector: "button",
          ...readFence,
          expectedDocumentGeneration: "stale-document",
        }),
      ).rejects.toMatchObject({ code: "document_stale" });
      const frames = await driver.subscribeFrames(initial.target.id, {
        format: "jpeg",
        maxWidth: 640,
        maxHeight: 480,
      });
      const streamed = await frameWithin(frames[Symbol.asyncIterator](), 5_000);
      expect(streamed).toMatchObject({
        targetId: initial.target.id,
        documentGeneration: initial.target.documentGeneration,
        frameId: initial.frameId,
        mediaType: "image/jpeg",
      });
      expect(streamed.sequence).toBeGreaterThan(0);
      expect([...streamed.data.slice(0, 2)]).toEqual([0xff, 0xd8]);
      expect(imageDimensions(streamed.data, "jpeg")).toEqual({
        width: streamed.width,
        height: streamed.height,
      });
      await frames.close();

      const button = requireNode(initial, "button", "Increment 0");
      const clicked = await driver.dispatch(
        command(initial, {
          type: "click",
          locator: { kind: "ref", ref: button.ref },
        }),
      );
      expect(names(clicked)).toContain("Increment 1");
      const pointerClicked = await driver.dispatch(
        command(clicked, {
          type: "pointer",
          action: "click",
          x: 120,
          y: 315,
        }),
      );
      expect(names(pointerClicked)).toContain("Increment 2");

      const logged = await driver.dispatch(
        command(pointerClicked, {
          type: "click",
          locator: { kind: "role", role: "button", name: "Log failure" },
        }),
      );
      // Runtime stays disabled, so console messages are read only on request.
      expect(logged.diagnostics.consoleErrorCount).toBe(0);
      const debug = await driver.debug(logged.target.id, { kinds: ["console"] });
      expect(debug.entries.at(-1)).toMatchObject({
        kind: "console",
        level: "error",
        message: "Fixture console failure",
      });
      // Chrome replays its whole buffer on every read; nothing is reported twice.
      expect(
        (await driver.debug(logged.target.id, { afterSequence: debug.cursor })).entries,
      ).toEqual([]);
      expect((await driver.observe(logged.target.id)).diagnostics.consoleErrorCount).toBe(1);

      const asking = await driver.dispatch(
        command(logged, {
          type: "click",
          locator: { kind: "role", role: "button", name: "Ask for name" },
        }),
      );
      expect(asking.dialog).toMatchObject({
        type: "prompt",
        message: "Name?",
        defaultPrompt: "Ada",
      });
      const targetWhilePrompting = await driver.target(asking.target.id);
      expect(targetWhilePrompting).toMatchObject({
        id: asking.target.id,
        targetGeneration: asking.target.targetGeneration,
        documentGeneration: asking.target.documentGeneration,
      });
      const answered = await driver.dispatch(
        command(asking, {
          type: "handle_dialog",
          response: "accept",
          promptText: "Grace",
        }),
      );
      expect(answered.dialog).toBeNull();
      expect(names(answered)).toContain("Dialog Grace");

      const filled = await driver.dispatch(
        command(answered, {
          type: "fill",
          locator: { kind: "label", text: "Message" },
          value: "hello",
        }),
      );
      expect(values(filled)).toContain("hello");
      const submitted = await driver.dispatch(
        command(filled, {
          type: "press",
          locator: { kind: "placeholder", text: "Say something" },
          key: "Enter",
        }),
      );
      expect(names(submitted)).toContain("Submitted hello");

      const checked = await driver.dispatch(
        command(submitted, {
          type: "check",
          locator: { kind: "role", role: "checkbox", name: "Enable feature" },
          checked: true,
        }),
      );
      expect(statesFor(checked, "checkbox", "Enable feature")).toContain("checked");
      const selected = await driver.dispatch(
        command(checked, {
          type: "select",
          locator: { kind: "label", text: "Priority" },
          values: ["high"],
        }),
      );
      expect(names(selected)).toContain("Selected high");

      const receipts: string[] = [];
      const controller = new BrowserInteractionController({
        browserSessionId,
        controllerGeneration,
        driver,
        onJournalRecord: ({ receipt }) => {
          receipts.push(receipt.state);
        },
      });
      const unconfirmedFill = await controller.run(
        command(selected, {
          type: "fill",
          locator: { kind: "label", text: "Rejecting editor" },
          value: "silently ignored",
        }),
      );
      expect(unconfirmedFill.state).toBe("outcome_unknown");
      expect(unconfirmedFill.error?.code).toBe("outcome_unknown");
      expect(receipts).toEqual(["prepared", "dispatched", "outcome_unknown"]);
      receipts.length = 0;
      const operation = command(selected, {
        type: "double_click",
        locator: { kind: "role", role: "button", name: "Increment 2" },
      });
      const [firstReceipt, recoveredReceipt] = await Promise.all([
        controller.run(operation),
        controller.run(operation),
      ]);
      expect(firstReceipt.state).toBe("completed");
      expect(recoveredReceipt).toEqual(firstReceipt);
      expect(receipts).toEqual(["prepared", "dispatched", "completed"]);

      const parallelOrigin = `http://127.0.0.1:${server.port}`;
      const authPage = await driver.openTarget(`${parallelOrigin}/auth`);
      const authState = await driver.targetState(authPage.target.id);
      expect(
        await driver.readDom(authPage.target.id, {
          kind: "element",
          locator: { kind: "css", selector: "#password" },
          attributes: ["name", "type"],
          expectedTargetGeneration: authState.targetGeneration,
          expectedDocumentGeneration: authState.documentGeneration!,
          expectedFrameId: authState.frameId!,
        }),
      ).toMatchObject({
        kind: "element",
        count: 1,
        text: null,
        value: null,
        attributes: {},
        redacted: "password",
        truncated: false,
      });
      expect(
        await driver.readDom(authPage.target.id, {
          kind: "element",
          locator: { kind: "css", selector: "#card" },
          attributes: ["name", "type"],
          expectedTargetGeneration: authState.targetGeneration,
          expectedDocumentGeneration: authState.documentGeneration!,
          expectedFrameId: authState.frameId!,
        }),
      ).toMatchObject({
        kind: "element",
        value: null,
        attributes: {},
        redacted: "payment",
      });
      const privateContainer = await driver.readDom(authPage.target.id, {
        kind: "element",
        locator: { kind: "css", selector: "#private-container" },
        expectedTargetGeneration: authState.targetGeneration,
        expectedDocumentGeneration: authState.documentGeneration!,
        expectedFrameId: authState.frameId!,
      });
      // A container is read around what it protects, never through it.
      expect(privateContainer).toMatchObject({
        text: "Public intro",
        value: null,
        redacted: "private",
      });
      expect(JSON.stringify(privateContainer)).not.toContain("fixture-private-secret");
      const paymentContainer = await driver.readDom(authPage.target.id, {
        kind: "element",
        locator: { kind: "css", selector: "#payment-container" },
        expectedTargetGeneration: authState.targetGeneration,
        expectedDocumentGeneration: authState.documentGeneration!,
        expectedFrameId: authState.frameId!,
      });
      // Only standard markup marks a field private: an element merely named
      // like a card field (`id="card-number"`) is page text and is read.
      expect(paymentContainer).toMatchObject({ redacted: null });
      expect(paymentContainer.text).toContain("fixture-card-text-secret");
      const paymentChild = await driver.readDom(authPage.target.id, {
        kind: "element",
        locator: { kind: "css", selector: "#card-child" },
        expectedTargetGeneration: authState.targetGeneration,
        expectedDocumentGeneration: authState.documentGeneration!,
        expectedFrameId: authState.frameId!,
      });
      expect(paymentChild).toMatchObject({ text: "fixture-card-text-secret", redacted: null });
      const spoofedPage = await driver.openTarget(
        dataUrl(`<!doctype html><title>Spoofed DOM</title>
          <input id="spoofed-password" type="password" value="fixture-spoofed-password">
          <div id="spoofed-container"><span data-private>fixture-spoofed-private</span></div>
          <script>
            document.getElementById('spoofed-password').getAttribute = function(name) {
              return name === 'type' ? 'text' : Element.prototype.getAttribute.call(this, name);
            };
            document.getElementById('spoofed-container').querySelectorAll = () => [];
          </script>`),
      );
      const spoofedState = await driver.targetState(spoofedPage.target.id);
      const spoofedFences = {
        expectedTargetGeneration: spoofedState.targetGeneration,
        expectedDocumentGeneration: spoofedState.documentGeneration!,
        expectedFrameId: spoofedState.frameId!,
      };
      const spoofedPassword = await driver.readDom(spoofedPage.target.id, {
        kind: "element",
        locator: { kind: "css", selector: "#spoofed-password" },
        ...spoofedFences,
      });
      expect(spoofedPassword).toMatchObject({ value: null, redacted: "password" });
      expect(JSON.stringify(spoofedPassword)).not.toContain("fixture-spoofed-password");
      const spoofedContainer = await driver.readDom(spoofedPage.target.id, {
        kind: "element",
        locator: { kind: "css", selector: "#spoofed-container" },
        ...spoofedFences,
      });
      expect(spoofedContainer).toMatchObject({ text: "", redacted: "private" });
      expect(JSON.stringify(spoofedContainer)).not.toContain("fixture-spoofed-private");
      await driver.closeTarget(spoofedPage.target.id);
      await expect(
        driver.readDom(authPage.target.id, {
          kind: "count",
          selector: 'input[type="password"][value^="f"]',
          expectedTargetGeneration: authState.targetGeneration,
          expectedDocumentGeneration: authState.documentGeneration!,
          expectedFrameId: authState.frameId!,
        }),
      ).rejects.toMatchObject({ code: "invalid_action" });
      await expect(
        driver.readDom(authPage.target.id, {
          kind: "element",
          locator: { kind: "css", selector: 'input[type="password"][value^="f"]' },
          expectedTargetGeneration: authState.targetGeneration,
          expectedDocumentGeneration: authState.documentGeneration!,
          expectedFrameId: authState.frameId!,
        }),
      ).rejects.toMatchObject({ code: "invalid_action" });
      // Logins are ordinary fill and click actions on the page.
      let loginPage = await driver.dispatch(
        command(authPage, {
          type: "fill",
          locator: { kind: "css", selector: "#username" },
          value: "fixture-user",
        }),
      );
      loginPage = await driver.dispatch(
        command(loginPage, {
          type: "fill",
          locator: { kind: "css", selector: "#password" },
          value: "fixture-password",
        }),
      );
      loginPage = await driver.dispatch(
        command(loginPage, { type: "click", locator: { kind: "css", selector: "#login" } }),
      );
      // The form post commits after the click receipt; wait for the navigation.
      const loginDeadline = Date.now() + 10_000;
      let loginUrl = loginPage.target.url;
      while (loginUrl !== `${parallelOrigin}/logged-in` && Date.now() < loginDeadline) {
        await Bun.sleep(50);
        const targets = await driver.listTargets();
        loginUrl = targets.find((target) => target.id === loginPage.target.id)?.url ?? loginUrl;
      }
      expect(loginUrl).toBe(`${parallelOrigin}/logged-in`);
      expect(loginBody).toContain("username=fixture-user");
      expect(loginBody).toContain("password=fixture-password");

      const firstParallel = await driver.openTarget("about:blank");
      const secondParallel = await driver.openTarget("about:blank");
      const [firstDone, secondDone] = await Promise.all([
        driver.dispatch(
          command(firstParallel, {
            type: "navigate",
            url: `${parallelOrigin}/barrier?title=Parallel%20A`,
          }),
        ),
        driver.dispatch(
          command(secondParallel, {
            type: "navigate",
            url: `${parallelOrigin}/barrier?title=Parallel%20B`,
          }),
        ),
      ]);
      expect(names(firstDone)).toContain("Done Parallel A");
      expect(names(secondDone)).toContain("Done Parallel B");
      expect(barrierArrivals).toBe(2);

      // A BrowserSession has no daemon-global "active tab" media authority.
      // Independent target streams stay live at the same time and continue to
      // describe their own target while both targets mutate concurrently.
      const firstFrames = await driver.subscribeFrames(firstDone.target.id, {
        format: "jpeg",
        maxWidth: 640,
        maxHeight: 480,
      });
      const secondFrames = await driver.subscribeFrames(secondDone.target.id, {
        format: "jpeg",
        maxWidth: 640,
        maxHeight: 480,
      });
      const [firstSeed, secondSeed] = await Promise.all([
        frameWithin(firstFrames[Symbol.asyncIterator](), 5_000),
        frameWithin(secondFrames[Symbol.asyncIterator](), 5_000),
      ]);
      expect(firstSeed.targetId).toBe(firstDone.target.id);
      expect(secondSeed.targetId).toBe(secondDone.target.id);

      const [firstChanged, secondChanged] = await Promise.all([
        driver.dispatch(command(firstDone, { type: "navigate", url: fixture("Stream A") })),
        driver.dispatch(command(secondDone, { type: "navigate", url: fixture("Stream B") })),
      ]);
      const [firstUpdatedFrame, secondUpdatedFrame] = await Promise.all([
        frameAfter(firstFrames[Symbol.asyncIterator](), firstSeed.sequence, 5_000),
        frameAfter(secondFrames[Symbol.asyncIterator](), secondSeed.sequence, 5_000),
      ]);
      expect(firstUpdatedFrame).toMatchObject({
        targetId: firstChanged.target.id,
        documentGeneration: firstChanged.target.documentGeneration,
      });
      expect(secondUpdatedFrame).toMatchObject({
        targetId: secondChanged.target.id,
        documentGeneration: secondChanged.target.documentGeneration,
      });
      await Promise.all([firstFrames.close(), secondFrames.close()]);

      const replacement = await driver.dispatch(
        command(firstChanged, { type: "navigate", url: fixture("Replacement") }),
      );
      expect(replacement.target.title).toBe("Replacement");
      const stale = await controller.run(
        command(firstDone, {
          type: "click",
          locator: { kind: "role", role: "button", name: "Launch work" },
        }),
      );
      expect(stale.state).toBe("failed");
      expect(stale.error?.code).toBe("document_stale");

      const targets = await driver.listTargets();
      expect(targets).toHaveLength(4);
    } finally {
      await driver.close().catch(() => undefined);
      server.stop(true);
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

async function popupCloseTest(closeDuringFrameInspection: boolean) {
  const directory = await mkdtemp("/tmp/ogb-popup-close-");
  let closeRequested!: () => void;
  const closingRequest = new Promise<void>((resolve) => {
    closeRequested = resolve;
  });
  let releaseClose!: () => void;
  let closingInput = false;
  let closingInputDispatched = false;
  let inspectAfterClose = closeDuringFrameInspection;
  let nativeInvalidSession = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === "/close") {
        return new Promise<Response>((resolve) => {
          releaseClose = () => resolve(new Response("close"));
          closeRequested();
        });
      }
      return new Response(
        new URL(request.url).pathname === "/popup"
          ? closeDuringFrameInspection
            ? '<title>Popup</title><button onclick="fetch(&quot;/close&quot;).then(() => window.close())">Close popup</button>'
            : '<title>Popup</title><button onclick="window.close()">Close popup</button>'
          : '<title>Parent</title><input aria-label="Draft" value="unsaved draft"><button onclick="window.open(&quot;/popup&quot;)">Open popup</button>',
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  const runner = await ManagedBrowserRunner.create({
    profileDirectory: join(directory, "profile"),
    headed: false,
    ...(process.env.OPENGENI_BROWSER_EXECUTABLE
      ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
      : {}),
  });
  const browserSessionId = randomUUID(),
    controllerGeneration = randomUUID();
  const driver = new AgentBrowserDriver({
    browserSessionId,
    controllerGeneration,
    runner,
    ...(closeDuringFrameInspection
      ? {
          async connect(endpoint: string) {
            const connection = await CdpConnection.connect(endpoint);
            const send = connection.send.bind(connection);
            connection.send = async <T>(
              method: string,
              params?: Readonly<Record<string, unknown>>,
              options?: CdpSendOptions,
            ): Promise<T> => {
              if (closingInputDispatched && inspectAfterClose && method === "Page.getFrameTree") {
                inspectAfterClose = false;
                const detached = connection.waitForEvent("Target.detachedFromTarget", {
                  predicate: (event) => event.sessionId === options?.sessionId,
                });
                // The real click requests closure. Release that response only
                // when its follow-up inspection reaches the native session.
                await closingRequest;
                releaseClose();
                await detached;
                try {
                  return await send<T>(method, params, options);
                } catch (error) {
                  nativeInvalidSession =
                    error instanceof CdpProtocolError && error.code === -32_001;
                  throw error;
                }
              }
              const result = await send<T>(method, params, options);
              if (
                closingInput &&
                method === "Input.dispatchMouseEvent" &&
                params?.type === "mouseReleased"
              )
                closingInputDispatched = true;
              return result;
            };
            return connection;
          },
        }
      : {}),
  });
  const controller = new BrowserInteractionController({
    browserSessionId,
    controllerGeneration,
    driver,
  });
  try {
    const parent = await driver.start(String(server.url));
    await controller.run(
      command(parent, {
        type: "click",
        locator: { kind: "role", role: "button", name: "Open popup", exact: true },
      }),
    );
    let popup = (await driver.listTargets()).find((target) => target.id !== parent.target.id);
    for (let n = 0; !popup && n < 40; n++) {
      await Bun.sleep(25);
      popup = (await driver.listTargets()).find((target) => target.id !== parent.target.id);
    }
    expect(popup).toBeDefined();
    const observed = await driver.observe(popup!.id);
    const close = command(observed, {
      type: "click",
      locator: { kind: "role", role: "button", name: "Close popup", exact: true },
    });
    closingInput = true;
    const receipt = await controller.run(close);
    if (closeDuringFrameInspection) expect(nativeInvalidSession).toBe(true);
    if (closeDuringFrameInspection) {
      // The input was delivered and the page then closed its own tab: the
      // click completed, and only the closed tab's outline is missing.
      expect(receipt.state).toBe("completed");
      expect(receipt.error).toBeNull();
      expect(receipt.observation).toBeNull();
      expect(receipt.notes).toEqual([
        {
          actionIndex: 0,
          kind: "observation_unavailable",
          message: expect.stringContaining("this tab closed"),
        },
      ]);
    } else {
      expect(receipt.state).toBe("outcome_unknown");
      expect(receipt.error).toMatchObject({ code: "outcome_unknown", retryable: false });
    }
    expect(await controller.run(close)).toEqual(receipt);
    expect((await driver.listTargets()).map((target) => target.id)).toEqual([parent.target.id]);
    const retained = await driver.observe(parent.target.id);
    expect(retained.target.targetGeneration).toBe(parent.target.targetGeneration);
    expect(retained.target.documentGeneration).toBe(parent.target.documentGeneration);
    expect(
      await driver.readDom(parent.target.id, {
        kind: "element",
        locator: { kind: "css", selector: "input" },
        expectedTargetGeneration: parent.target.targetGeneration,
        expectedDocumentGeneration: parent.target.documentGeneration!,
        expectedFrameId: parent.frameId!,
      }),
    ).toMatchObject({ kind: "element", value: "unsaved draft" });
  } finally {
    server.stop(true);
    await driver.close();
    await rm(directory, { recursive: true, force: true });
  }
}

e2e(
  "a popup closing during a click stays uncertain without losing its parent or replaying input",
  () => popupCloseTest(false),
  40_000,
);

e2e(
  "popup retirement during post-input frame inspection remains target-scoped and never replays input",
  () => popupCloseTest(true),
  40_000,
);

function command(
  observation: BrowserObservation,
  action: BrowserActionCommand["action"],
): BrowserActionCommand {
  return {
    protocolVersion: 1,
    operationId: randomUUID(),
    browserSessionId: observation.browserSessionId,
    controllerGeneration: observation.target.controllerGeneration,
    targetId: observation.target.id,
    expectedTargetGeneration: observation.target.targetGeneration,
    expectedDocumentGeneration: observation.target.documentGeneration,
    expectedFrameId: observation.frameId!,
    actor: { kind: "agent", subjectId: "browserd-cdp-e2e" },
    action,
  };
}

function fixture(title: string): string {
  return dataUrl(`<!doctype html>
    <title>${title}</title>
    <style>#pointer-increment { position: fixed; z-index: 10; left: 100px; top: 300px; width: 120px; height: 30px; }</style>
    <main>
      <p id="static-copy">Static page content</p>
      <button id="increment" onclick="this.textContent='Increment ' + ((Number(this.textContent.split(' ')[1]) || 0) + 1)">Increment 0</button>
      <button id="pointer-increment" onclick="increment.click()">Pointer increment</button>
      <button onclick="console.error('Fixture console failure')">Log failure</button>
      <button onclick="dialogOutput.textContent='Dialog ' + prompt('Name?', 'Ada')">Ask for name</button>
      <form onsubmit="event.preventDefault(); output.textContent='Submitted ' + message.value">
        <label>Message <input id="message" placeholder="Say something"></label>
      </form>
      <label>Rejecting editor <input oninput="this.value=''" /></label>
      <label>Enable feature <input type="checkbox"></label>
      <label>Priority
        <select onchange="selection.textContent='Selected ' + this.value">
          <option value="low">Low</option><option value="high">High</option>
        </select>
      </label>
      <p id="dialogOutput"></p><p id="output"></p><p id="selection"></p>
    </main>`);
}

function parallelFixture(title: string): string {
  return `<!doctype html><title>${title}</title><p id="done">Done ${title}</p>`;
}

function authFixture(): string {
  return `<!doctype html>
    <title>Auth</title>
    <form method="post" action="/logged-in">
      <label>Username <input id="username" name="username" autocomplete="username"></label>
      <label>Password <input id="password" name="password" type="password" autocomplete="current-password" oninput="console.error('credential:' + this.value)"></label>
      <button id="login" type="submit">Sign in</button>
    </form>
    <input id="card" name="card-number" autocomplete="cc-number" value="fixture-card-secret">
    <section id="private-container">Public intro <span data-private>fixture-private-secret</span></section>
    <section id="payment-container">Public intro <span id="card-number" contenteditable><span id="card-child">fixture-card-text-secret</span></span></section>`;
}

function dataUrl(html: string): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/** Kills a tab's renderer the way a real crash or kill would. chrome://kill
 * ends the renderer at once; Page.crash also writes a crash dump first, which
 * takes Chromium tens of seconds. */
async function crashTab(cdp: CdpConnection, targetId: string, sessionId: string): Promise<void> {
  await cdp.send("Target.setDiscoverTargets", { discover: true });
  const crashed = cdp.waitForEvent("Target.targetCrashed", {
    timeoutMs: 10_000,
    predicate: (params) => params.targetId === targetId,
  });
  void cdp
    .send("Page.navigate", { url: "chrome://kill" }, { sessionId, timeoutMs: 10_000 })
    .catch(() => undefined);
  await crashed;
}

function requireNode(observation: BrowserObservation, role: string, name: string) {
  const node = nodes(observation).find(
    (candidate) => candidate.role.toLowerCase() === role && candidate.name === name,
  );
  if (!node) throw new Error(`missing ${role} ${name}`);
  return node;
}

function nodes(observation: BrowserObservation): InteractionSemanticNodeValue[] {
  if (observation.semantic?.kind !== "snapshot") return [];
  const roots = observation.semantic.roots;
  const flattened: ReturnType<typeof nodes> = [];
  const visit = (node: InteractionSemanticNodeValue) => {
    flattened.push(node);
    for (const child of node.children ?? []) visit(child);
  };
  for (const root of roots) visit(root);
  return flattened;
}

function names(observation: BrowserObservation): string[] {
  return nodes(observation).flatMap((node) => (node.name ? [node.name] : []));
}

function values(observation: BrowserObservation): unknown[] {
  return nodes(observation).flatMap((node) => (node.value === undefined ? [] : [node.value]));
}

function statesFor(observation: BrowserObservation, role: string, name: string): string[] {
  return requireNode(observation, role, name).states;
}

async function frameWithin(
  frames: AsyncIterator<import("../src").BrowserImageFrame>,
  timeoutMs: number,
): Promise<import("../src").BrowserImageFrame> {
  const result = await Promise.race([
    frames.next(),
    Bun.sleep(timeoutMs).then(() => {
      throw new Error("browser frame timed out");
    }),
  ]);
  if (result.done) throw new Error("browser frame stream ended early");
  return result.value;
}

async function frameAfter(
  frames: AsyncIterator<import("../src").BrowserImageFrame>,
  sequence: number,
  timeoutMs: number,
): Promise<import("../src").BrowserImageFrame> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const frame = await frameWithin(frames, deadline - Date.now());
    if (frame.sequence > sequence) return frame;
  }
  throw new Error("browser frame did not advance");
}

headedE2e(
  "reads real native select options without rewriting the page and preserves selection events",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-select-");
    const runner = await ManagedBrowserRunner.create({
      profileDirectory: join(directory, "profile"),
      headed: true,
      ...(process.env.OPENGENI_BROWSER_EXECUTABLE
        ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
        : {}),
    });
    let detachOnResolve = false;
    let accessibilityReads = 0;
    const driver = new AgentBrowserDriver({
      browserSessionId: randomUUID(),
      controllerGeneration: randomUUID(),
      runner,
      focusEmulation: true,
      connect: async (endpoint) => {
        const connection = await CdpConnection.connect(endpoint);
        return {
          send: async <T = Record<string, unknown>>(
            method: string,
            params?: Readonly<Record<string, unknown>>,
            options?: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal },
          ): Promise<T> => {
            if (method.startsWith("Accessibility.get")) accessibilityReads++;
            if (detachOnResolve && method === "DOM.resolveNode" && params?.executionContextId) {
              detachOnResolve = false;
              await connection.send(
                "Runtime.evaluate",
                { expression: "document.querySelector('select').remove()" },
                options,
              );
              await connection.send("HeapProfiler.collectGarbage", {}, options);
            }
            return await connection.send<T>(method, params, options);
          },
          on: connection.on.bind(connection),
          waitForEvent: connection.waitForEvent.bind(connection),
          close: connection.close.bind(connection),
        };
      },
    });
    const focused = (view: BrowserObservation): InteractionSemanticNodeValue | undefined => {
      const queue = view.semantic?.kind === "snapshot" ? [...view.semantic.roots] : [];
      while (queue.length) {
        const node = queue.pop()!;
        if (node.ref === view.focusedRef) return node;
        if (node.children) queue.push(...node.children);
      }
    };
    try {
      let view = await driver.start(
        dataUrl(
          '<style>select{position:absolute;left:10px;top:40px;width:200px;height:40px}button{position:absolute;left:10px;top:150px;width:200px;height:40px}</style><button onclick="this.textContent=\'Counter 1\'">Counter 0</button><label>Priority<select id="priority" oninput="document.querySelector(\'p\').textContent += \' input:\' + this.value" onchange="document.querySelector(\'p\').textContent += \' change:\' + this.value"><option value="low">Low</option><optgroup label="More"><option value="high">High</option><option value="blocked" disabled>Blocked</option></optgroup></select></label><p>Events</p>',
        ),
      );
      expect(driver.focusedInputObservations).toBe(true);
      view = (await driver.dispatch({
        ...command(view, { type: "pointer", action: "click", x: 110, y: 60 }),
        observationMode: "input",
      }))!;
      expect(view).not.toBeNull();
      expect(focused(view)?.native?.data).toEqual({
        kind: "native-select",
        multiple: false,
        disabled: false,
        options: [
          { value: "low", label: "Low", selected: true, disabled: false },
          { value: "high", label: "High", selected: false, disabled: false },
          { value: "blocked", label: "Blocked", selected: false, disabled: true },
        ],
      });
      // Keyboard users can open the same popup and explicitly read its focused
      // options even on controllers whose input observation mode is click-only.
      await driver.dispatch({
        ...command(view, { type: "press", key: "Escape" }),
        observationMode: "none",
      });
      await driver.dispatch({
        ...command(view, { type: "press", key: "Alt+ArrowDown" }),
        observationMode: "none",
      });
      view = await driver.observe(view.target.id);
      expect(focused(view)?.native?.data).toMatchObject({ kind: "native-select", multiple: false });
      const ref = view.focusedRef!;
      await expect(
        driver.dispatch(
          command(view, {
            type: "select",
            locator: { kind: "ref", ref },
            values: ["blocked"],
          }),
        ),
      ).rejects.toThrow("not a selectable control");
      view = await driver.dispatch(
        command(view, { type: "select", locator: { kind: "ref", ref }, values: ["high"] }),
      );
      expect(names(view)).toContain("Events input:high change:high");
      const readsBeforeOrdinaryClick = accessibilityReads;
      expect(
        await driver.dispatch({
          ...command(view, { type: "pointer", action: "click", x: 110, y: 170 }),
          observationMode: "input",
        }),
      ).toBeNull();
      expect(accessibilityReads).toBe(readsBeforeOrdinaryClick);
      view = await driver.observe(view.target.id);
      expect(names(view)).toContain("Counter 1");
      expect(
        (
          await driver.readDom(view.target.id, {
            kind: "count",
            selector: "select",
            expectedTargetGeneration: view.target.targetGeneration,
            expectedDocumentGeneration: view.target.documentGeneration!,
            expectedFrameId: view.frameId!,
          })
        ).count,
      ).toBe(1);
      view = await driver.dispatch(
        command(view, { type: "pointer", action: "click", x: 110, y: 60 }),
      );
      detachOnResolve = true;
      view = await driver.observe(view.target.id);
      expect(detachOnResolve).toBe(false);
      expect(focused(view)?.native).toBeUndefined();
      expect((await driver.captureScreenshot(view.target.id)).data.byteLength).toBeGreaterThan(100);
      expect(names(await driver.observe(view.target.id))).toContain("Counter 1");
      view = await driver.dispatch(
        command(view, {
          type: "navigate",
          url: dataUrl(
            "<div data-private><label>Private<select><option>Private option</option></select></label></div>",
          ),
        }),
      );
      view = await driver.dispatch(
        command(view, { type: "click", locator: { kind: "label", text: "Private" } }),
      );
      expect(focused(view)?.native).toBeUndefined();
      view = await driver.dispatch(
        command(view, {
          type: "navigate",
          url: dataUrl(
            "<label>Many<select>" +
              Array.from({ length: 201 }, (_, i) => "<option>" + i + "</option>").join("") +
              "</select></label>",
          ),
        }),
      );
      view = await driver.dispatch(
        command(view, { type: "click", locator: { kind: "label", text: "Many" } }),
      );
      expect(focused(view)?.native).toBeUndefined();
    } finally {
      await driver.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  60000,
);

for (const mode of [
  "scroll",
  "small semantic target",
  "small coordinate target",
  "removed target",
] as const) {
  chromiumE2e(
    `completes native drag lifecycle with ${mode}`,
    async () => {
      const directory = await mkdtemp("/tmp/ogb-drag-");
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
        focusEmulation: true,
      });
      let cdp: CdpConnection | null = null;
      try {
        const initial = await driver.start(
          dataUrl(`<!doctype html>
          <style>
            body{margin:0} button{position:absolute;left:100px;width:100px;padding:0;border:0}
            #source{top:100px;height:40px} #destination{top:${mode === "scroll" ? 1400 : 600}px;height:10px}
          </style>
          <button id="source" draggable="true">Source</button>
          <button id="destination">Destination</button>
          <script>
            globalThis.events=[];globalThis.moved=false;
            source.addEventListener('dragstart',e=>{
              events.push('start');e.dataTransfer.setData('text/plain','source');
              ${mode === "removed target" ? "destination.remove();" : ""}
            });
            source.addEventListener('dragend',()=>events.push('end'));
            destination.addEventListener('dragover',e=>e.preventDefault());
            destination.addEventListener('drop',e=>{
              e.preventDefault();events.push('drop');globalThis.moved=true;
            });
          </script>`),
        );
        const endpoint = await runner.run<{ cdpUrl: string }>(["get", "cdp-url"]);
        cdp = await CdpConnection.connect(endpoint.cdpUrl);
        const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: initial.target.id,
          flatten: true,
        });
        const options = { sessionId: attached.sessionId };
        await cdp.send(
          "Emulation.setDeviceMetricsOverride",
          {
            width: 800,
            height: 720,
            deviceScaleFactor: 1,
            mobile: false,
          },
          options,
        );
        const page = await driver.observe(initial.target.id);
        const action = command(
          page,
          mode === "small coordinate target"
            ? {
                type: "pointer",
                action: "drag",
                x: 150,
                y: 120,
                endX: 150,
                endY: 605,
              }
            : {
                type: "drag",
                from: { kind: "role", role: "button", name: "Source", exact: true },
                to: { kind: "role", role: "button", name: "Destination", exact: true },
              },
        );
        if (mode === "removed target") {
          await expect(driver.dispatch(action)).rejects.toThrow();
        } else {
          await driver.dispatch(action);
        }
        const result = await cdp.send<{ result: { value: unknown } }>(
          "Runtime.evaluate",
          {
            expression: "({events,moved,scrolled:scrollY>0})",
            returnByValue: true,
          },
          options,
        );
        expect(result.result.value).toEqual({
          events: mode === "removed target" ? ["start", "end"] : ["start", "drop", "end"],
          moved: mode !== "removed target",
          scrolled: mode === "scroll",
        });
      } finally {
        cdp?.close();
        await driver.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
    30_000,
  );
}

chromiumE2e(
  "a crashed tab fails fast with a non-retryable error and a new tab keeps working",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-crashed-tab-");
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
    let cdp: CdpConnection | null = null;
    try {
      const initial = await driver.start(dataUrl("<!doctype html><h1>Before the crash</h1>"));
      expect(names(await driver.observe(initial.target.id))).toContain("Before the crash");

      // Kill the tab's renderer the way a real crash or kill would.
      const endpoint = await runner.run<{ cdpUrl: string }>(["get", "cdp-url"]);
      cdp = await CdpConnection.connect(endpoint.cdpUrl);
      const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: initial.target.id,
        flatten: true,
      });
      await crashTab(cdp, initial.target.id, attached.sessionId);

      // Both the live attachment and a fresh re-attachment report the crash at once.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const started = Date.now();
        const failure = await driver.observe(initial.target.id).then(
          () => null,
          (error: unknown) => error,
        );
        expect(Date.now() - started).toBeLessThan(5_000);
        expect(failure).toMatchObject({ code: "tab_crashed", retryable: false });
        expect(String((failure as Error).message)).toContain("crashed");
      }

      // The browser itself is fine: a new tab works and the crashed one closes.
      const fresh = await driver.openTarget(dataUrl("<!doctype html><h1>After the crash</h1>"));
      expect(names(fresh)).toContain("After the crash");
      const remaining = await driver.closeTarget(initial.target.id);
      expect(remaining.map((target) => target.id)).not.toContain(initial.target.id);
    } finally {
      cdp?.close();
      await driver.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

for (const mode of ["start", "restore tabs"] as const) {
  chromiumE2e(
    `${mode} on a browser whose only restored tab crashed selects a live tab`,
    async () => {
      const directory = await mkdtemp("/tmp/ogb-crashed-restore-");
      const runner = await ManagedBrowserRunner.create({
        profileDirectory: join(directory, "profile"),
        headed: process.env.OPENGENI_BROWSERD_HEADED_E2E === "1",
        ...(process.env.OPENGENI_BROWSER_EXECUTABLE
          ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
          : {}),
      });
      const first = new AgentBrowserDriver({
        browserSessionId: randomUUID(),
        controllerGeneration: randomUUID(),
        runner,
      });
      let restarted: AgentBrowserDriver | null = null;
      let cdp: CdpConnection | null = null;
      try {
        const restoredUrl = dataUrl("<!doctype html><h1>Restored page</h1>");
        const initial = await first.start(restoredUrl);
        const endpoint = await runner.run<{ cdpUrl: string }>(["get", "cdp-url"]);
        cdp = await CdpConnection.connect(endpoint.cdpUrl);
        const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: initial.target.id,
          flatten: true,
        });
        await crashTab(cdp, initial.target.id, attached.sessionId);
        await first.detach();

        // A new controller generation meets the dead restored tab first, as a
        // restored profile launch does. The browser is healthy, so startup works.
        restarted = new AgentBrowserDriver({
          browserSessionId: randomUUID(),
          controllerGeneration: randomUUID(),
          runner,
        });
        if (mode === "start") {
          const started = await restarted.start(dataUrl("<!doctype html><h1>After restore</h1>"));
          expect(started.target.id).not.toBe(initial.target.id);
          expect(names(started)).toContain("After restore");
          const tabs = await restarted.listTargets();
          expect(tabs.map((target) => target.id)).toContain(initial.target.id);
        } else {
          // The checkpoint's selected tab has the same URL as the dead tab. The
          // restored selection must be the live tab startup navigated there.
          await restoreTabs(restarted, [{ url: restoredUrl, selected: true }]);
          const tabs = await restarted.listTargets();
          const selected = tabs.find((target) => target.selected);
          expect(selected?.id).toBeDefined();
          expect(selected?.id).not.toBe(initial.target.id);
          expect(names(await restarted.observe(selected!.id))).toContain("Restored page");
        }
      } finally {
        cdp?.close();
        await (restarted ?? first).close();
        await rm(directory, { recursive: true, force: true });
      }
    },
    60_000,
  );
}

chromiumE2e(
  "restore tabs reopens saved tabs whose pages can't load instead of failing the browser",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-unreachable-restore-");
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
      // A real unreachable site in both common forms: a refused connection
      // (a port that was just freed) and a host that doesn't resolve (.invalid
      // is reserved and never resolves).
      const freed = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
      const refusedPort = freed.port;
      freed.stop(true);
      const unreachableSelected = `http://127.0.0.1:${refusedPort}/selected`;
      const unreachableOther = "https://saved-site.invalid/other";
      const reachable = dataUrl("<!doctype html><h1>Reachable saved tab</h1>");
      await restoreTabs(driver, [
        { url: reachable, selected: false },
        { url: unreachableSelected, selected: true },
        { url: unreachableOther, selected: false },
      ]);
      const tabs = await driver.listTargets();
      expect(tabs).toHaveLength(3);
      const reachableTab = tabs.find((target) => target.url === reachable);
      expect(names(await driver.observe(reachableTab!.id))).toContain("Reachable saved tab");
      // The unreachable tabs stay open on the browser's error page, and the
      // next checkpoint saves the pages they failed to load, not the error page.
      const snapshot = await driver.runtimeSnapshot();
      expect(snapshot.tabs).toHaveLength(3);
      expect(snapshot.tabs).toContainEqual({ url: unreachableSelected, selected: true });
      expect(snapshot.tabs).toContainEqual({ url: unreachableOther, selected: false });
      expect(snapshot.tabs).toContainEqual({ url: reachable, selected: false });
      // Opening a tab outside restore still reports a page that can't load.
      await expect(
        driver.openTarget(`http://127.0.0.1:${refusedPort}/opened`),
      ).rejects.toMatchObject({ code: "resource_unavailable" });
      // A failed open never leaves a tab behind, including the first one
      // after a restore.
      expect(await driver.listTargets()).toHaveLength(3);
      await expect(
        driver.openTarget(`http://127.0.0.1:${refusedPort}/opened-again`),
      ).rejects.toMatchObject({ code: "resource_unavailable" });
      expect(await driver.listTargets()).toHaveLength(3);
      // A malformed URL is never kept, even when restoring: the browser has no
      // page for it.
      await expect(driver.openTarget("http://[::1/", { keepTabOnLoadError: true })).rejects.toThrow(
        "Cannot navigate to invalid URL",
      );
    } finally {
      await driver.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

chromiumE2e(
  "a page whose server never answers fails within the commit deadline and names the cause",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-silent-server-");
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
      navigationCommitTimeoutMs: 2_000,
    });
    // Accepts connections and never answers, like a server behind a stalled
    // proxy; a black-holed address behaves the same from the browser's side.
    const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const freed = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const refusedPort = freed.port;
    freed.stop(true);
    try {
      const initial = await driver.start(fixture("Before"));
      const started = Date.now();
      // The request was sent, so the action outcome stays conservative, but
      // the receipt names why the page did not load.
      const navigation = driver.dispatch(
        command(initial, { type: "navigate", url: `http://127.0.0.1:${silent.port}/` }),
      );
      // Operators can tell the website did not answer; callers see the same error.
      await expect(navigation).rejects.toMatchObject({
        code: "outcome_unknown",
        failureReason: "destination_not_answered",
      });
      await expect(navigation).rejects.toThrow(
        "timeout: browser could not load the requested URL: its server did not respond within 2 seconds",
      );
      expect(Date.now() - started).toBeLessThan(10_000);
      // The tab stopped loading and still shows the page it had.
      expect(names(await driver.observe(initial.target.id))).toContain("Static page content");
      await expect(
        driver.openTarget(`http://127.0.0.1:${silent.port}/opened`),
      ).rejects.toMatchObject({ code: "timeout", failureReason: "destination_not_answered" });
      expect(await driver.listTargets()).toHaveLength(1);
      // A page that can't load names Chromium's reason.
      await expect(
        driver.openTarget(`http://127.0.0.1:${refusedPort}/refused`),
      ).rejects.toMatchObject({
        code: "resource_unavailable",
        message: "browser could not navigate to the requested URL (net::ERR_CONNECTION_REFUSED)",
        failureReason: "destination_connection_failed",
      });
      // So does a navigate action to it, behind its generic outcome_unknown.
      const current = await driver.observe(initial.target.id);
      await expect(
        driver.dispatch(
          command(current, { type: "navigate", url: `http://127.0.0.1:${refusedPort}/refused` }),
        ),
      ).rejects.toMatchObject({
        code: "outcome_unknown",
        failureReason: "destination_connection_failed",
      });
      // Chromium was still preparing the tabs that closed above; that
      // work must not hold the browser's shutdown.
      const closing = Date.now();
      await driver.close();
      expect(Date.now() - closing).toBeLessThan(10_000);
    } finally {
      silent.stop(true);
      await driver.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

chromiumE2e(
  "pasting an empty browser clipboard after a page's own Copy button fails instead of typing nothing",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-empty-paste-");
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
      let page = await driver.start(
        dataUrl(`<!doctype html><title>Code</title>
          <p id="code">CODE-1234</p>
          <button onclick="navigator.clipboard.writeText('CODE-1234').catch(() => {})">Copy code</button>
          <label>Code field <input id="field"></label>`),
      );
      // A website's Copy button writes to the browser's own clipboard, which
      // this BrowserSession's clipboard never reads.
      page = await driver.dispatch(
        command(page, {
          type: "click",
          locator: { kind: "role", role: "button", name: "Copy code", exact: true },
        }),
      );
      expect(driver.readClipboard()).toMatchObject({ revision: 0, text: "" });
      const paste = driver.dispatch(
        command(page, {
          type: "clipboard",
          operation: "paste",
          locator: { kind: "label", text: "Code field" },
        }),
      );
      await expect(paste).rejects.toMatchObject({ code: "invalid_action" });
      await expect(paste).rejects.toThrow("browser clipboard is empty, so nothing was pasted");
      // The supported route: copy the page's text, then paste it.
      page = await driver.observe(page.target.id);
      page = await driver.dispatch(
        command(page, {
          type: "clipboard",
          operation: "copy",
          locator: { kind: "css", selector: "#code" },
          content: "text",
        }),
      );
      page = await driver.dispatch(
        command(page, {
          type: "clipboard",
          operation: "paste",
          locator: { kind: "label", text: "Code field" },
        }),
      );
      // The field holds the pasted text, not only the clipboard.
      page = await driver.dispatch(command(page, { type: "clipboard", operation: "clear" }));
      const field = await driver.dispatch(
        command(page, {
          type: "clipboard",
          operation: "copy",
          locator: { kind: "label", text: "Code field" },
          content: "value",
        }),
      );
      expect(field.target.id).toBe(page.target.id);
      expect(driver.readClipboard().text).toBe("CODE-1234");
    } finally {
      await driver.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

chromiumE2e(
  "a link whose website never answers ends the click within the commit deadline and keeps the tab usable",
  async () => {
    const directory = await mkdtemp("/tmp/ogb-silent-link-");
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
      navigationCommitTimeoutMs: 2_000,
    });
    // Same site as the page, as a link to another part of one website is.
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/silent") {
          await Bun.sleep(120_000);
          return new Response("too late");
        }
        if (path === "/slow") {
          await Bun.sleep(500);
          return new Response("<!doctype html><title>Slow</title><h1>Slow page</h1>", {
            headers: { "content-type": "text/html" },
          });
        }
        return new Response(
          '<!doctype html><title>Start</title><h1>Start page</h1><a href="/silent">Silent link</a> <a href="/slow">Slow link</a>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const origin = `http://127.0.0.1:${server.port}`;
    try {
      const initial = await driver.start(`${origin}/`);
      const started = Date.now();
      // Chromium holds every read of the page while the link's request waits
      // for an answer; the click must not wait for its own read deadline.
      const click = driver.dispatch(
        command(initial, {
          type: "click",
          locator: { kind: "role", role: "link", name: "Silent link", exact: true },
        }),
      );
      await expect(click).rejects.toMatchObject({
        code: "outcome_unknown",
        failureReason: "destination_not_answered",
      });
      await expect(click).rejects.toThrow(
        `timeout: the page it opened (${origin}) did not load: its website did not answer within 2 seconds, so the browser stopped loading it and the tab still shows the previous page`,
      );
      expect(Date.now() - started).toBeLessThan(15_000);
      // The tab answers at once and still shows the page the click ran on.
      const reading = Date.now();
      const after = await driver.observe(initial.target.id);
      expect(Date.now() - reading).toBeLessThan(5_000);
      expect(after.target.url).toBe(`${origin}/`);
      expect(names(after)).toContain("Start page");
      // A website that answers within the deadline loads as before.
      const slow = await driver.dispatch(
        command(after, {
          type: "click",
          locator: { kind: "role", role: "link", name: "Slow link", exact: true },
        }),
      );
      expect(slow.target.url).toBe(`${origin}/slow`);
      expect(names(slow)).toContain("Slow page");
    } finally {
      await driver.close();
      server.stop(true);
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);
