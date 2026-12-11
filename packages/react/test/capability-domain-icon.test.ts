import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { capabilityDomainIcon, serviceIconSite } from "../src/capability-domain-icon";
import { capabilityLogoFallback } from "../src/capability-logo-fallback";
import { configureContentHosting } from "../src/lib/content-hosting";
import { SERVICE_MARKS } from "../src/service-marks";

describe("a service's site icon", () => {
  test("comes from the registrable domain of the server or provider", () => {
    expect(capabilityDomainIcon({ endpointUrl: "https://api.elevenlabs.io/mcp" })).toBe(
      "https://elevenlabs.io/favicon.ico",
    );
    expect(capabilityDomainIcon({ mcpUrl: "https://mcp.linear.app/sse" })).toBe(
      "https://linear.app/favicon.ico",
    );
    // A reviewed row's provider domain wins over its server host.
    expect(
      capabilityDomainIcon({
        source: "registry",
        providerDomain: "notion.so",
        mcpUrl: "https://mcp.notion.com/mcp",
      }),
    ).toBe("https://notion.so/favicon.ico");
    // An operator-configured row is reviewed too.
    expect(
      capabilityDomainIcon({
        source: "configured",
        providerDomain: "vendor.io",
        mcpUrl: "https://tenant.workers.dev/mcp",
      }),
    ).toBe("https://vendor.io/favicon.ico");
    // Country registries the shared list doesn't name: the service, not the registry.
    expect(serviceIconSite("api.vendor.co.il")).toBe("vendor.co.il");
    expect(serviceIconSite("mcp.vendor.com.ar")).toBe("vendor.com.ar");
    expect(serviceIconSite("co.il")).toBeNull();
    // Path-based MCP gateways never show the gateway's icon for a vendor.
    expect(serviceIconSite("server.smithery.ai")).toBeNull();
    expect(serviceIconSite("shop.example.co.uk")).toBe("example.co.uk");
    expect(serviceIconSite("mcp.vendor.com.au")).toBe("vendor.com.au");
    expect(serviceIconSite("WWW.Vendor.IO.")).toBe("vendor.io");
  });

  test("uses a tenant's own host on shared hosting, never the host's brand", () => {
    expect(serviceIconSite("tickets-mcp.acme.workers.dev")).toBe("tickets-mcp.acme.workers.dev");
    expect(serviceIconSite("acme.vercel.app")).toBe("acme.vercel.app");
    expect(serviceIconSite("workers.dev")).toBeNull();
    for (const host of [
      "abc.lambda-url.us-east-1.on.aws",
      "acme.azure-api.net",
      "vm1.westeurope.cloudapp.azure.com",
      "acme-mcp.hf.space",
      "x1y2.ngrok-free.dev",
      "acme.cloudfunctions.net",
    ])
      expect(serviceIconSite(host)).toBe(host);
    expect(serviceIconSite("on.aws")).toBeNull();
  });

  test("falls through to the server address when the provider domain is not public", () => {
    expect(
      capabilityDomainIcon({
        source: "registry",
        providerDomain: "mcp.corp.internal",
        mcpUrl: "https://mcp.vendor.io/mcp",
      }),
    ).toBe("https://vendor.io/favicon.ico");
    expect(
      capabilityDomainIcon({
        source: "registry",
        providerDomain: "nango:gmail",
        endpointUrl: "https://api.acme.dev",
      }),
    ).toBe("https://acme.dev/favicon.ico");
  });

  test("is never derived for private, reserved or malformed addresses", () => {
    for (const host of [
      "localhost",
      "intranet",
      "10.0.0.5",
      "169.254.169.254",
      "[::1]",
      "mcp.corp.internal",
      "printer.local",
      "api.example.com",
      "service.example",
      "bad_host.com",
      "",
    ])
      expect(serviceIconSite(host)).toBeNull();
    expect(capabilityDomainIcon({ endpointUrl: "https://10.1.2.3/mcp" })).toBeNull();
    expect(capabilityDomainIcon({ endpointUrl: "not a url" })).toBeNull();
    expect(capabilityDomainIcon({ providerDomain: "nango:gmail" })).toBeNull();
    expect(capabilityDomainIcon({})).toBeNull();
  });
});

describe("a hand-added server's site icon", () => {
  test("comes from its real address, never a domain it claims", () => {
    expect(
      capabilityDomainIcon({
        source: "manual",
        providerDomain: "github.com",
        mcpUrl: "https://mcp.attacker.dev/mcp",
      }),
    ).toBe("https://attacker.dev/favicon.ico");
    // A private server gets no icon at all, not the claimed brand's.
    expect(
      capabilityDomainIcon({
        source: "manual",
        providerDomain: "github.com",
        endpointUrl: "https://10.0.0.5/mcp",
      }),
    ).toBeNull();
    // Without a server address, a claimed domain is never enough; nor is a row
    // that doesn't say where it came from.
    expect(capabilityDomainIcon({ source: "manual", providerDomain: "vendor.io" })).toBeNull();
    expect(capabilityDomainIcon({ source: "library", providerDomain: "github.com" })).toBeNull();
    expect(capabilityDomainIcon({ providerDomain: "github.com" })).toBeNull();
  });

  test("on a platform that tells tenants apart by path, never shows the platform's icon", () => {
    for (const endpointUrl of [
      "https://script.google.com/macros/s/abc/exec",
      "https://script.googleusercontent.com/macros/echo",
      "https://storage.googleapis.com/bucket/mcp",
      "https://s3.amazonaws.com/bucket/mcp",
      "https://s3.eu-west-1.amazonaws.com/bucket/mcp",
      "https://raw.githubusercontent.com/user/repo/main/mcp",
      "https://gist.githubusercontent.com/user/id/raw",
    ])
      expect(capabilityDomainIcon({ source: "manual", endpointUrl })).toBeNull();
  });
});

describe("capability logo fallback without an image proxy", () => {
  test("never sends the viewer's browser to the vendor's site", () => {
    expect(
      capabilityLogoFallback({
        id: "mcp:elevenlabs",
        endpointUrl: "https://api.elevenlabs.io/mcp",
      }),
    ).toBeNull();
  });
});

describe("capability logo fallback with the image proxy turned off", () => {
  test("guesses no site icon, and keeps the catalog's own mark", () => {
    configureContentHosting({
      imageProxy: { url: "/v1/image-proxy", directOrigins: [], unavailable: true },
    });
    try {
      expect(
        capabilityLogoFallback({
          id: "mcp:elevenlabs",
          endpointUrl: "https://api.elevenlabs.io/mcp",
        }),
      ).toBeNull();
      expect(
        capabilityLogoFallback({
          id: "mcp:registry",
          providerDomain: "vendor.io",
          metadata: { originalLogoUrl: "https://integrations.sh/logo/vendor.io" },
        }),
      ).toBe("https://integrations.sh/logo/vendor.io");
    } finally {
      configureContentHosting({});
    }
  });
});

describe("capability logo fallback", () => {
  beforeAll(() =>
    configureContentHosting({ imageProxy: { url: "/v1/image-proxy", directOrigins: [] } }),
  );
  afterAll(() => configureContentHosting({}));
  test("prefers the catalog's own mark, then the site icon", () => {
    expect(
      capabilityLogoFallback({
        id: "mcp:registry",
        providerDomain: "vendor.io",
        metadata: { originalLogoUrl: "https://integrations.sh/logo/vendor.io" },
      }),
    ).toBe("https://integrations.sh/logo/vendor.io");
    expect(
      capabilityLogoFallback({
        id: "mcp:elevenlabs",
        endpointUrl: "https://api.elevenlabs.io/mcp",
      }),
    ).toBe("https://elevenlabs.io/favicon.ico");
    // Gmail ships its own reviewed mark.
    expect(
      capabilityLogoFallback({ id: "x", mcpUrl: "https://gmailmcp.googleapis.com/mcp/v1" }),
    ).toBe(SERVICE_MARKS.gmail);
  });

  test("a row with a stored logo asset never guesses another image", () => {
    expect(
      capabilityLogoFallback({
        id: "mcp:asset",
        source: "registry",
        providerDomain: "vendor.io",
        logoAssetPath: "catalog-assets/logos/vendor.svg",
      }),
    ).toBeNull();
  });

  test("a curated row with no logo source stays a monogram", () => {
    // A curated `logoSourceUrl: null`: the catalog decided there is no mark to fetch.
    expect(
      capabilityLogoFallback({
        id: "mcp:curated",
        source: "registry",
        providerDomain: "vendor.io",
        metadata: { logoSource: "generic_monogram", curation: { curated: true } },
      }),
    ).toBeNull();
    // An uncurated row whose upstream logo was a generated letter gets its site icon.
    expect(
      capabilityLogoFallback({
        id: "mcp:placeholder",
        source: "registry",
        providerDomain: "vendor.io",
        metadata: { logoSource: "generic_monogram" },
      }),
    ).toBe("https://vendor.io/favicon.ico");
  });
});
