import { describe, expect, test } from "bun:test";
import {
  attachedTab,
  browserProduct,
  extensionArchitecture,
  extensionPlatform,
  isAllowedDebuggerMethod,
  parseExtensionCommand,
  parseExtensionReady,
  tabUnavailableReason,
} from "../src/protocol";

describe("attached browser extension protocol", () => {
  test("admits focus emulation and clearing a size, but no other Emulation method", () => {
    expect(isAllowedDebuggerMethod("Emulation.setFocusEmulationEnabled")).toBe(true);
    expect(isAllowedDebuggerMethod("Emulation.clearDeviceMetricsOverride")).toBe(true);
    expect(isAllowedDebuggerMethod("DOMSnapshot.captureSnapshot")).toBe(true);
    expect(isAllowedDebuggerMethod("DOMSnapshot.enable")).toBe(false);
    expect(isAllowedDebuggerMethod("Input.dispatchMouseEvent")).toBe(true);
    expect(isAllowedDebuggerMethod("Emulation.setDeviceMetricsOverride")).toBe(false);
    expect(isAllowedDebuggerMethod("Browser.close")).toBe(false);
    expect(isAllowedDebuggerMethod("Input")).toBe(false);
  });

  test("projects ordinary tabs and marks Chrome-owned pages unavailable", () => {
    expect(
      attachedTab({
        id: 7,
        windowId: 2,
        index: 1,
        title: "Opengeni",
        url: "https://opengeni.ai/",
        active: true,
        pinned: false,
        incognito: false,
        highlighted: true,
        selected: true,
        discarded: false,
        autoDiscardable: true,
        groupId: -1,
        frozen: false,
        lastAccessed: 0,
      }),
    ).toEqual(
      expect.objectContaining({
        id: "7",
        url: "https://opengeni.ai/",
        controllable: true,
        unavailableReason: null,
      }),
    );
    expect(tabUnavailableReason("chrome://settings/")).toContain("browser page");
    expect(tabUnavailableReason("https://chromewebstore.google.com/detail/x")).toContain(
      "Web Store",
    );
    expect(
      attachedTab({
        id: 8,
        windowId: 2,
        index: 2,
        title: "Loading",
        url: "",
        pendingUrl: "https://opengeni.ai/loading",
        active: false,
        pinned: false,
        incognito: false,
        highlighted: false,
        selected: false,
        discarded: false,
        autoDiscardable: true,
        groupId: -1,
        frozen: false,
        lastAccessed: 0,
      })?.url,
    ).toBe("https://opengeni.ai/loading");
  });

  test("normalizes supported host platforms without guessing unsupported ones", () => {
    expect(extensionPlatform({ os: "mac", arch: "arm", nacl_arch: "arm" })).toBe("macos");
    expect(extensionArchitecture({ os: "mac", arch: "arm64", nacl_arch: "arm" })).toBe("arm64");
    expect(extensionArchitecture({ os: "linux", arch: "x86-64", nacl_arch: "x86-64" })).toBe("x64");
    expect(() =>
      extensionArchitecture({ os: "linux", arch: "x86-32", nacl_arch: "x86-32" }),
    ).toThrow("Unsupported browser architecture");
  });

  test("reports the concrete Chrome product version", () => {
    expect(
      browserProduct(
        "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/151.0.8123.1 Safari/537.36",
      ),
    ).toEqual({ name: "Chrome", version: "151.0.8123.1" });
  });

  test("parses one exact generation-fenced debugger command", () => {
    expect(
      parseExtensionCommand({
        type: "command",
        protocolVersion: 1,
        requestId: "11111111-1111-4111-8111-111111111111",
        deviceId: "22222222-2222-4222-8222-222222222222",
        connectionGeneration: "generation-1",
        payload: {
          type: "debugger.command",
          tabId: "7",
          method: "Page.navigate",
          params: { url: "https://opengeni.ai/" },
        },
      }),
    ).toEqual(
      expect.objectContaining({
        payload: expect.objectContaining({
          type: "debugger.command",
          tabId: "7",
          method: "Page.navigate",
        }),
      }),
    );
    expect(() =>
      parseExtensionCommand({
        type: "command",
        protocolVersion: 1,
        requestId: "11111111-1111-4111-8111-111111111111",
        deviceId: "22222222-2222-4222-8222-222222222222",
        connectionGeneration: "generation-1",
        payload: { type: "debugger.poll", afterSequence: 0, limit: 1, surprise: true },
      }),
    ).toThrow("unknown fields");
  });

  test("parses a command fenced to one debugger attachment", () => {
    const envelope = (attachment: unknown) => ({
      type: "command",
      protocolVersion: 1,
      requestId: "11111111-1111-4111-8111-111111111111",
      deviceId: "22222222-2222-4222-8222-222222222222",
      connectionGeneration: "generation-1",
      payload: {
        type: "debugger.command",
        tabId: "7",
        attachment,
        method: "DOM.enable",
        params: {},
      },
    });
    expect(parseExtensionCommand(envelope(3)).payload).toEqual({
      type: "debugger.command",
      tabId: "7",
      attachment: 3,
      method: "DOM.enable",
      params: {},
    });
    for (const invalid of [0, -1, 1.5, "3"])
      expect(() => parseExtensionCommand(envelope(invalid))).toThrow();
  });

  test("parses a bounded download lookup", () => {
    const envelope = (payload: Record<string, unknown>) => ({
      type: "command",
      protocolVersion: 1,
      requestId: "11111111-1111-4111-8111-111111111111",
      deviceId: "22222222-2222-4222-8222-222222222222",
      connectionGeneration: "generation-1",
      payload,
    });
    expect(
      parseExtensionCommand(
        envelope({
          type: "downloads.find",
          url: "https://example.test/report",
          startedAfter: "2026-10-22T13:00:00.000Z",
        }),
      ).payload,
    ).toEqual({
      type: "downloads.find",
      url: "https://example.test/report",
      startedAfter: "2026-10-22T13:00:00.000Z",
    });
    expect(() =>
      parseExtensionCommand(
        envelope({ type: "downloads.find", url: "https://example.test/", startedAfter: "soon" }),
      ),
    ).toThrow();
    expect(() =>
      parseExtensionCommand(
        envelope({
          type: "downloads.find",
          url: "https://example.test/",
          startedAfter: "2026-10-22T13:00:00.000Z",
          query: "all",
        }),
      ),
    ).toThrow("unknown fields");
  });

  test("accepts readiness only for one exact profile fence", () => {
    expect(
      parseExtensionReady({
        type: "ready",
        protocolVersion: 1,
        deviceId: "22222222-2222-4222-8222-222222222222",
        connectionGeneration: "generation-1",
      }),
    ).toEqual({
      type: "ready",
      protocolVersion: 1,
      deviceId: "22222222-2222-4222-8222-222222222222",
      connectionGeneration: "generation-1",
    });
    expect(() =>
      parseExtensionReady({
        type: "ready",
        protocolVersion: 1,
        deviceId: "22222222-2222-4222-8222-222222222222",
        connectionGeneration: "generation-1",
        extra: true,
      }),
    ).toThrow("unknown fields");
  });
});
