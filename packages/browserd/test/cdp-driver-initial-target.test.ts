import { expect, test } from "bun:test";
import { AgentBrowserDriver, type BrowserCdpConnection } from "../src";
import { protectedFieldsProbeAnswer } from "./fixtures/protected-fields-probe";

test("fresh managed attestation needs one stable CDP browser PID across the OS witness", async () => {
  const process = {
    pid: 2001,
    birth: "synthetic-birth",
    executablePath: "/synthetic/chromium",
    profileDirectory: "/synthetic/profile",
    cdpEndpoint: "ws://127.0.0.1:12345/devtools/browser/11111111-1111-4111-8111-111111111111",
  };
  let calls = 0;
  let witnessed = 0;
  let info: unknown = undefined;
  let changedDuringWitness = false;
  const connection: BrowserCdpConnection = {
    async send<T>(method: string): Promise<T> {
      expect(method).toBe("SystemInfo.getProcessInfo");
      calls++;
      return { processInfo: info } as T;
    },
    on: () => () => {},
    waitForEvent: async () => {
      throw new Error("unused");
    },
    close() {},
  };
  const driver = new AgentBrowserDriver({
    browserSessionId: crypto.randomUUID(),
    controllerGeneration: "synthetic-initial-attestation",
    runner: {
      run: async <T>() => ({}) as T,
      async ownedProcessIdentity(endpoint, pid) {
        witnessed++;
        expect(endpoint).toBe(process.cdpEndpoint);
        expect(pid).toBe(process.pid);
        if (changedDuringWitness) info = [{ type: "browser", id: 2002 }];
        return process;
      },
    },
  });
  Object.assign(driver, { connection, connectionEndpoint: process.cdpEndpoint });
  await expect(driver.ownedProcessIdentity()).rejects.toThrow("identity");
  expect(witnessed).toBe(0);
  info = [{ type: "browser", id: 2001 }];
  expect(await driver.ownedProcessIdentity()).toEqual(process);
  expect(witnessed).toBe(1);
  info = [{ type: "browser", id: 0 }];
  await expect(driver.ownedProcessIdentity()).rejects.toThrow("exact owned");
  expect(witnessed).toBe(1);
  changedDuringWitness = true;
  info = [{ type: "browser", id: 2001 }];
  await expect(driver.ownedProcessIdentity()).rejects.toThrow("exact owned");
  expect(witnessed).toBe(2);
  expect(calls).toBe(6);
  await driver.detach();
});

test.each([undefined, "", "missing-target"])(
  "startup cannot borrow an existing tab when created target is %j",
  async (createdTargetId) => {
    const calls: string[] = [];
    const connection: BrowserCdpConnection = {
      async send<T>(method: string): Promise<T> {
        calls.push(method);
        if (method === "Browser.getVersion") return { product: "Chrome/151" } as T;
        if (method === "Target.createTarget") return { targetId: createdTargetId } as T;
        if (method === "Target.getTargets") {
          return {
            targetInfos: [
              { targetId: "user-page", type: "page", url: "https://example.com/" },
              { targetId: "user-blank", type: "page", url: "about:blank" },
            ],
          } as T;
        }
        if (method === "Target.setDiscoverTargets") return {} as T;
        throw new Error(`must not touch an existing tab: ${method}`);
      },
      on: () => () => {},
      waitForEvent: async () => {
        throw new Error("must not wait for an existing tab event");
      },
      close() {},
    };
    const driver = new AgentBrowserDriver({
      browserSessionId: crypto.randomUUID(),
      controllerGeneration: "initial-target-test",
      targetLifecycle: "cdp",
      focusEmulation: true,
      runner: {
        async run<T>(args: readonly string[]): Promise<T> {
          if (args[0] === "get") return { cdpUrl: "ws://localhost/test" } as T;
          if (args[0] === "close") return {} as T;
          throw new Error(`unexpected command: ${args[0]}`);
        },
      },
      connect: async () => connection,
    });
    try {
      if (createdTargetId) {
        await expect(driver.start("https://destination.example/")).rejects.toMatchObject({
          code: "target_not_found",
        });
      } else {
        await expect(driver.start("https://destination.example/")).rejects.toThrow(
          "browser did not return its initial page target",
        );
      }
      expect(calls.filter((method) => method === "Target.createTarget")).toHaveLength(1);
      expect(calls).not.toContain("Target.attachToTarget");
      expect(calls).not.toContain("Target.activateTarget");
      expect(calls).not.toContain("Page.navigate");
    } finally {
      await driver.close();
    }
  },
  10_000,
);

test.each([
  undefined,
  [],
  [{ type: "browser", id: 2002 }],
  [{ type: "renderer", id: 2001 }],
  [
    { type: "browser", id: 2001 },
    { type: "browser", id: 2001 },
  ],
])(
  "reattachment rejects unmatched CDP process proof %j before target/configuration commands",
  async (processInfo) => {
    const calls: string[] = [];
    let disconnected = 0,
      launches = 0;
    const process = {
      pid: 2001,
      birth: "synthetic-birth",
      executablePath: "/synthetic/chrome",
      profileDirectory: "/synthetic/profile",
      cdpEndpoint: "ws://127.0.0.1:12345/devtools/browser/11111111-1111-4111-8111-111111111111",
    };
    const connection: BrowserCdpConnection = {
      async send<T>(method: string): Promise<T> {
        calls.push(method);
        if (method === "SystemInfo.getProcessInfo") return { processInfo } as T;
        throw new Error("must not configure an unproven process");
      },
      on: () => () => {},
      waitForEvent: async () => {
        throw new Error("unused");
      },
      close() {
        disconnected++;
      },
    };
    const driver = new AgentBrowserDriver({
      browserSessionId: crypto.randomUUID(),
      controllerGeneration: "synthetic-reattach",
      runner: {
        reattachedOwnedProcess: process,
        async run<T>(args: readonly string[]): Promise<T> {
          if (args[0] === "get") return { cdpUrl: process.cdpEndpoint } as T;
          launches++;
          throw new Error("must not launch");
        },
      },
      connect: async () => connection,
    });
    await expect(driver.start()).rejects.toThrow("owned browser");
    expect(calls).toEqual(["SystemInfo.getProcessInfo"]);
    expect(disconnected).toBe(1);
    expect(launches).toBe(0);
    await driver.detach();
  },
);

test("exact owned CDP PID proof precedes configuration; detach never terminates its browser", async () => {
  const calls: string[] = [];
  let terminated = 0;
  const process = {
    pid: 2001,
    birth: "synthetic-birth",
    executablePath: "/synthetic/chrome",
    profileDirectory: "/synthetic/profile",
    cdpEndpoint: "ws://127.0.0.1:12345/devtools/browser/11111111-1111-4111-8111-111111111111",
  };
  const connection: BrowserCdpConnection = {
    async send<T>(method: string): Promise<T> {
      calls.push(method);
      if (method === "SystemInfo.getProcessInfo")
        return { processInfo: [{ type: "browser", id: 2001 }] } as T;
      if (method === "Browser.getVersion") return { product: "Chrome/151" } as T;
      if (method === "Target.setDiscoverTargets") return {} as T;
      if (method === "Target.getTargets") return { targetInfos: [] } as T;
      if (method === "Target.createTarget") return {} as T;
      throw new Error("unexpected target command");
    },
    on: () => () => {},
    waitForEvent: async () => {
      throw new Error("unused");
    },
    close() {},
  };
  const driver = new AgentBrowserDriver({
    browserSessionId: crypto.randomUUID(),
    controllerGeneration: "synthetic-reattach",
    runner: {
      reattachedOwnedProcess: process,
      async run<T>() {
        return { cdpUrl: process.cdpEndpoint } as T;
      },
      async terminate() {
        terminated++;
      },
    },
    connect: async () => connection,
  });
  await expect(driver.start()).rejects.toThrow("initial page target");
  expect(calls[0]).toBe("SystemInfo.getProcessInfo");
  expect(calls).not.toContain("Page.navigate");
  await driver.detach();
  expect(terminated).toBe(0);
});

test("startup never uses the hidden metadata tab Chrome still lists after closing it", async () => {
  // Chrome acknowledges Target.closeTarget before the tab is gone. Until then
  // it lists the tab and auto-attaches to it as an ordinary page, and any
  // later command to it fails because the tab ends.
  const sent: Array<{ method: string; sessionId: string | null }> = [];
  const listeners: Array<{ method: string; listener: (event: never) => void }> = [];
  let helperClosed = false;
  const emit = (method: string, params: Record<string, unknown>) => {
    for (const entry of listeners)
      if (entry.method === method) entry.listener({ method, params, sessionId: null } as never);
  };
  const helper = {
    targetId: "helper",
    type: "page",
    title: "Browser metadata",
    url: "about:blank",
  };
  const startup = { targetId: "startup", type: "page", title: "", url: "about:blank" };
  const connection: BrowserCdpConnection = {
    async send<T>(
      method: string,
      params: Record<string, unknown> = {},
      options?: Parameters<BrowserCdpConnection["send"]>[2],
    ): Promise<T> {
      const sessionId = options?.sessionId ?? null;
      sent.push({ method, sessionId });
      if (helperClosed && sessionId?.startsWith("helper"))
        throw new Error(`CDP ${method} target session detached`);
      const probe = protectedFieldsProbeAnswer(method, params);
      if (probe) return probe as T;
      switch (method) {
        case "Browser.getVersion":
          return { product: "Chrome/151.0.1.2", userAgent: "Synthetic" } as T;
        case "Target.createTarget":
          expect(params.hidden).toBe(true);
          return { targetId: "helper" } as T;
        case "Target.attachToTarget":
          return { sessionId: `${String(params.targetId)}-session` } as T;
        case "Target.closeTarget":
          expect(params.targetId).toBe("helper");
          helperClosed = true;
          return { success: true } as T;
        case "Target.setAutoAttach":
          if (sessionId === null)
            for (const targetInfo of [helper, startup])
              emit("Target.attachedToTarget", {
                sessionId: `${targetInfo.targetId}-auto`,
                targetInfo,
                waitingForDebugger: false,
              });
          return {} as T;
        case "Target.getTargets":
          return { targetInfos: [helper, startup] } as T;
        case "Page.getFrameTree":
          return {
            frameTree: { frame: { id: "frame-1", loaderId: "loader-1", url: "about:blank" } },
          } as T;
        case "Runtime.evaluate":
          if (sessionId === "helper-session")
            return {
              result: {
                value: {
                  brands: [{ brand: "Chromium", version: "151" }],
                  platform: "Linux",
                  platformVersion: "",
                  architecture: "",
                  model: "",
                  mobile: false,
                },
              },
            } as T;
          return { result: { value: "complete" } } as T;
        case "DOMSnapshot.captureSnapshot":
          return { strings: [], documents: [] } as T;
        case "Accessibility.getFullAXTree":
          return { nodes: [] } as T;
        default:
          return {} as T;
      }
    },
    on: (method, listener) => {
      const entry = { method, listener: listener as (event: never) => void };
      listeners.push(entry);
      return () => {
        const index = listeners.indexOf(entry);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    waitForEvent: async (method) => ({ method, params: {}, sessionId: null }) as never,
    close() {},
  };
  const driver = new AgentBrowserDriver({
    browserSessionId: crypto.randomUUID(),
    controllerGeneration: "metadata-tab-test",
    completeClientHints: true,
    runner: { run: async <T>() => ({ cdpUrl: "ws://localhost/test" }) as T },
    connect: async () => connection,
  });
  try {
    const observation = await driver.start();
    expect(helperClosed).toBe(true);
    expect(observation.target.id).toBe("startup");
    expect((await driver.listTargets()).map((target) => target.id)).toEqual(["startup"]);
    const closedAt = sent.findIndex((call) => call.method === "Target.closeTarget");
    expect(sent.slice(closedAt).filter((call) => call.sessionId?.startsWith("helper"))).toEqual([]);
    // The page that is really there still gets its own setup.
    expect(sent.some((call) => call.sessionId === "startup-auto")).toBe(true);
  } finally {
    await driver.detach();
  }
});
