import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  BrowserInteractionController,
  InteractionDefiniteDriverError,
} from "@opengeni/interaction";
import type { BrowserActionCommand } from "@opengeni/contracts";
import { AgentBrowserDriver } from "../src/cdp-driver";
import { type BrowserCdpConnection } from "../src/cdp-driver/types";
import { AttachedChromeCdpConnection } from "../src/attached-cdp";
import { type AttachedBrowserBridgeTransport } from "../src/attached-cdp/bridge";
import { CdpCommandTimeoutError, CdpProtocolError, CdpTransportError } from "../src/cdp";
import { AttachedBrowserBridgeError } from "../src/attached-bridge";
import { protectedFieldsProbeAnswer } from "./fixtures/protected-fields-probe";

class DetachmentBridge implements AttachedBrowserBridgeTransport {
  readonly commands: Array<Readonly<Record<string, unknown>>> = [];
  readonly attached = new Set<string>();
  readonly events: Array<Record<string, unknown>> = [];
  /** How many documents each tab has loaded since its first. */
  readonly navigations = new Map<string, number>();
  private sequence = 0;
  beforeAttachReply: (() => Promise<void>) | null = null;
  beforeCommandReply: ((method: unknown) => Promise<void>) | null = null;

  detach(tabId: string, reason: "target_closed" | "canceled_by_user"): void {
    this.attached.delete(tabId);
    this.event(tabId, "OpenGeni.debuggerDetached", { reason });
  }

  /** The tab loads a new document, as a navigation the driver does not see. */
  navigate(tabId: string): void {
    this.navigations.set(tabId, (this.navigations.get(tabId) ?? 0) + 1);
  }

  event(tabId: string, method: string, params: Record<string, unknown>): void {
    this.events.push({ sequence: ++this.sequence, tabId, sessionId: null, method, params });
  }

  async request<T>(payload: Readonly<Record<string, unknown>>): Promise<T> {
    this.commands.push(payload);
    switch (payload.type) {
      case "tabs.list":
        return {
          tabs: ["7", "8"].map((id) => ({
            id,
            title: "Fixture",
            active: id === "7",
            controllable: true,
            url: `https://browser.example.test/${id}`,
          })),
        } as T;
      case "debugger.attach":
        this.attached.add(String(payload.tabId));
        await this.beforeAttachReply?.();
        return { attached: true } as T;
      case "debugger.detach":
        this.attached.delete(String(payload.tabId));
        return { detached: true } as T;
      case "debugger.poll": {
        const events = this.events.filter(
          (event) => Number(event.sequence) > Number(payload.afterSequence),
        );
        return { events, cursor: events.at(-1)?.sequence ?? this.sequence, truncated: false } as T;
      }
      case "debugger.command": {
        const id = String(payload.tabId);
        if (!this.attached.has(id)) throw new Error("fixture debugger disconnected");
        let result: unknown = {};
        if (payload.method === "Page.getFrameTree")
          result = {
            frameTree: {
              frame: {
                id: `frame-${id}`,
                loaderId: `loader-${id}-${this.navigations.get(id) ?? 0}`,
                url: `https://browser.example.test/${id}`,
              },
            },
          };
        if (payload.method === "Page.getLayoutMetrics")
          result = {
            cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
            cssVisualViewport: {
              pageX: 0,
              pageY: 0,
              clientWidth: 800,
              clientHeight: 600,
              scale: 1,
            },
            cssContentSize: { x: 0, y: 0, width: 800, height: 600 },
          };
        if (payload.method === "Accessibility.getFullAXTree") result = { nodes: [] };
        if (payload.method === "DOMSnapshot.captureSnapshot")
          result = { strings: [], documents: [] };
        if (payload.method === "Runtime.evaluate")
          result = {
            result: {
              value: String((payload.params as Record<string, unknown>)?.expression).includes(
                "innerWidth",
              )
                ? { width: 800, height: 600 }
                : 1,
            },
          };
        result = protectedFieldsProbeAnswer(String(payload.method), payload.params) ?? result;
        await this.beforeCommandReply?.(payload.method);
        return { result } as T;
      }
      default:
        return {} as T;
    }
  }
  close(): void {}
}

/** A bridge like the current extension's: each attachment has a number, and a
 * command naming an attachment that has ended is refused. */
class FencedBridge extends DetachmentBridge {
  private lastAttachment = 0;
  readonly attachments = new Map<string, number>();

  override detach(tabId: string, reason: "target_closed" | "canceled_by_user"): void {
    const attachment = this.attachments.get(tabId);
    this.attachments.delete(tabId);
    this.attached.delete(tabId);
    this.event(tabId, "OpenGeni.debuggerDetached", { reason, attachment });
  }

  /** Chrome ends the tab's attachment, but its detach event is reported
   * only later. */
  detachSilently(tabId: string): number | undefined {
    const attachment = this.attachments.get(tabId);
    this.attachments.delete(tabId);
    this.attached.delete(tabId);
    return attachment;
  }

  override async request<T>(payload: Readonly<Record<string, unknown>>): Promise<T> {
    const tabId = String(payload.tabId);
    if (payload.type === "debugger.attach") {
      if (!this.attachments.has(tabId)) this.attachments.set(tabId, ++this.lastAttachment);
      const reply = await super.request<Record<string, unknown>>(payload);
      return { ...reply, attachment: this.attachments.get(tabId) } as T;
    }
    if (
      payload.type === "debugger.command" &&
      this.attachments.has(tabId) &&
      payload.attachment !== undefined &&
      payload.attachment !== this.attachments.get(tabId)
    ) {
      this.commands.push(payload);
      throw new AttachedBrowserBridgeError(
        "debugger_unavailable",
        "The attachment this command was sent for has ended",
        false,
      );
    }
    return await super.request<T>(payload);
  }
}

async function fixture<B extends DetachmentBridge = DetachmentBridge>(
  bridge: B = new DetachmentBridge() as B,
) {
  const connection = new AttachedChromeCdpConnection(bridge, {
    browserName: "Chrome",
    browserVersion: "151.0.0.0",
  });
  const driver = new AgentBrowserDriver({
    browserSessionId: randomUUID(),
    controllerGeneration: `fixture-${randomUUID()}`,
    engine: "chrome",
    focusEmulation: false,
    runner: {
      async run<T>() {
        return { cdpUrl: "opengeni-attached://local" } as T;
      },
    },
    connect: async () => connection,
  });
  await driver.start();
  return { bridge, connection, driver };
}

async function drainDetach(bridge: DetachmentBridge): Promise<void> {
  const start = bridge.commands.filter((command) => command.type === "debugger.poll").length;
  const deadline = Date.now() + 1000;
  while (bridge.commands.filter((command) => command.type === "debugger.poll").length <= start) {
    if (Date.now() > deadline) throw new Error("fixture polling did not advance");
    await Bun.sleep(1);
  }
  await Bun.sleep(0);
}

test("reattaches only the disconnected tab and invalidates its old causal fences once its page changed", async () => {
  const { bridge, connection, driver } = await fixture();
  try {
    const before = await driver.observe("7");
    const other = await driver.observe("8");
    bridge.detach("7", "target_closed");
    await drainDetach(bridge);
    bridge.navigate("7");
    const after = await driver.observe("7");
    expect(after.target.targetGeneration).not.toBe(before.target.targetGeneration);
    expect(after.target.documentGeneration).not.toBe(before.target.documentGeneration);
    expect(after.frameId).not.toBe(before.frameId);
    const untouched = await driver.observe("8");
    expect(untouched.target.targetGeneration).toBe(other.target.targetGeneration);
    expect(untouched.target.documentGeneration).toBe(other.target.documentGeneration);
    expect(untouched.frameId).toBe(other.frameId);
    expect(
      bridge.commands.filter((c) => c.type === "debugger.attach" && c.tabId === "7"),
    ).toHaveLength(2);
    expect(
      bridge.commands.filter((c) => c.type === "debugger.attach" && c.tabId === "8"),
    ).toHaveLength(1);
    await expect(
      driver.dispatch({
        protocolVersion: 1,
        actor: { kind: "agent", subjectId: "agent:test" },
        operationId: randomUUID(),
        browserSessionId: before.browserSessionId,
        controllerGeneration: before.target.controllerGeneration,
        targetId: "7",
        expectedTargetGeneration: before.target.targetGeneration,
        expectedDocumentGeneration: before.target.documentGeneration!,
        expectedFrameId: before.frameId,
        observationMode: "none",
        action: { type: "pointer", action: "click", x: 10, y: 10 },
      }),
    ).rejects.toMatchObject({ code: "target_stale" });
    expect(
      bridge.commands.some(
        (c) =>
          c.type === "tabs.create" ||
          c.type === "tabs.close" ||
          c.method === "Page.navigate" ||
          String(c.method).startsWith("Input."),
      ),
    ).toBe(false);
  } finally {
    connection.close();
  }
});

test("an observation made before the tab's debugging ended still acts on its unchanged page", async () => {
  // A password manager shows its inline menu (another extension's frame), and
  // Chrome ends the attachment of the tab without changing its page.
  const { bridge, connection, driver } = await fixture();
  try {
    const before = await driver.observe("7");
    bridge.detach("7", "target_closed");
    await drainDetach(bridge);
    // Before, the click was refused as targeting an earlier target generation.
    await driver.dispatch({
      protocolVersion: 1,
      actor: { kind: "agent", subjectId: "agent:test" },
      operationId: randomUUID(),
      browserSessionId: before.browserSessionId,
      controllerGeneration: before.target.controllerGeneration,
      targetId: "7",
      expectedTargetGeneration: before.target.targetGeneration,
      expectedDocumentGeneration: before.target.documentGeneration!,
      expectedFrameId: before.frameId,
      observationMode: "none",
      action: { type: "pointer", action: "click", x: 10, y: 10 },
    });
    expect(
      bridge.commands.filter((c) => c.type === "debugger.attach" && c.tabId === "7"),
    ).toHaveLength(2);
    expect(
      bridge.commands.filter((c) => c.method === "Input.dispatchMouseEvent").length,
    ).toBeGreaterThan(0);
    // Ended again, while attaching once more, it still keeps that authority.
    bridge.detach("7", "target_closed");
    await drainDetach(bridge);
    let endedWhileAttaching = false;
    bridge.beforeAttachReply = async () => {
      if (endedWhileAttaching) return;
      endedWhileAttaching = true;
      bridge.detach("7", "target_closed");
    };
    await driver.observe("7").catch(() => undefined);
    bridge.beforeAttachReply = null;
    const after = await driver.observe("7");
    expect(endedWhileAttaching).toBe(true);
    expect(after.target.targetGeneration).toBe(before.target.targetGeneration);
    expect(after.target.documentGeneration).toBe(before.target.documentGeneration);
    expect(after.frameId).toBe(before.frameId);
  } finally {
    connection.close();
  }
});

test("a background tab drawn before its debugging ended takes input on its unchanged page without a new capture", async () => {
  // The agent's tab opened in the background and has never been shown, so
  // the first input has it draw with a capture. A password manager's menu
  // then ends the attachment, and while that frame is in the page Chrome
  // refuses captures. The same document has still drawn.
  const bridge = new DetachmentBridge();
  let refuseCaptures = false;
  bridge.beforeCommandReply = async (method) => {
    if (method === "Page.captureScreenshot" && refuseCaptures)
      throw new Error("Cannot access a chrome-extension:// URL of different extension");
  };
  const neverShown = bridge.request.bind(bridge);
  bridge.request = async <T>(payload: Readonly<Record<string, unknown>>): Promise<T> => {
    const expression = String((payload.params as Record<string, unknown>)?.expression ?? "");
    if (
      payload.method === "Page.createIsolatedWorld" &&
      bridge.attached.has(String(payload.tabId))
    ) {
      bridge.commands.push(payload);
      return { result: { executionContextId: 1 } } as T;
    }
    if (payload.method === "Runtime.evaluate" && expression.includes("visibility-state")) {
      bridge.commands.push(payload);
      return { result: { result: { value: false } } } as T;
    }
    return await neverShown<T>(payload);
  };
  const { connection, driver } = await fixture(bridge);
  const click = (observation: Awaited<ReturnType<typeof driver.observe>>) =>
    driver.dispatch({
      protocolVersion: 1,
      actor: { kind: "agent", subjectId: "agent:test" },
      operationId: randomUUID(),
      browserSessionId: observation.browserSessionId,
      controllerGeneration: observation.target.controllerGeneration,
      targetId: "7",
      expectedTargetGeneration: observation.target.targetGeneration,
      expectedDocumentGeneration: observation.target.documentGeneration!,
      expectedFrameId: observation.frameId,
      observationMode: "none",
      action: { type: "pointer", action: "click", x: 10, y: 10 },
    });
  const captures = () =>
    bridge.commands.filter((c) => c.method === "Page.captureScreenshot").length;
  const presses = () =>
    bridge.commands.filter((c) => c.method === "Input.dispatchMouseEvent").length;
  try {
    const before = await driver.observe("7");
    await click(before);
    expect(captures()).toBeGreaterThan(0);
    const pressed = presses();
    expect(pressed).toBeGreaterThan(0);
    bridge.detach("7", "target_closed");
    await drainDetach(bridge);
    refuseCaptures = true;
    const captured = captures();
    await click(before);
    expect(captures()).toBe(captured);
    expect(presses()).toBeGreaterThan(pressed);
    expect(
      bridge.commands.filter((c) => c.type === "debugger.attach" && c.tabId === "7"),
    ).toHaveLength(2);
  } finally {
    connection.close();
  }
});

for (const after of ["a lost and refused reattach", "an unresponsive tab"] as const)
  test(`an activation followed by ${after} is an unknown outcome, not a failure`, async () => {
    // The tab really was brought to the front before the failure, so the
    // action may have taken effect.
    class RefusingBridge extends DetachmentBridge {
      refuse = false;
      override async request<T>(payload: Readonly<Record<string, unknown>>): Promise<T> {
        if (payload.type === "debugger.attach" && this.refuse) {
          this.commands.push(payload);
          throw new AttachedBrowserBridgeError(
            "driver_rejected",
            "Another debugger is already attached to the tab with id: 7.",
            false,
          );
        }
        return await super.request<T>(payload);
      }
    }
    const bridge = new RefusingBridge();
    const connection = new AttachedChromeCdpConnection(bridge, {
      browserName: "Chrome",
      browserVersion: "151.0.0.0",
    });
    let activated = false;
    let timedOut = false;
    const wrapped: BrowserCdpConnection = {
      on: connection.on.bind(connection),
      waitForEvent: connection.waitForEvent.bind(connection),
      close: connection.close.bind(connection),
      async send<T>(
        method: string,
        params: Readonly<Record<string, unknown>> = {},
        options: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal } = {},
      ) {
        if (after === "an unresponsive tab" && activated && options.sessionId) {
          timedOut = true;
          throw new CdpCommandTimeoutError(method, options.sessionId);
        }
        const reply = await connection.send<T>(method, params, options);
        if (method === "Target.activateTarget") {
          activated = true;
          if (after === "a lost and refused reattach") {
            bridge.refuse = true;
            bridge.detach("7", "target_closed");
            await drainDetach(bridge);
          }
        }
        return reply;
      },
    };
    const browserSessionId = randomUUID();
    const controllerGeneration = `fixture-${randomUUID()}`;
    const driver = new AgentBrowserDriver({
      browserSessionId,
      controllerGeneration,
      engine: "chrome",
      focusEmulation: false,
      runner: {
        async run<T>() {
          return { cdpUrl: "opengeni-attached://local" } as T;
        },
      },
      connect: async () => wrapped,
    });
    await driver.start();
    const controller = new BrowserInteractionController({
      browserSessionId,
      controllerGeneration,
      driver,
    });
    try {
      const observation = await controller.observe("7");
      const receipt = await controller.run({
        protocolVersion: 1,
        actor: { kind: "agent", subjectId: "agent:test" },
        operationId: randomUUID(),
        browserSessionId,
        controllerGeneration,
        targetId: "7",
        expectedTargetGeneration: observation.target.targetGeneration,
        expectedDocumentGeneration: observation.target.documentGeneration!,
        expectedFrameId: observation.frameId,
        action: { type: "activate" },
      });
      expect(after === "a lost and refused reattach" ? bridge.refuse : timedOut).toBe(true);
      expect(receipt.state).toBe("outcome_unknown");
      expect(receipt.error?.code).toBe(
        after === "a lost and refused reattach" ? "outcome_unknown" : "tab_not_responding",
      );
      if (after === "a lost and refused reattach")
        expect(receipt.error?.message).toStartWith("The tab disconnected while browser input");
    } finally {
      await driver.close().catch(() => undefined);
      connection.close();
    }
  });

function barrier() {
  let entered!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    arrived,
    release,
    hold: async () => {
      entered();
      await done;
    },
  };
}

test("detachment before the attach reply never installs a dead session", async () => {
  const bridge = new DetachmentBridge();
  const connection = new AttachedChromeCdpConnection(bridge, {
    browserName: "Chrome",
    browserVersion: "151.0.0.0",
  });
  const held = barrier();
  bridge.beforeAttachReply = held.hold;
  try {
    const attaching = connection.send("Target.attachToTarget", { targetId: "7" });
    await held.arrived;
    bridge.detach("7", "target_closed");
    await drainDetach(bridge);
    held.release();
    await expect(attaching).rejects.toMatchObject({
      code: "resource_unavailable",
      retryable: true,
    });
    expect(bridge.commands.some((c) => c.type === "debugger.command")).toBe(false);
    bridge.beforeAttachReply = null;
    await expect(
      connection.send("Target.attachToTarget", { targetId: "7" }),
    ).resolves.toHaveProperty("sessionId");
  } finally {
    held.release();
    connection.close();
  }
});

test("late input completion after detachment remains outcome unknown without replay", async () => {
  const { bridge, connection, driver } = await fixture();
  const held = barrier();
  try {
    const observation = await driver.observe("7");
    bridge.beforeCommandReply = async (method) => {
      if (method === "Input.dispatchMouseEvent") await held.hold();
    };
    const input = driver.dispatch({
      protocolVersion: 1,
      actor: { kind: "agent", subjectId: "agent:test" },
      operationId: randomUUID(),
      browserSessionId: observation.browserSessionId,
      controllerGeneration: observation.target.controllerGeneration,
      targetId: "7",
      expectedTargetGeneration: observation.target.targetGeneration,
      expectedDocumentGeneration: observation.target.documentGeneration!,
      expectedFrameId: observation.frameId,
      observationMode: "none",
      action: { type: "pointer", action: "click", x: 10, y: 10 },
    });
    await held.arrived;
    bridge.detach("7", "target_closed");
    await drainDetach(bridge);
    held.release();
    await expect(input).rejects.toMatchObject({ code: "outcome_unknown" });
    expect(bridge.commands.filter((c) => c.method === "Input.dispatchMouseEvent")).toHaveLength(1);
    expect(bridge.commands.filter((c) => c.type === "debugger.attach")).toHaveLength(1);
    await expect(driver.observe("7")).rejects.toMatchObject({
      code: "resource_unavailable",
      retryable: false,
    });
    await expect(driver.observe("8")).resolves.toMatchObject({ target: { id: "8" } });
    expect(bridge.commands.filter((c) => c.method === "Input.dispatchMouseEvent")).toHaveLength(1);
  } finally {
    held.release();
    connection.close();
  }
});

test("user cancellation is a typed unavailable result without silently reattaching", async () => {
  const { bridge, connection, driver } = await fixture();
  try {
    bridge.detach("7", "canceled_by_user");
    await drainDetach(bridge);
    await expect(driver.observe("7")).rejects.toMatchObject({
      code: "resource_unavailable",
      retryable: false,
    });
    await expect(driver.observe("7")).rejects.toMatchObject({
      code: "resource_unavailable",
      retryable: false,
    });
    expect(
      bridge.commands.filter((c) => c.type === "debugger.attach" && c.tabId === "7"),
    ).toHaveLength(1);
    await expect(driver.observe("8")).resolves.toMatchObject({ target: { id: "8" } });
  } finally {
    connection.close();
  }
});

test("a new tab attachment cannot revive commands using its disconnected session id", async () => {
  const bridge = new DetachmentBridge();
  const connection = new AttachedChromeCdpConnection(bridge, {
    browserName: "Chrome",
    browserVersion: "151.0.0.0",
  });
  try {
    const first = await connection.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: "7",
    });
    bridge.detach("7", "target_closed");
    await drainDetach(bridge);
    const second = await connection.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: "7",
    });
    expect(second.sessionId).not.toBe(first.sessionId);
    const count = bridge.commands.length;
    await expect(
      connection.send("Page.getFrameTree", {}, { sessionId: first.sessionId }),
    ).rejects.toMatchObject({ code: "resource_unavailable" });
    expect(bridge.commands).toHaveLength(count);
    await expect(
      connection.send("Page.getFrameTree", {}, { sessionId: second.sessionId }),
    ).resolves.toHaveProperty("frameTree");
  } finally {
    connection.close();
  }
});

test("detachment during a semantic read discards that observation and reads again on a new attachment", async () => {
  const { bridge, connection, driver } = await fixture();
  const held = barrier();
  try {
    const first = await driver.observe("7");
    let heldAx = false;
    bridge.beforeCommandReply = async (method) => {
      if (method !== "Accessibility.getFullAXTree" || heldAx) return;
      heldAx = true;
      await held.hold();
    };
    const observing = driver.observe("7");
    await held.arrived;
    bridge.detach("7", "target_closed");
    await drainDetach(bridge);
    held.release();
    const after = await observing;
    // Read on a new attachment, of the same document.
    expect(bridge.commands.filter((c) => c.type === "debugger.attach")).toHaveLength(2);
    expect(after.target.targetGeneration).toBe(first.target.targetGeneration);
    expect(after.target.documentGeneration).toBe(first.target.documentGeneration);
    expect(after.frameId).toBe(first.frameId);
    expect(bridge.commands.some((c) => String(c.method).startsWith("Input."))).toBe(false);
  } finally {
    held.release();
    connection.close();
  }
});

test("detachment during driver initialization cannot publish its old target state", async () => {
  const { bridge, connection, driver } = await fixture();
  const held = barrier();
  try {
    bridge.beforeCommandReply = async (method) => {
      if (method === "Page.enable") await held.hold();
    };
    const observing = driver.observe("8");
    await held.arrived;
    bridge.detach("8", "target_closed");
    await drainDetach(bridge);
    held.release();
    await expect(observing).rejects.toThrow();
    bridge.beforeCommandReply = null;
    await expect(driver.observe("8")).resolves.toMatchObject({ target: { id: "8" } });
    expect(
      bridge.commands.filter((c) => c.type === "debugger.attach" && c.tabId === "8"),
    ).toHaveLength(2);
    await expect(driver.observe("7")).resolves.toMatchObject({ target: { id: "7" } });
    expect(bridge.commands.some((c) => c.type === "tabs.close")).toBe(false);
  } finally {
    held.release();
    connection.close();
  }
});

test("an obsolete session detach event cannot invalidate its replacement attachment", async () => {
  const { bridge, connection, driver } = await fixture();
  try {
    const attached = await connection.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: "7",
    });
    bridge.detach("7", "target_closed");
    await drainDetach(bridge);
    const current = await driver.observe("7");
    bridge.event("7", "Target.detachedFromTarget", {
      targetId: "7",
      sessionId: attached.sessionId,
    });
    await drainDetach(bridge);
    const after = await driver.observe("7");
    expect(after.target.targetGeneration).toBe(current.target.targetGeneration);
    expect(after.target.documentGeneration).toBe(current.target.documentGeneration);
    expect(after.frameId).toBe(current.frameId);
    expect(
      bridge.commands.filter((c) => c.type === "debugger.attach" && c.tabId === "7"),
    ).toHaveLength(3);
  } finally {
    connection.close();
  }
});

test("a failed input reply cannot admit a replacement attachment before its late command settles", async () => {
  const bridge = new DetachmentBridge();
  const connection = new AttachedChromeCdpConnection(bridge, {
    browserName: "Chrome",
    browserVersion: "151.0.0.0",
  });
  try {
    const attached = await connection.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: "7",
    });
    bridge.beforeCommandReply = async (method) => {
      if (method === "Input.dispatchMouseEvent")
        throw new CdpTransportError("fixture reply unavailable");
    };
    await expect(
      connection.send(
        "Input.dispatchMouseEvent",
        { type: "mousePressed", x: 10, y: 10 },
        { sessionId: attached.sessionId },
      ),
    ).rejects.toBeInstanceOf(CdpTransportError);
    bridge.detach("7", "target_closed");
    await drainDetach(bridge);
    await expect(connection.send("Target.attachToTarget", { targetId: "7" })).rejects.toMatchObject(
      { code: "resource_unavailable", retryable: false },
    );
    expect(bridge.commands.filter((c) => c.type === "debugger.attach")).toHaveLength(1);
    expect(bridge.commands.filter((c) => c.method === "Input.dispatchMouseEvent")).toHaveLength(1);
    await expect(
      connection.send("Target.attachToTarget", { targetId: "8" }),
    ).resolves.toHaveProperty("sessionId");
  } finally {
    connection.close();
  }
});

for (const kind of ["mousePressed", "keyDown"] as const) {
  test(`an acknowledged ${kind} followed by detach journals unknown without replay`, async () => {
    const bridge = new DetachmentBridge();
    const connection = new AttachedChromeCdpConnection(bridge, {
      browserName: "Chrome",
      browserVersion: "151.0.0.0",
    });
    let detached = false;
    const wrapped: BrowserCdpConnection = {
      on: connection.on.bind(connection),
      waitForEvent: connection.waitForEvent.bind(connection),
      close: connection.close.bind(connection),
      async send<T>(
        method: string,
        params: Readonly<Record<string, unknown>> = {},
        options: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal } = {},
      ) {
        const reply = await connection.send<T>(method, params, options);
        if (!detached && params.type === kind) {
          detached = true;
          bridge.detach("7", "target_closed");
          await drainDetach(bridge);
        }
        return reply;
      },
    };
    const browserSessionId = randomUUID();
    const controllerGeneration = `fixture-${randomUUID()}`;
    const driver = new AgentBrowserDriver({
      browserSessionId,
      controllerGeneration,
      engine: "chrome",
      focusEmulation: false,
      runner: {
        async run<T>() {
          return { cdpUrl: "opengeni-attached://local" } as T;
        },
      },
      connect: async () => wrapped,
    });
    await driver.start();
    const journal: string[] = [];
    const controller = new BrowserInteractionController({
      browserSessionId,
      controllerGeneration,
      driver,
      onJournalRecord: (record) => {
        journal.push(record.receipt.state);
      },
    });
    try {
      const observation = await controller.observe("7");
      const command: BrowserActionCommand = {
        protocolVersion: 1,
        actor: { kind: "agent", subjectId: "agent:test" },
        operationId: randomUUID(),
        browserSessionId,
        controllerGeneration,
        targetId: "7",
        expectedTargetGeneration: observation.target.targetGeneration,
        expectedDocumentGeneration: observation.target.documentGeneration!,
        expectedFrameId: observation.frameId,
        observationMode: "none",
        action:
          kind === "mousePressed"
            ? { type: "pointer", action: "click", x: 10, y: 10 }
            : { type: "press", key: "A" },
      };
      const receipt = await controller.run(command);
      const inputs = () => bridge.commands.filter((c) => String(c.method).startsWith("Input."));
      const count = inputs().length;
      expect(inputs().some((c) => (c.params as Record<string, unknown>).type === kind)).toBe(true);
      expect(
        inputs().some(
          (c) =>
            (c.params as Record<string, unknown>).type ===
            (kind === "mousePressed" ? "mouseReleased" : "keyUp"),
        ),
      ).toBe(false);
      expect(receipt.state).toBe("outcome_unknown");
      expect(journal).toEqual(["prepared", "dispatched", "outcome_unknown"]);
      expect((await controller.run(command)).state).toBe("outcome_unknown");
      expect(inputs()).toHaveLength(count);
    } finally {
      connection.close();
    }
  });
}

for (const method of [
  "Page.navigateToHistoryEntry",
  "DOM.focus",
  "DOM.scrollIntoViewIfNeeded",
  "Emulation.setDeviceMetricsOverride",
  "Emulation.setTouchEmulationEnabled",
  "Page.setInterceptFileChooserDialog",
  "Runtime.callFunctionOn",
  "Page.unknownFutureCommand",
]) {
  test(`queued ${method} cannot run under a replacement attachment`, async () => {
    const held = barrier();
    let deliveredWithReplacement = false;
    class QueuedBridge extends DetachmentBridge {
      override async request<T>(payload: Readonly<Record<string, unknown>>): Promise<T> {
        if (payload.type !== "debugger.command" || payload.method !== method)
          return await super.request<T>(payload);
        this.commands.push(payload);
        await held.hold();
        deliveredWithReplacement =
          this.attached.has(String(payload.tabId)) &&
          this.commands.filter((c) => c.type === "debugger.attach" && c.tabId === payload.tabId)
            .length > 1;
        return { result: {} } as T;
      }
    }
    const bridge = new QueuedBridge();
    const connection = new AttachedChromeCdpConnection(bridge, {
      browserName: "Chrome",
      browserVersion: "151.0.0.0",
    });
    let pending: Promise<unknown> | null = null;
    try {
      const first = await connection.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: "7",
      });
      pending = connection
        .send(method, {}, { sessionId: first.sessionId })
        .catch((error: unknown) => error);
      await held.arrived;
      bridge.detach("7", "target_closed");
      await drainDetach(bridge);
      await expect(
        connection.send("Target.attachToTarget", { targetId: "7" }),
      ).rejects.toMatchObject({
        code: "resource_unavailable",
        retryable: false,
      });
      held.release();
      await pending;
      expect(deliveredWithReplacement).toBe(false);
      expect(bridge.commands.filter((c) => c.type === "debugger.attach")).toHaveLength(1);
    } finally {
      held.release();
      await pending;
      connection.close();
    }
  });
}

for (const code of ["debugger_unavailable", "driver_rejected"] as const) {
  test(`${code} before the detach poll is a typed read failure without input`, async () => {
    const { bridge, connection, driver } = await fixture();
    try {
      await driver.observe("7");
      bridge.beforeCommandReply = async (method) => {
        if (method === "Page.getFrameTree")
          throw new AttachedBrowserBridgeError(code, "synthetic debugger rejection", false);
      };
      await expect(driver.observe("7")).rejects.toMatchObject({
        code: "resource_unavailable",
        retryable: true,
      });
      expect(bridge.commands.some((c) => String(c.method).startsWith("Input."))).toBe(false);
      // A released attachment is read once more on a new one; a refused
      // command leaves the attachment as it was.
      expect(bridge.commands.filter((c) => c.type === "debugger.attach")).toHaveLength(
        code === "debugger_unavailable" ? 2 : 1,
      );
    } finally {
      connection.close();
    }
  });
}

test("an action whose attachment the extension released before any input runs on a new attachment", async () => {
  // Between the observation and the click, another extension's frame ended
  // the tab's debugging. The extension already dropped that attachment and
  // refuses the click's first read, before the detach reaches browserd.
  const { bridge, connection, driver } = await fixture();
  try {
    const observation = await driver.observe("7");
    let refused: unknown = null;
    bridge.beforeCommandReply = async (method) => {
      if (refused !== null) return;
      refused = method;
      throw new AttachedBrowserBridgeError(
        "debugger_unavailable",
        "The attachment this command was sent for has ended",
        false,
      );
    };
    const receipt = await controllerFor(driver, observation).run({
      protocolVersion: 1,
      actor: { kind: "agent", subjectId: "agent:test" },
      operationId: randomUUID(),
      browserSessionId: observation.browserSessionId,
      controllerGeneration: observation.target.controllerGeneration,
      targetId: "7",
      expectedTargetGeneration: observation.target.targetGeneration,
      expectedDocumentGeneration: observation.target.documentGeneration!,
      expectedFrameId: observation.frameId,
      action: { type: "pointer", action: "click", x: 10, y: 10 },
    });
    expect(String(refused).startsWith("Input.")).toBe(false);
    expect(receipt.error ?? null).toBeNull();
    expect(receipt.state).toBe("completed");
    expect(bridge.commands.filter((c) => c.type === "debugger.attach")).toHaveLength(2);
    expect(bridge.commands.some((c) => c.method === "Input.dispatchMouseEvent")).toBe(true);
  } finally {
    connection.close();
  }
});

test("input Chrome ends a fenced attachment under is outcome unknown, and the tab attaches again", async () => {
  const bridge = new FencedBridge();
  const { connection, driver } = await fixture(bridge);
  try {
    const observation = await driver.observe("7");
    let ended = false;
    bridge.beforeCommandReply = async (method) => {
      if (method !== "Input.dispatchMouseEvent" || ended) return;
      ended = true;
      // Another extension added a frame: Chrome ends the attachment while it
      // handles the input, and reports the detach before the reply.
      bridge.detach("7", "target_closed");
      await drainDetach(bridge);
      throw new AttachedBrowserBridgeError(
        "driver_rejected",
        "Detached while handling command.",
        false,
      );
    };
    await expect(
      driver.dispatch({
        protocolVersion: 1,
        actor: { kind: "agent", subjectId: "agent:test" },
        operationId: randomUUID(),
        browserSessionId: observation.browserSessionId,
        controllerGeneration: observation.target.controllerGeneration,
        targetId: "7",
        expectedTargetGeneration: observation.target.targetGeneration,
        expectedDocumentGeneration: observation.target.documentGeneration!,
        expectedFrameId: observation.frameId,
        observationMode: "none",
        action: { type: "pointer", action: "click", x: 10, y: 10 },
      }),
    ).rejects.toMatchObject({ code: "outcome_unknown" });
    await expect(driver.observe("7")).resolves.toMatchObject({ target: { id: "7" } });
    expect(bridge.commands.filter((c) => c.type === "debugger.attach").length).toBeGreaterThan(1);
    const inputs = bridge.commands.filter((c) => c.method === "Input.dispatchMouseEvent");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.attachment).toBe(1);
    expect(bridge.commands.at(-1)!.attachment).toBe(2);
  } finally {
    connection.close();
  }
});

test("a late command for an ended attachment is refused and leaves its replacement working", async () => {
  const held = barrier();
  const method = "Runtime.callFunctionOn";
  let ranUnderReplacement = false;
  let heldOnce = false;
  class QueuedFencedBridge extends FencedBridge {
    override async request<T>(payload: Readonly<Record<string, unknown>>): Promise<T> {
      if (payload.type === "debugger.command" && payload.method === method && !heldOnce) {
        heldOnce = true;
        await held.hold();
        try {
          return await super.request<T>(payload);
        } finally {
          ranUnderReplacement = this.attachments.get(String(payload.tabId)) === payload.attachment;
        }
      }
      return await super.request<T>(payload);
    }
  }
  const bridge = new QueuedFencedBridge();
  const connection = new AttachedChromeCdpConnection(bridge, {
    browserName: "Chrome",
    browserVersion: "151.0.0.0",
  });
  let pending: Promise<unknown> | null = null;
  try {
    const first = await connection.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: "7",
    });
    pending = connection
      .send(method, {}, { sessionId: first.sessionId })
      .catch((error: unknown) => error);
    await held.arrived;
    bridge.detach("7", "target_closed");
    await drainDetach(bridge);
    const second = await connection.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: "7",
    });
    held.release();
    await expect(pending).resolves.toMatchObject({ code: "resource_unavailable" });
    expect(ranUnderReplacement).toBe(false);
    await expect(
      connection.send("Page.getFrameTree", {}, { sessionId: second.sessionId }),
    ).resolves.toHaveProperty("frameTree");
  } finally {
    held.release();
    await pending;
    connection.close();
  }
});

test("a detach reported after its replacement attached leaves the replacement working", async () => {
  const bridge = new FencedBridge();
  const connection = new AttachedChromeCdpConnection(bridge, {
    browserName: "Chrome",
    browserVersion: "151.0.0.0",
  });
  const detached: unknown[] = [];
  connection.on("Target.detachedFromTarget", (event) => detached.push(event.params));
  try {
    await connection.send("Target.attachToTarget", { targetId: "7" });
    const ended = bridge.detachSilently("7");
    const second = await connection.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: "7",
    });
    expect(bridge.attachments.get("7")).not.toBe(ended);
    bridge.event("7", "OpenGeni.debuggerDetached", { reason: "target_closed", attachment: ended });
    await drainDetach(bridge);
    expect(detached).toEqual([]);
    await expect(
      connection.send("Page.getFrameTree", {}, { sessionId: second.sessionId }),
    ).resolves.toHaveProperty("frameTree");
  } finally {
    connection.close();
  }
});

test("a method the extension refuses before sending leaves the tab attachable after a detach", async () => {
  // Extensions before Inspector.enable was allowed refuse it outright; the
  // driver sends it on every attach to notice a crashed tab.
  const { bridge, connection, driver } = await fixture();
  bridge.beforeCommandReply = async (method) => {
    if (method === "Inspector.enable")
      throw new AttachedBrowserBridgeError(
        "invalid_request",
        "debugger method is outside the browser driver surface",
        false,
      );
  };
  try {
    await driver.observe("7");
    expect(bridge.commands.some((c) => c.method === "Inspector.enable")).toBe(true);
    // Let the refusal of the enable, sent without waiting, come back first.
    await Bun.sleep(20);
    bridge.detach("7", "target_closed");
    await drainDetach(bridge);
    await expect(driver.observe("7")).resolves.toMatchObject({ target: { id: "7" } });
    expect(bridge.commands.filter((c) => c.type === "debugger.attach")).toHaveLength(2);
    // The same on the connection itself, waiting for the refusal.
    const { sessionId } = await connection.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: "8",
    });
    await expect(connection.send("Inspector.enable", {}, { sessionId })).rejects.toMatchObject({
      code: -32_601,
    });
    bridge.detach("8", "target_closed");
    await drainDetach(bridge);
    await expect(
      connection.send("Target.attachToTarget", { targetId: "8" }),
    ).resolves.toHaveProperty("sessionId");
  } finally {
    connection.close();
  }
});

/** A fenced bridge whose Chrome refuses commands for a tab it no longer
 * debugs with its own wording, as chrome.debugger does before the extension
 * has seen the detach. */
class NotAttachedBridge extends FencedBridge {
  override async request<T>(payload: Readonly<Record<string, unknown>>): Promise<T> {
    const tabId = String(payload.tabId);
    if (payload.type === "debugger.command" && !this.attached.has(tabId)) {
      this.commands.push(payload);
      throw new AttachedBrowserBridgeError(
        "driver_rejected",
        `Debugger is not attached to the tab with id: ${tabId}.`,
        false,
      );
    }
    return await super.request<T>(payload);
  }
}

// A 1x1 PNG.
const PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function controllerFor(
  driver: AgentBrowserDriver,
  observation: { browserSessionId: string; target: { controllerGeneration: string } },
) {
  return new BrowserInteractionController({
    browserSessionId: observation.browserSessionId,
    controllerGeneration: observation.target.controllerGeneration,
    driver,
  });
}

test("a read Chrome refuses because its attachment ended reads again on a new attachment", async () => {
  // Chrome ended the tab's attachment (another extension added a frame), and
  // the detach is reported only after the next command was refused.
  const bridge = new NotAttachedBridge();
  const { connection, driver } = await fixture(bridge);
  try {
    const first = await driver.observe("7");
    const ended = bridge.detachSilently("7");
    setTimeout(() => {
      bridge.event("7", "OpenGeni.debuggerDetached", {
        reason: "target_closed",
        attachment: ended,
      });
    }, 20);
    const state = await driver.targetState("7");
    // The same document on the new attachment keeps its authority.
    expect(state.targetGeneration).toBe(first.target.targetGeneration);
    const after = await driver.observe("7");
    expect(after.target.targetGeneration).toBe(state.targetGeneration);
    expect(bridge.commands.filter((c) => c.type === "debugger.attach")).toHaveLength(2);
    expect(
      bridge.commands.some((c) => typeof c.method === "string" && c.method.startsWith("Input.")),
    ).toBe(false);
  } finally {
    connection.close();
  }
});

test("a refused read whose detach is never reported still attaches again", async () => {
  const bridge = new NotAttachedBridge();
  const { connection, driver } = await fixture(bridge);
  try {
    const first = await driver.observe("7");
    bridge.detachSilently("7");
    const after = await driver.observe("7");
    expect(after.target.targetGeneration).toBe(first.target.targetGeneration);
    expect(bridge.commands.filter((c) => c.type === "debugger.attach")).toHaveLength(2);
  } finally {
    connection.close();
  }
});

test("a screenshot whose tab debugging ends mid-capture is taken on a new attachment", async () => {
  class ScreenshotBridge extends FencedBridge {
    override async request<T>(payload: Readonly<Record<string, unknown>>): Promise<T> {
      if (payload.type === "debugger.command" && payload.method === "Page.captureScreenshot") {
        await super.request(payload);
        return { result: { data: PIXEL_PNG } } as T;
      }
      return await super.request<T>(payload);
    }
  }
  const bridge = new ScreenshotBridge();
  const { connection, driver } = await fixture(bridge);
  try {
    await driver.observe("7");
    let ended = false;
    bridge.beforeCommandReply = async (method) => {
      if (method !== "Page.captureScreenshot" || ended) return;
      ended = true;
      bridge.detach("7", "target_closed");
      await drainDetach(bridge);
      throw new AttachedBrowserBridgeError(
        "driver_rejected",
        "Detached while handling command.",
        false,
      );
    };
    const frame = await driver.captureScreenshot("7");
    expect(frame.width).toBe(1);
    expect(ended).toBe(true);
    expect(bridge.commands.filter((c) => c.type === "debugger.attach")).toHaveLength(2);
  } finally {
    connection.close();
  }
});

for (const ending of ["during", "before"] as const)
  test(`input whose tab debugging ends ${ending} a later command is unknown and shows the page on a new attachment`, async () => {
    // A click focuses a login field, a password manager adds its inline menu
    // frame, and Chrome ends the attachment before the click finishes.
    const bridge = new NotAttachedBridge();
    const { connection, driver } = await fixture(bridge);
    try {
      const observation = await driver.observe("7");
      let presses = 0;
      bridge.beforeCommandReply = async (method) => {
        if (method !== "Input.dispatchMouseEvent" || ++presses !== 1) return;
        if (ending === "during") {
          bridge.detach("7", "target_closed");
          await drainDetach(bridge);
          throw new AttachedBrowserBridgeError(
            "driver_rejected",
            "Detached while handling command.",
            false,
          );
        }
        // The first press went through; Chrome ends the attachment before
        // the next one and reports it only later.
        const ended = bridge.detachSilently("7");
        setTimeout(() => {
          bridge.event("7", "OpenGeni.debuggerDetached", {
            reason: "target_closed",
            attachment: ended,
          });
        }, 20);
      };
      const receipt = await controllerFor(driver, observation).run({
        protocolVersion: 1,
        actor: { kind: "agent", subjectId: "agent:test" },
        operationId: randomUUID(),
        browserSessionId: observation.browserSessionId,
        controllerGeneration: observation.target.controllerGeneration,
        targetId: "7",
        expectedTargetGeneration: observation.target.targetGeneration,
        expectedDocumentGeneration: observation.target.documentGeneration!,
        expectedFrameId: observation.frameId,
        action: { type: "pointer", action: "click", x: 10, y: 10 },
      });
      expect(receipt.state).toBe("outcome_unknown");
      expect(receipt.error).toMatchObject({
        code: "outcome_unknown",
        message:
          "The tab disconnected while browser input was being sent. Check the current tabs before continuing; do not repeat the action automatically.",
      });
      // The page as the click left it, read on the new attachment; the
      // click did not change the document.
      expect(receipt.observation?.target.id).toBe("7");
      expect(receipt.observation?.target.targetGeneration).toBe(
        observation.target.targetGeneration,
      );
      expect(bridge.commands.filter((c) => c.type === "debugger.attach")).toHaveLength(2);
      // Nothing was sent again.
      expect(bridge.commands.filter((c) => c.method === "Input.dispatchMouseEvent").length).toBe(
        ending === "during" ? 1 : 2,
      );
    } finally {
      connection.close();
    }
  });

for (const holds of [true, false])
  test(`a fill whose tab debugging ends under it is ${holds ? "completed when the field holds the value" : "unknown when the field does not hold the value"} on the new attachment`, async () => {
    // Focusing a card field opens a password manager's autofill frame, and
    // Chrome ends the attachment while the fill's text is being inserted.
    class FieldBridge extends NotAttachedBridge {
      fieldValue = "";
      override async request<T>(payload: Readonly<Record<string, unknown>>): Promise<T> {
        if (payload.type === "debugger.command" && this.attached.has(String(payload.tabId))) {
          const params = (payload.params ?? {}) as Record<string, unknown>;
          if (payload.method === "DOM.resolveNode" && params.backendNodeId === 42) {
            this.commands.push(payload);
            return { result: { object: { objectId: "field-42" } } } as T;
          }
          if (
            payload.method === "Runtime.callFunctionOn" &&
            params.objectId === "field-42" &&
            String(params.functionDeclaration).includes("groups digits as they are typed")
          ) {
            this.commands.push(payload);
            const expected = String((params.arguments as Array<{ value: unknown }>)[0]?.value);
            // The page's formatting script groups the digits.
            const value = this.fieldValue.replace(/\s/g, "") === expected;
            return { result: { result: { value } } } as T;
          }
        }
        return await super.request<T>(payload);
      }
    }
    const bridge = new FieldBridge();
    const { connection, driver } = await fixture(bridge);
    const internals = driver as unknown as Record<string, unknown>;
    internals.resolveActionLocator = async () => ({ backendDOMNodeId: 42 });
    internals.fillNativeDateTimeInput = async () => false;
    internals.fillSlider = async () => false;
    internals.assertFillableTarget = async () => undefined;
    internals.focusNode = async () => undefined;
    internals.selectAllAndDelete = async () => undefined;
    try {
      const observation = await driver.observe("7");
      bridge.beforeCommandReply = async (method) => {
        if (method !== "Input.insertText") return;
        bridge.fieldValue = holds ? "4242 4242 4242 4242" : "4242";
        bridge.detach("7", "target_closed");
        await drainDetach(bridge);
        throw new AttachedBrowserBridgeError(
          "driver_rejected",
          "Detached while handling command.",
          false,
        );
      };
      const receipt = await controllerFor(driver, observation).run({
        protocolVersion: 1,
        actor: { kind: "agent", subjectId: "agent:test" },
        operationId: randomUUID(),
        browserSessionId: observation.browserSessionId,
        controllerGeneration: observation.target.controllerGeneration,
        targetId: "7",
        expectedTargetGeneration: observation.target.targetGeneration,
        expectedDocumentGeneration: observation.target.documentGeneration!,
        expectedFrameId: observation.frameId,
        action: {
          type: "fill",
          locator: { kind: "css", selector: "#card" },
          value: "4242424242424242",
        },
      });
      expect(bridge.commands.filter((c) => c.type === "debugger.attach")).toHaveLength(2);
      // The text went out once and was never sent again.
      expect(bridge.commands.filter((c) => c.method === "Input.insertText")).toHaveLength(1);
      if (holds) {
        expect(receipt.state).toBe("completed");
        expect(receipt.observation?.target.id).toBe("7");
      } else {
        expect(receipt.state).toBe("outcome_unknown");
        expect(receipt.error?.message).toContain("The tab disconnected while browser input");
      }
    } finally {
      connection.close();
    }
  });

/** A click on element 42 at (10, 10) whose hit-target guard is `guard`. */
function clickableElement(
  driver: AgentBrowserDriver,
  guard: { verdicts: Array<null>; before?: () => Promise<void> },
) {
  const internals = driver as unknown as Record<string, unknown>;
  internals.resolveActionLocator = async () => ({ backendDOMNodeId: 42 });
  internals.chooseDropdownOption = async () => false;
  internals.callOnNode = async () => false;
  internals.actionPoint = async (state: unknown) => {
    await guard.before?.();
    // A read of the page before any input, as a real click makes.
    await (internals.sendTarget as (s: unknown, m: string) => Promise<unknown>).call(
      driver,
      state,
      "Page.getLayoutMetrics",
    );
    return { x: 10, y: 10 };
  };
  internals.clickInput = async () => ({ x: 10, y: 10 });
  internals.hiddenWithoutFocusEmulation = async () => false;
  internals.installHitTargetGuard = async () => ({
    objectId: "guard",
    reported: true,
    verdicts: guard.verdicts,
    stopReports: () => undefined,
  });
  internals.settleHitTargetGuard = async () => null;
}

function mouseEvents(bridge: DetachmentBridge, type: string) {
  return bridge.commands.filter(
    (c) =>
      c.method === "Input.dispatchMouseEvent" &&
      (c.params as Record<string, unknown>).type === type,
  );
}

function keyDowns(bridge: DetachmentBridge) {
  return bridge.commands.filter(
    (c) =>
      c.method === "Input.dispatchKeyEvent" &&
      (c.params as Record<string, unknown>).type === "keyDown",
  );
}

for (const reached of [true, false])
  test(`a click whose press ends the tab's debugging ${reached ? "is finished on the new attachment and the batch goes on" : "stays unknown when the press is not known to have reached the element"}`, async () => {
    // The click focuses a login field, a password manager adds its inline
    // menu frame, and Chrome ends the attachment under the press: the page
    // got the press but never the release.
    const bridge = new NotAttachedBridge();
    const { connection, driver } = await fixture(bridge);
    const guard = { verdicts: [] as Array<null> };
    clickableElement(driver, guard);
    try {
      const observation = await driver.observe("7");
      bridge.beforeCommandReply = async (method) => {
        if (
          method !== "Input.dispatchMouseEvent" ||
          mouseEvents(bridge, "mousePressed").length !== 1
        )
          return;
        if (mouseEvents(bridge, "mouseReleased").length > 0) return;
        // The guard's report that the press reached the element.
        if (reached) guard.verdicts.push(null);
        bridge.detach("7", "target_closed");
        await drainDetach(bridge);
        throw new AttachedBrowserBridgeError(
          "driver_rejected",
          "Detached while handling command.",
          false,
        );
      };
      const receipt = await controllerFor(driver, observation).run({
        protocolVersion: 1,
        actor: { kind: "agent", subjectId: "agent:test" },
        operationId: randomUUID(),
        browserSessionId: observation.browserSessionId,
        controllerGeneration: observation.target.controllerGeneration,
        targetId: "7",
        expectedTargetGeneration: observation.target.targetGeneration,
        expectedDocumentGeneration: observation.target.documentGeneration!,
        expectedFrameId: observation.frameId,
        action: {
          type: "batch",
          actions: [
            { type: "click", locator: { kind: "css", selector: "#email" } },
            { type: "press", key: "End" },
          ],
        },
      });
      // The press went out once and was never sent again.
      expect(mouseEvents(bridge, "mousePressed")).toHaveLength(1);
      if (reached) {
        expect(receipt.state).toBe("completed");
        expect(receipt.observation?.target.id).toBe("7");
        // The release went out on the new attachment, then the key.
        const released = mouseEvents(bridge, "mouseReleased");
        expect(released).toHaveLength(1);
        expect(released[0]!.attachment).not.toBe(
          mouseEvents(bridge, "mousePressed")[0]!.attachment,
        );
        expect(keyDowns(bridge)).toHaveLength(1);
      } else {
        expect(receipt.state).toBe("outcome_unknown");
        expect(receipt.error?.message).toContain("The tab disconnected while browser input");
        expect(mouseEvents(bridge, "mouseReleased")).toHaveLength(0);
        expect(keyDowns(bridge)).toHaveLength(0);
      }
    } finally {
      connection.close();
    }
  });

/** A bridge like the current extension's once Chrome ended a tab's
 * attachment: the extension has recorded the detach, and refuses every
 * later command for the tab before sending it. */
class DetachRecordedBridge extends FencedBridge {
  override async request<T>(payload: Readonly<Record<string, unknown>>): Promise<T> {
    const tabId = String(payload.tabId);
    if (payload.type === "debugger.command" && !this.attached.has(tabId)) {
      this.commands.push(payload);
      throw new AttachedBrowserBridgeError(
        "debugger_unavailable",
        "Opengeni is not attached to this tab",
        false,
      );
    }
    return await super.request<T>(payload);
  }
}

test("a click whose release the extension refuses after Chrome ended the attachment under its press is finished on the new attachment", async () => {
  // The press focuses a login field, and a password manager adds its menu
  // frame. The page reports that the press reached the element, Chrome ends
  // the attachment, and the extension records both before it refuses the
  // release. Neither has been polled yet when the refusal arrives.
  const bridge = new DetachRecordedBridge();
  const { connection, driver } = await fixture(bridge);
  const guard = { verdicts: [] as Array<null> };
  clickableElement(driver, guard);
  const internals = driver as unknown as Record<string, unknown>;
  // The guard's report reaches it as an event of the press's session.
  internals.installHitTargetGuard = async (state: { sessionId: string }) => ({
    objectId: "guard",
    reported: true,
    verdicts: guard.verdicts,
    stopReports: connection.on(
      "Runtime.bindingCalled",
      () => guard.verdicts.push(null),
      state.sessionId,
    ),
  });
  try {
    const observation = await driver.observe("7");
    bridge.beforeCommandReply = async (method) => {
      if (
        method !== "Input.dispatchMouseEvent" ||
        mouseEvents(bridge, "mousePressed").length !== 1 ||
        mouseEvents(bridge, "mouseReleased").length > 0
      )
        return;
      bridge.event("7", "Runtime.bindingCalled", { name: "verdict", payload: "{}" });
      bridge.detach("7", "target_closed");
    };
    const receipt = await controllerFor(driver, observation).run({
      protocolVersion: 1,
      actor: { kind: "agent", subjectId: "agent:test" },
      operationId: randomUUID(),
      browserSessionId: observation.browserSessionId,
      controllerGeneration: observation.target.controllerGeneration,
      targetId: "7",
      expectedTargetGeneration: observation.target.targetGeneration,
      expectedDocumentGeneration: observation.target.documentGeneration!,
      expectedFrameId: observation.frameId,
      action: {
        type: "batch",
        actions: [
          { type: "click", locator: { kind: "css", selector: "#email" } },
          { type: "press", key: "End" },
        ],
      },
    });
    expect(receipt.error ?? null).toBeNull();
    expect(receipt.state).toBe("completed");
    // The press went out once; the refused release went out again on the new
    // attachment, then the key.
    expect(mouseEvents(bridge, "mousePressed")).toHaveLength(1);
    const released = mouseEvents(bridge, "mouseReleased");
    expect(released).toHaveLength(2);
    expect(released[1]!.attachment).not.toBe(mouseEvents(bridge, "mousePressed")[0]!.attachment);
    expect(keyDowns(bridge)).toHaveLength(1);
  } finally {
    connection.close();
  }
});

test("an observation whose tab's debugging ends between its reads reads again on a new attachment", async () => {
  // Chrome ends the attachment while the page's protected fields are read,
  // and its detach is applied before the read's last check.
  const bridge = new FencedBridge();
  const { connection, driver } = await fixture(bridge);
  const held = barrier();
  try {
    const first = await driver.observe("7");
    let heldSnapshot = false;
    bridge.beforeCommandReply = async (method) => {
      if (method !== "DOMSnapshot.captureSnapshot" || heldSnapshot) return;
      heldSnapshot = true;
      await held.hold();
    };
    const observing = driver.observe("7");
    await held.arrived;
    bridge.detach("7", "target_closed");
    await drainDetach(bridge);
    held.release();
    const after = await observing;
    expect(bridge.commands.filter((c) => c.type === "debugger.attach")).toHaveLength(2);
    expect(after.target.targetGeneration).toBe(first.target.targetGeneration);
    expect(after.target.documentGeneration).toBe(first.target.documentGeneration);
  } finally {
    held.release();
    connection.close();
  }
});

test("a background tab whose first capture answers slowly still draws and takes the click", async () => {
  // The agent's tab opened in the background and has never been shown. On a
  // loaded machine Chrome answers the capture that has it draw only after
  // more than one capture's usual time.
  const bridge = new DetachmentBridge();
  bridge.beforeCommandReply = async (method) => {
    if (method === "Page.captureScreenshot") await Bun.sleep(2_500);
  };
  const neverShown = bridge.request.bind(bridge);
  bridge.request = async <T>(payload: Readonly<Record<string, unknown>>): Promise<T> => {
    const expression = String((payload.params as Record<string, unknown>)?.expression ?? "");
    if (payload.method === "Page.createIsolatedWorld") {
      bridge.commands.push(payload);
      return { result: { executionContextId: 1 } } as T;
    }
    if (payload.method === "Runtime.evaluate" && expression.includes("visibility-state")) {
      bridge.commands.push(payload);
      return { result: { result: { value: false } } } as T;
    }
    return await neverShown<T>(payload);
  };
  const { connection, driver } = await fixture(bridge);
  try {
    const observation = await driver.observe("7");
    const receipt = await controllerFor(driver, observation).run({
      protocolVersion: 1,
      actor: { kind: "agent", subjectId: "agent:test" },
      operationId: randomUUID(),
      browserSessionId: observation.browserSessionId,
      controllerGeneration: observation.target.controllerGeneration,
      targetId: "7",
      expectedTargetGeneration: observation.target.targetGeneration,
      expectedDocumentGeneration: observation.target.documentGeneration!,
      expectedFrameId: observation.frameId,
      observationMode: "none",
      action: { type: "pointer", action: "click", x: 10, y: 10 },
    });
    expect(receipt.error ?? null).toBeNull();
    expect(receipt.state).toBe("completed");
    // One capture, answered late, was enough.
    expect(bridge.commands.filter((c) => c.method === "Page.captureScreenshot")).toHaveLength(1);
    expect(mouseEvents(bridge, "mousePressed")).toHaveLength(1);
  } finally {
    connection.close();
  }
}, 15_000);

test("a batch whose tab's debugging ends before its next action sent input goes on from that action on a new attachment", async () => {
  const bridge = new NotAttachedBridge();
  const { connection, driver } = await fixture(bridge);
  const guard = {
    verdicts: [] as Array<null>,
    // Chrome ends the attachment after the key, before the click sends
    // anything.
    before: async () => {
      if (bridge.commands.some((c) => c.type === "debugger.attach" && c !== firstAttach)) return;
      bridge.detach("7", "target_closed");
      await drainDetach(bridge);
    },
  };
  let firstAttach: Readonly<Record<string, unknown>> | undefined;
  clickableElement(driver, guard);
  try {
    const observation = await driver.observe("7");
    firstAttach = bridge.commands.find((c) => c.type === "debugger.attach");
    bridge.beforeCommandReply = async (method) => {
      if (method === "Input.dispatchMouseEvent" && mouseEvents(bridge, "mousePressed").length === 1)
        guard.verdicts.push(null);
    };
    const receipt = await controllerFor(driver, observation).run({
      protocolVersion: 1,
      actor: { kind: "agent", subjectId: "agent:test" },
      operationId: randomUUID(),
      browserSessionId: observation.browserSessionId,
      controllerGeneration: observation.target.controllerGeneration,
      targetId: "7",
      expectedTargetGeneration: observation.target.targetGeneration,
      expectedDocumentGeneration: observation.target.documentGeneration!,
      expectedFrameId: observation.frameId,
      action: {
        type: "batch",
        actions: [
          { type: "press", key: "A" },
          { type: "click", locator: { kind: "css", selector: "#email" } },
        ],
      },
    });
    expect(receipt.state).toBe("completed");
    expect(bridge.commands.filter((c) => c.type === "debugger.attach")).toHaveLength(2);
    // The key that ran is not sent again; the click runs once.
    expect(keyDowns(bridge)).toHaveLength(1);
    expect(mouseEvents(bridge, "mousePressed")).toHaveLength(1);
    expect(mouseEvents(bridge, "mouseReleased")).toHaveLength(1);
  } finally {
    connection.close();
  }
});

test("actions that all ran before the tab's debugging ended are completed, and the page is read on a new attachment", async () => {
  const bridge = new NotAttachedBridge();
  const { connection, driver } = await fixture(bridge);
  try {
    const observation = await driver.observe("7");
    let keys = 0;
    bridge.beforeCommandReply = async (method) => {
      if (method !== "Input.dispatchKeyEvent" || ++keys !== 2) return;
      // The key's release went through; Chrome ends the attachment before
      // the page is read and reports it only later.
      const ended = bridge.detachSilently("7");
      setTimeout(() => {
        bridge.event("7", "OpenGeni.debuggerDetached", {
          reason: "target_closed",
          attachment: ended,
        });
      }, 20);
    };
    const receipt = await controllerFor(driver, observation).run({
      protocolVersion: 1,
      actor: { kind: "agent", subjectId: "agent:test" },
      operationId: randomUUID(),
      browserSessionId: observation.browserSessionId,
      controllerGeneration: observation.target.controllerGeneration,
      targetId: "7",
      expectedTargetGeneration: observation.target.targetGeneration,
      expectedDocumentGeneration: observation.target.documentGeneration!,
      expectedFrameId: observation.frameId,
      action: { type: "press", key: "A" },
    });
    expect(receipt.state).toBe("completed");
    expect(receipt.observation?.target.id).toBe("7");
    expect(bridge.commands.filter((c) => c.type === "debugger.attach")).toHaveLength(2);
    expect(keyDowns(bridge)).toHaveLength(1);
  } finally {
    connection.close();
  }
});

test("commands Chrome refuses while the tab holds another extension's frame fail plainly, without leaving the tab uncertain", async () => {
  // Chrome can keep a tab attached while another extension's page is a frame
  // of it, and then refuses every command without running it. The first
  // refusal may only mean Chrome is ending the attachment, so the read tries
  // a new one; refused there too, it fails plainly.
  const bridge = new FencedBridge();
  const { connection, driver } = await fixture(bridge);
  try {
    const observation = await driver.observe("7");
    let refusal: AttachedBrowserBridgeError | null = new AttachedBrowserBridgeError(
      "driver_rejected",
      "Cannot access a chrome-extension:// URL of different extension",
      false,
      { extensionCode: "driver_failed" },
    );
    bridge.beforeCommandReply = async () => {
      if (refusal) throw refusal;
    };
    const message =
      "Another browser extension has added its own frame to this page (password managers do this for their inline menu), and Chrome does not let the Opengeni Browser extension control a tab while it has one. Update the Opengeni Browser extension, turn off that extension's inline menu for this site, or use a managed browser";
    await expect(driver.observe("7")).rejects.toMatchObject({
      code: "resource_unavailable",
      retryable: false,
      message,
    });
    expect(bridge.commands.filter((c) => c.type === "debugger.attach")).toHaveLength(2);
    const receipt = await controllerFor(driver, observation).run({
      protocolVersion: 1,
      actor: { kind: "agent", subjectId: "agent:test" },
      operationId: randomUUID(),
      browserSessionId: observation.browserSessionId,
      controllerGeneration: observation.target.controllerGeneration,
      targetId: "7",
      expectedTargetGeneration: observation.target.targetGeneration,
      expectedDocumentGeneration: observation.target.documentGeneration!,
      expectedFrameId: observation.frameId,
      action: { type: "pointer", action: "click", x: 10, y: 10 },
    });
    expect(receipt.state).toBe("failed");
    expect(receipt.error).toMatchObject({ code: "resource_unavailable", message });
    // The extension's own explanation, when it could not remove the frame.
    refusal = new AttachedBrowserBridgeError(
      "driver_rejected",
      "Bitwarden keeps adding its own frame to this page",
      false,
      { extensionCode: "tab_unavailable" },
    );
    await expect(driver.targetState("7")).rejects.toMatchObject({
      code: "resource_unavailable",
      retryable: false,
      message: "Bitwarden keeps adding its own frame to this page",
    });
    // Once the frame is gone the tab works again: nothing was left uncertain.
    refusal = null;
    await expect(driver.observe("7")).resolves.toMatchObject({ target: { id: "7" } });
    // The observe and its read on a new attachment, then one attach for each
    // later call, since each was refused while its attachment started.
    expect(bridge.commands.filter((c) => c.type === "debugger.attach")).toHaveLength(5);
  } finally {
    connection.close();
  }
});

test("Chrome's frame refusal for an attachment it is ending reads again on a new attachment", async () => {
  // An extension that does not remove other extensions' frames relays
  // Chrome's refusal, which Chrome also gives for a tab it no longer debugs
  // just before the extension reports the detach.
  class EndingFrameRefusalBridge extends FencedBridge {
    override async request<T>(payload: Readonly<Record<string, unknown>>): Promise<T> {
      const tabId = String(payload.tabId);
      if (payload.type === "debugger.command" && !this.attached.has(tabId)) {
        this.commands.push(payload);
        throw new AttachedBrowserBridgeError(
          "driver_rejected",
          "Cannot access a chrome-extension:// URL of different extension",
          false,
          { extensionCode: "driver_failed" },
        );
      }
      return await super.request<T>(payload);
    }
  }
  const bridge = new EndingFrameRefusalBridge();
  const { connection, driver } = await fixture(bridge);
  try {
    const first = await driver.observe("7");
    const ended = bridge.detachSilently("7");
    setTimeout(() => {
      bridge.event("7", "OpenGeni.debuggerDetached", {
        reason: "target_closed",
        attachment: ended,
      });
    }, 20);
    const after = await driver.observe("7");
    expect(after.target.targetGeneration).toBe(first.target.targetGeneration);
    expect(bridge.commands.filter((c) => c.type === "debugger.attach")).toHaveLength(2);
    // An action refused the same way before anything was sent runs on a new
    // attachment, like a read.
    const endedAgain = bridge.detachSilently("7");
    setTimeout(() => {
      bridge.event("7", "OpenGeni.debuggerDetached", {
        reason: "target_closed",
        attachment: endedAgain,
      });
    }, 20);
    const receipt = await controllerFor(driver, after).run({
      protocolVersion: 1,
      actor: { kind: "agent", subjectId: "agent:test" },
      operationId: randomUUID(),
      browserSessionId: after.browserSessionId,
      controllerGeneration: after.target.controllerGeneration,
      targetId: "7",
      expectedTargetGeneration: after.target.targetGeneration,
      expectedDocumentGeneration: after.target.documentGeneration!,
      expectedFrameId: after.frameId,
      action: { type: "pointer", action: "click", x: 10, y: 10 },
    });
    expect(receipt.state).toBe("completed");
    expect(bridge.commands.some((c) => c.method === "Input.dispatchMouseEvent")).toBe(true);
    await expect(driver.observe("7")).resolves.toMatchObject({ target: { id: "7" } });
    expect(bridge.commands.filter((c) => c.type === "debugger.attach")).toHaveLength(3);
  } finally {
    connection.close();
  }
});

for (const after of ["a lost and refused reattach", "an unresponsive tab"] as const)
  test(`a permission setting followed by ${after} is an unknown outcome, not a failure`, async () => {
    // The browser really did set the permission before the failure, so the
    // action may have taken effect.
    class RefusingBridge extends DetachmentBridge {
      refuse = false;
      override async request<T>(payload: Readonly<Record<string, unknown>>): Promise<T> {
        if (payload.type === "debugger.attach" && this.refuse) {
          this.commands.push(payload);
          throw new AttachedBrowserBridgeError(
            "driver_rejected",
            "Another debugger is already attached to the tab with id: 7.",
            false,
          );
        }
        return await super.request<T>(payload);
      }
    }
    const bridge = new RefusingBridge();
    const connection = new AttachedChromeCdpConnection(bridge, {
      browserName: "Chrome",
      browserVersion: "151.0.0.0",
    });
    let permissionSet = false;
    let timedOut = false;
    const wrapped: BrowserCdpConnection = {
      on: connection.on.bind(connection),
      waitForEvent: connection.waitForEvent.bind(connection),
      close: connection.close.bind(connection),
      async send<T>(
        method: string,
        params: Readonly<Record<string, unknown>> = {},
        options: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal } = {},
      ) {
        if (after === "an unresponsive tab" && permissionSet && options.sessionId) {
          timedOut = true;
          throw new CdpCommandTimeoutError(method, options.sessionId);
        }
        if (method !== "Browser.setPermission")
          return await connection.send<T>(method, params, options);
        // The fixture bridge has no permission store: the browser answers an
        // accepted setting with an empty result.
        permissionSet = true;
        if (after === "a lost and refused reattach") {
          bridge.refuse = true;
          bridge.detach("7", "target_closed");
          await drainDetach(bridge);
        }
        return {} as T;
      },
    };
    const browserSessionId = randomUUID();
    const controllerGeneration = `fixture-${randomUUID()}`;
    const driver = new AgentBrowserDriver({
      browserSessionId,
      controllerGeneration,
      engine: "chrome",
      focusEmulation: false,
      runner: {
        async run<T>() {
          return { cdpUrl: "opengeni-attached://local" } as T;
        },
      },
      connect: async () => wrapped,
    });
    await driver.start();
    const controller = new BrowserInteractionController({
      browserSessionId,
      controllerGeneration,
      driver,
    });
    try {
      const observation = await controller.observe("7");
      const receipt = await controller.run({
        protocolVersion: 1,
        actor: { kind: "agent", subjectId: "agent:test" },
        operationId: randomUUID(),
        browserSessionId,
        controllerGeneration,
        targetId: "7",
        expectedTargetGeneration: observation.target.targetGeneration,
        expectedDocumentGeneration: observation.target.documentGeneration!,
        expectedFrameId: observation.frameId,
        action: { type: "permission", permission: "geolocation", setting: "granted" },
      });
      expect(permissionSet).toBe(true);
      expect(after === "a lost and refused reattach" ? bridge.refuse : timedOut).toBe(true);
      expect(receipt.state).toBe("outcome_unknown");
      expect(receipt.error?.code).toBe(
        after === "a lost and refused reattach" ? "outcome_unknown" : "tab_not_responding",
      );
      if (after === "a lost and refused reattach")
        expect(receipt.error?.message).toStartWith("The tab disconnected while browser input");
    } finally {
      await driver.close().catch(() => undefined);
      connection.close();
    }
  });

// How a permission setting ends, and what the action then reports: a definite
// refusal (the browser's, or one its connection reports before applying it,
// or a connection that could not be opened) is a failure; a setting that
// went out and got no answer may have applied.
for (const [ending, expected] of [
  ["the browser refuses it", { state: "failed", code: "invalid_action" }],
  ["its connection refuses it", { state: "failed", code: "permission_denied" }],
  ["no connection can be opened for it", { state: "failed", code: "unsupported" }],
  ["the browser does not answer it", { state: "outcome_unknown", code: "driver_failed" }],
] as const)
  test(`a permission setting that ends because ${ending} reports ${expected.state}`, async () => {
    const bridge = new DetachmentBridge();
    const connection = new AttachedChromeCdpConnection(bridge, {
      browserName: "Chrome",
      browserVersion: "151.0.0.0",
    });
    const wrapped: BrowserCdpConnection = {
      on: connection.on.bind(connection),
      waitForEvent: connection.waitForEvent.bind(connection),
      close: connection.close.bind(connection),
      async send<T>(
        method: string,
        params: Readonly<Record<string, unknown>> = {},
        options: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal } = {},
      ) {
        if (method !== "Browser.setPermission")
          return await connection.send<T>(method, params, options);
        if (ending === "the browser refuses it")
          throw new CdpProtocolError(method, -32_000, "Permission can't be granted.");
        if (ending === "its connection refuses it")
          throw new InteractionDefiniteDriverError("permission_denied", "refused before applying");
        throw new CdpCommandTimeoutError(method, options.sessionId);
      },
    };
    const browserSessionId = randomUUID();
    const controllerGeneration = `fixture-${randomUUID()}`;
    const driver = new AgentBrowserDriver({
      browserSessionId,
      controllerGeneration,
      engine: "chrome",
      focusEmulation: false,
      runner: {
        async run<T>() {
          return { cdpUrl: "opengeni-attached://local" } as T;
        },
      },
      connect: async () => wrapped,
    });
    await driver.start();
    if (ending === "no connection can be opened for it") {
      // The connection fails as the permission action asks for it, before
      // anything is sent.
      const internals = driver as unknown as {
        dispatchPermissionAction: (...args: unknown[]) => Promise<void>;
        ensureConnection: () => Promise<BrowserCdpConnection>;
      };
      const dispatch = internals.dispatchPermissionAction;
      internals.dispatchPermissionAction = async (...args) => {
        const ensure = internals.ensureConnection;
        internals.ensureConnection = async () => {
          internals.ensureConnection = ensure;
          throw new InteractionDefiniteDriverError("unsupported", "no browser connection");
        };
        return await dispatch.apply(driver, args);
      };
    }
    const controller = new BrowserInteractionController({
      browserSessionId,
      controllerGeneration,
      driver,
    });
    try {
      const observation = await controller.observe("7");
      const receipt = await controller.run({
        protocolVersion: 1,
        actor: { kind: "agent", subjectId: "agent:test" },
        operationId: randomUUID(),
        browserSessionId,
        controllerGeneration,
        targetId: "7",
        expectedTargetGeneration: observation.target.targetGeneration,
        expectedDocumentGeneration: observation.target.documentGeneration!,
        expectedFrameId: observation.frameId,
        action: { type: "permission", permission: "geolocation", setting: "granted" },
      });
      expect({ state: receipt.state, code: receipt.error?.code }).toEqual(expected);
      if (expected.state === "failed")
        expect(receipt.error?.message).not.toContain("do not replay");
    } finally {
      await driver.close().catch(() => undefined);
      connection.close();
    }
  });
