import { describe, expect, test } from "bun:test";
import { inChatCapabilitySetup } from "@opengeni/contracts/personal-integration-setup";
import { capabilitySetupReadiness } from "../src/capability-setup-readiness";
import {
  discoverablePlugins,
  discoverablePluginsFor,
  mcpConnectionEndpointKey,
  pluginCapabilityId,
  pluginCapabilityItems,
  pluginCapabilitySetup,
  pluginImportsPublicSkills,
  pluginMcpEndpointKeys,
} from "../src/integrations/marketplace-plugin-catalog";

const FIGMA = "plugin:marketplace/openai/figma";

describe("marketplace plugins in the integration catalogue", () => {
  test("each installable plugin is a catalogue entry named by its install key", () => {
    const items = pluginCapabilityItems(new Set());
    const figma = items.find((item) => item.id === FIGMA);
    expect(figma).toMatchObject({
      kind: "plugin",
      surfaceType: "plugin_package",
      authKind: "none",
      enabled: false,
      lifecycle: { readiness: "setup_required" },
      metadata: { pluginKey: "marketplace/openai/figma", provider: "openai" },
    });
    expect((figma!.metadata.skills as string[]).length).toBeGreaterThan(0);
    expect(figma!.description).toMatch(/Plugin with \d+ Skills? and 1 MCP server\.$/u);
    expect(new Set(items.map((item) => item.id)).size).toBe(items.length);
    // A plugin that would install nothing here is not offered.
    expect(items.some((item) => item.id === "plugin:marketplace/openai/teams")).toBe(false);
    expect(pluginCapabilityId({ provider: "anthropic", name: "sentry" })).toBe(
      "plugin:marketplace/anthropic/sentry",
    );
  });

  test("an installed plugin is ready; otherwise the person installs it from the card", () => {
    const offered = pluginCapabilityItems(new Set()).find((item) => item.id === FIGMA)!;
    const installed = pluginCapabilityItems(new Set(["marketplace/openai/figma"])).find(
      (item) => item.id === FIGMA,
    )!;
    expect(installed).toMatchObject({ enabled: true, lifecycle: { readiness: "ready" } });
    expect(pluginCapabilitySetup(offered)).toMatchObject({
      status: "authorization_required",
      action: "enable",
    });
    expect(pluginCapabilitySetup(installed)).toMatchObject({ status: "ready", action: null });

    const chat = { tools: [], firstPartyMcpTools: [], effectiveToolPolicy: null } as never;
    expect(capabilitySetupReadiness(FIGMA, offered, chat)).toBe("not_ready");
    expect(capabilitySetupReadiness(FIGMA, installed, chat)).toBe("ready");
  });

  test("a description ends with a full stop before what the plugin adds", () => {
    const gmail = pluginCapabilityItems(new Set()).find(
      (item) => item.id === "plugin:marketplace/openai/gmail",
    )!;
    expect(gmail.description).toBe("Read and manage Gmail. Plugin with 1 MCP server.");
    expect(pluginMcpEndpointKeys(gmail)).toEqual(["https://gmailmcp.googleapis.com/mcp/v1"]);
  });

  test("an uninstalled plugin names a connection to the same server for the person's own account", () => {
    const gmail = pluginCapabilityItems(new Set()).find(
      (item) => item.id === "plugin:marketplace/openai/gmail",
    )!;
    expect(pluginCapabilitySetup(gmail).detail).toBe(
      "Not installed. The person can review what the Gmail plugin adds and install it for the workspace from its card.",
    );
    expect(pluginCapabilitySetup(gmail, [{ capabilityId: "mcp:gmail", name: "Gmail" }])).toEqual({
      status: "authorization_required",
      action: "enable",
      detail:
        "Not installed. The person can review what the Gmail plugin adds and install it for the workspace from its card. For the person's own account, offer the Gmail connection (mcp:gmail) instead: call capability_authorization_request with its capabilityId. Installing the plugin is for everyone in the workspace.",
    });
    const installed = pluginCapabilityItems(new Set(["marketplace/openai/gmail"])).find(
      (item) => item.id === "plugin:marketplace/openai/gmail",
    )!;
    expect(
      pluginCapabilitySetup(installed, [{ capabilityId: "mcp:gmail", name: "Gmail" }]).detail,
    ).not.toContain("connection");
    expect(mcpConnectionEndpointKey("https://gmailmcp.googleapis.com/mcp/v1/")).toBe(
      "https://gmailmcp.googleapis.com/mcp/v1",
    );
  });

  test("installing from the chat needs the same permission as the Plugins page", () => {
    expect(
      inChatCapabilitySetup(
        { permissions: ["sessions:control", "capabilities:manage"], permissionMode: "explicit" },
        FIGMA,
        undefined,
      ),
    ).toEqual({ kind: "default" });
    expect(
      inChatCapabilitySetup(
        { permissions: ["sessions:control"], permissionMode: "explicit" },
        FIGMA,
        undefined,
      ),
    ).toEqual({ kind: "unavailable" });
  });

  describe("with public Skill sources turned off", () => {
    const off = { publicSkillSourcesEnabled: false };
    const GMAIL = "plugin:marketplace/openai/gmail";

    test("a plugin that imports Skills is not offered to agents unless already installed", () => {
      const offered = pluginCapabilityItems(new Set(), { publicSkillSources: false });
      expect(offered.some((item) => item.id === FIGMA)).toBe(false);
      // Only MCP servers: still installable.
      expect(offered.find((item) => item.id === GMAIL)).toMatchObject({ enabled: false });
      expect(offered.every((item) => (item.metadata.skills as string[]).length === 0)).toBe(true);
      // Already installed: its Skills are here, so it stays as installed.
      const installed = pluginCapabilityItems(new Set(["marketplace/openai/figma"]), {
        publicSkillSources: false,
      });
      expect(installed.find((item) => item.id === FIGMA)).toMatchObject({
        enabled: true,
        lifecycle: { readiness: "ready" },
      });
      // Switch on (the default): unchanged.
      expect(pluginCapabilityItems(new Set(), { publicSkillSources: true })).toEqual(
        pluginCapabilityItems(new Set()),
      );
    });

    test("discovery leaves out the same plugins, reading installs only when off", async () => {
      let reads = 0;
      const installedKeys = async () => {
        reads += 1;
        return new Set(["marketplace/openai/figma"]);
      };
      expect(await discoverablePluginsFor({ publicSkillSourcesEnabled: true }, installedKeys)).toBe(
        discoverablePlugins,
      );
      expect(reads).toBe(0);

      const shown = await discoverablePluginsFor(off, installedKeys);
      expect(reads).toBe(1);
      const ids = new Set(shown.map((item) => item.id));
      expect(ids.has("openai:figma")).toBe(true);
      expect(ids.has("anthropic:figma")).toBe(false);
      expect(ids.has("openai:gmail")).toBe(true);
      expect(
        shown.filter((item) => item.id !== "openai:figma").some(pluginImportsPublicSkills),
      ).toBe(false);
      expect(shown.length).toBe(
        discoverablePlugins.filter((item) => !pluginImportsPublicSkills(item)).length + 1,
      );
    });
  });
});
