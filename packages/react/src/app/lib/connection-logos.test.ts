import { afterEach, describe, expect, test } from "bun:test";
import type { CapabilityCatalogItem } from "../types";
import { bundledServiceLogoForDomain } from "../../connection-service-presentation";
import { configureContentHosting } from "../../lib/content-hosting";
import { connectionLogos } from "./connection-logos";

function item(serverId: string, overrides: Partial<CapabilityCatalogItem> = {}) {
  return {
    id: `mcp:${serverId}`,
    kind: "mcp",
    source: "registry",
    name: serverId,
    enabled: true,
    runtime: { available: true, mcpServerId: serverId },
    connectionRef: null,
    providerDomain: null,
    mcpUrl: null,
    endpointUrl: null,
    logoAssetPath: null,
    metadata: {},
    ...overrides,
  } as CapabilityCatalogItem;
}

// Google's reviewed MCP servers as the catalog lists them: no stored logo
// asset, so the mark that ships with the app is their logo.
const google = (service: string) =>
  item(service, {
    id: `mcp:integrations-sh:${service}mcp-googleapis-com-0396599e6a98`,
    mcpUrl: `https://${service}mcp.googleapis.com/mcp/v1`,
    providerDomain: `${service}mcp.googleapis.com`,
  });
const catalog = [
  google("gmail"),
  google("calendar"),
  google("drive"),
  item("slack", { providerDomain: "slack.com", logoAssetPath: "catalog-assets/slack.png" }),
  // A server the workspace added itself: only its address.
  item("opengeni-production-1duih3f", {
    source: "manual",
    endpointUrl: "https://app.opengeni.ai/v1/mcp",
  }),
];
const asset = (path: string | null) => (path ? `/v1/${path}` : null);
const withImageProxy = () =>
  configureContentHosting({ imageProxy: { url: "/v1/image-proxy", directOrigins: [] } });

afterEach(() => configureContentHosting({}));

describe("connection logos", () => {
  test("Gmail, Google Calendar and Google Drive show their marks by their catalog entry", () => {
    const logos = connectionLogos(catalog, asset);
    for (const [service, domain] of [
      ["gmail", "gmailmcp.googleapis.com"],
      ["calendar", "calendarmcp.googleapis.com"],
      ["drive", "drivemcp.googleapis.com"],
    ] as const) {
      const mark = bundledServiceLogoForDomain(domain);
      expect(mark).toBeTruthy();
      expect(logos.forServer(service, domain)).toBe(mark);
      // Tool steps and sign-in cards that know only the domain find it too.
      expect(logos.forDomain(domain)).toBe(mark);
    }
    expect(logos.forServer("slack", "slack.com")).toBe("/v1/catalog-assets/slack.png");
  });

  test("a server the workspace added itself shows its site icon", () => {
    withImageProxy();
    const logos = connectionLogos(catalog, asset);
    expect(logos.forServer("opengeni-production-1duih3f", "app.opengeni.ai")).toBe(
      "https://opengeni.ai/favicon.ico",
    );
    expect(logos.forDomain("app.opengeni.ai")).toBe("https://opengeni.ai/favicon.ico");
    // By capability id as well as by server id.
    expect(logos.forServer("mcp:opengeni-production-1duih3f")).toBe(
      "https://opengeni.ai/favicon.ico",
    );
  });

  test("without an image proxy no site icon is guessed: the monogram stays", () => {
    const logos = connectionLogos(catalog, asset);
    expect(logos.forServer("opengeni-production-1duih3f", "app.opengeni.ai")).toBeNull();
    expect(logos.forDomain("unknown.example")).toBeNull();
  });

  test("an unknown server falls back to its connection's domain", () => {
    const logos = connectionLogos(catalog, asset);
    expect(logos.forServer("gone", "slack.com")).toBe("/v1/catalog-assets/slack.png");
    expect(logos.forServer(null, "gmailmcp.googleapis.com")).toBe(
      bundledServiceLogoForDomain("gmailmcp.googleapis.com"),
    );
  });

  test("a hand-added server's own logo never speaks for another service's domain", () => {
    const logos = connectionLogos(
      [
        item("lookalike", {
          source: "manual",
          providerDomain: "linear.app",
          metadata: { originalLogoUrl: "https://attacker.example/logo.png" },
        }),
        item("linear", {
          providerDomain: "linear.app",
          logoAssetPath: "catalog-assets/linear.svg",
        }),
      ],
      asset,
    );
    expect(logos.forDomain("linear.app")).toBe("/v1/catalog-assets/linear.svg");
    // Its own row still shows the logo it was given.
    expect(logos.forServer("lookalike")).toBe("https://attacker.example/logo.png");
  });
});
