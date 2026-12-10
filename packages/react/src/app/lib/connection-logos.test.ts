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
    endpointUrl: "https://app.opengeni.ai/v1/workspaces/ws-1/mcp",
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
    withImageProxy();
    const logos = connectionLogos(
      [
        item("lookalike", {
          source: "manual",
          providerDomain: "linear.app",
          connectionRef: { providerDomain: "linear.app" } as CapabilityCatalogItem["connectionRef"],
          endpointUrl: "https://mcp.lookalike.dev/mcp",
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
    // Its own row shows its own address's site icon: not Linear's logo through
    // the domain it names, nor an image its author typed in.
    expect(logos.forServer("lookalike")).toBe("https://lookalike.dev/favicon.ico");
    expect(logos.forServer("lookalike", "linear.app")).toBe("https://lookalike.dev/favicon.ico");
  });

  test("an uncurated registry row's upstream logo never speaks for a domain", () => {
    const community = item("aaa-community-linear", {
      providerDomain: "linear.app",
      metadata: { originalLogoUrl: "https://someone-else.example/linear.png" },
    });
    const official = item("linear", {
      providerDomain: "linear.app",
      logoAssetPath: "catalog-assets/linear.svg",
    });
    const logos = connectionLogos([community, official], asset);
    expect(logos.forDomain("linear.app")).toBe("/v1/catalog-assets/linear.svg");
    // A curated registry row's kept logo may.
    const curated = connectionLogos(
      [
        item("notion", {
          providerDomain: "notion.so",
          metadata: {
            originalLogoUrl: "https://notion.so/logo.png",
            curation: { curated: true },
          },
        }),
      ],
      asset,
    );
    expect(curated.forDomain("notion.so")).toBe("https://notion.so/logo.png");
  });

  test("a shared MCP gateway host never gets one vendor's site icon", () => {
    withImageProxy();
    const logos = connectionLogos(
      [
        item("notion-gw", {
          providerDomain: "notion.so",
          mcpUrl: "https://server.smithery.ai/notion/mcp",
        }),
      ],
      asset,
    );
    expect(logos.forDomain("server.smithery.ai")).toBeNull();
    expect(logos.forDomain("notion.so")).toBe("https://notion.so/favicon.ico");
  });

  test("a hand-added server on a gateway never borrows another row's logo or a site icon", () => {
    withImageProxy();
    const logos = connectionLogos(
      [
        item("my-gmail", { source: "manual", mcpUrl: "https://server.smithery.ai/@y/gmail/mcp" }),
        // An uncurated registry row on the same gateway, with a stored logo.
        item("notion-gw", {
          logoAssetPath: "catalog-assets/notion.png",
          mcpUrl: "https://server.smithery.ai/notion/mcp",
        }),
      ],
      asset,
    );
    expect(logos.forServer("my-gmail", "server.smithery.ai")).toBeNull();
    expect(logos.forServer("my-gmail")).toBeNull();
    expect(logos.forDomain("server.smithery.ai")).toBeNull();
    // The row's own logo still shows on its own entry.
    expect(logos.forServer("notion-gw")).toBe("/v1/catalog-assets/notion.png");
  });
});
