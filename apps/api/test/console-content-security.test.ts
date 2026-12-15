import { describe, expect, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";

import { createApp } from "../src/app";
import { consoleContentSecuritySources } from "../src/http/console-content-security";

const storage = (base: string) => ({
  createGetUrl: async ({ key }: { key: string }) => ({ url: `${base}/container/${key}?sig=x` }),
});

function allSources(result: Awaited<ReturnType<typeof consoleContentSecuritySources>>) {
  return Object.values(result.directives).flat();
}

describe("console Content-Security-Policy sources", () => {
  test("lists exactly the configured external origins, never * or a bare scheme", async () => {
    const result = await consoleContentSecuritySources({
      settings: testSettings({
        productAccessMode: "managed",
        publicBaseUrl: "https://app.example.com",
        webBaseUrl: "https://app.example.com",
        sitesDomain: "example.site",
        signupChallengeEnabled: true,
        signupChallengeSiteKey: "site-key",
        managedAuthGoogleClientId: "google",
        managedAuthGithubClientId: "github",
      } as never),
      objectStorage: storage("https://acct.blob.core.windows.net") as never,
    });
    expect(result.directives["connect-src"]).toContain("https://acct.blob.core.windows.net");
    expect(result.directives["img-src"]).toContain("https://acct.blob.core.windows.net");
    expect(result.directives["media-src"]).toContain("https://acct.blob.core.windows.net");
    expect(result.directives["script-src"]).toEqual(["https://challenges.cloudflare.com"]);
    expect(result.directives["frame-src"]).toEqual([
      "https://challenges.cloudflare.com",
      "https://og.example.site",
    ]);
    expect(result.directives["img-src"]).toContain("https://lh3.googleusercontent.com");
    expect(result.directives["img-src"]).toContain("https://avatars.githubusercontent.com");
    expect(result.directives["form-action"]).toEqual([]);
    expect(result.htmlFrameHost).toBe("https://og.example.site");
    // The console's live connection to a Site it shows.
    expect(result.directives["connect-src"]).toContain("wss://og.example.site");
    expect(result.imageProxyPath).toBe("/v1/image-proxy");
    for (const source of allSources(result)) {
      expect(source).not.toBe("*");
      expect(source).not.toMatch(/^[a-z]+:$/u);
    }
  });

  test("lists Heedeo's script origin for script and identify only when both keys are set", async () => {
    const configured = await consoleContentSecuritySources({
      settings: testSettings({
        productAccessMode: "managed",
        sitesDomain: undefined,
        heedeoPublishableKey: "pk_test",
        heedeoSecretKey: "sk_test",
      } as never),
      objectStorage: null,
    });
    expect(configured.directives["script-src"]).toEqual(["https://heedeo.dev"]);
    expect(configured.directives["connect-src"]).toContain("https://heedeo.dev");
    expect(configured.directives["frame-src"]).toEqual([]);
    const oneKey = await consoleContentSecuritySources({
      settings: testSettings({
        productAccessMode: "managed",
        sitesDomain: undefined,
        heedeoPublishableKey: "pk_test",
      } as never),
      objectStorage: null,
    });
    expect(oneKey.directives["script-src"]).toEqual([]);
    expect(oneKey.directives["connect-src"]).not.toContain("https://heedeo.dev");
  });

  test("adds nothing that is not configured", async () => {
    const result = await consoleContentSecuritySources({
      settings: testSettings({ productAccessMode: "managed", sitesDomain: undefined } as never),
      objectStorage: null,
    });
    expect(result.directives["script-src"]).toEqual([]);
    expect(result.directives["frame-src"]).toEqual([]);
    expect(result.htmlFrameHost).toBeNull();
    // Self-hosted operators post the GitHub App manifest form to GitHub.
    const selfHosted = await consoleContentSecuritySources({
      settings: testSettings({ productAccessMode: "local" } as never),
      objectStorage: null,
    });
    expect(selfHosted.directives["form-action"]).toEqual(["https://github.com"]);
    expect(selfHosted.imageProxyUrl).toBeUndefined();
    // A managed self-hosted install that opted in to creating its GitHub App
    // in the app posts the same form, until an App is configured.
    const optedIn = await consoleContentSecuritySources({
      settings: testSettings({
        productAccessMode: "managed",
        githubAppManifestSetupEnabled: true,
      } as never),
      objectStorage: null,
    });
    expect(optedIn.directives["form-action"]).toEqual(["https://github.com"]);
    const configured = await consoleContentSecuritySources({
      settings: testSettings({
        productAccessMode: "managed",
        githubAppManifestSetupEnabled: true,
        githubAppId: "123",
        githubAppPrivateKey: "key",
      } as never),
      objectStorage: null,
    });
    expect(configured.directives["form-action"]).toEqual([]);
  });

  test("lists the origins speech-to-text providers stream the live transcript to", async () => {
    const result = await consoleContentSecuritySources({
      settings: testSettings({ productAccessMode: "managed" } as never),
      objectStorage: null,
      liveTranscriptionOrigins: [
        "wss://transcribestreaming.eu-west-1.amazonaws.com:8443",
        "wss://api.elevenlabs.io",
        "https://ai.example.openai.azure.com",
        "wss://ai.example.openai.azure.com",
        "javascript:alert(1)",
      ],
    });
    for (const origin of [
      "wss://transcribestreaming.eu-west-1.amazonaws.com:8443",
      "wss://api.elevenlabs.io",
      "https://ai.example.openai.azure.com",
      "wss://ai.example.openai.azure.com",
    ]) {
      expect(result.directives["connect-src"]).toContain(origin);
    }
    expect(allSources(result).some((source) => source.startsWith("javascript:"))).toBe(false);
  });

  test("a console on another origin gets the API's absolute proxy URL; OpenSandbox ingress is listed", async () => {
    const result = await consoleContentSecuritySources({
      settings: testSettings({
        productAccessMode: "managed",
        publicBaseUrl: "https://api.example.com",
        webBaseUrl: "https://app.example.com",
        sandboxBackend: "opensandbox",
        openSandboxBaseUrl: "https://sandboxes.example.com/api",
      } as never),
      objectStorage: null,
    });
    expect(result.imageProxyUrl).toBe("https://api.example.com/v1/image-proxy");
    expect(result.directives["img-src"]).toContain("https://api.example.com");
    expect(result.directives["connect-src"]).toEqual(
      expect.arrayContaining(["https://sandboxes.example.com", "wss://sandboxes.example.com"]),
    );
    // The channel B URL counts only where the adapter rewrites to it: signed endpoints.
    const sources = async (signed: boolean) =>
      (
        await consoleContentSecuritySources({
          settings: testSettings({
            productAccessMode: "managed",
            sandboxBackend: "opensandbox",
            openSandboxBaseUrl: "https://sandboxes.example.com/api",
            openSandboxSignedEndpoints: signed,
            openSandboxChannelBPublicBaseUrl: "https://ingress.example.com",
          } as never),
          objectStorage: null,
        })
      ).directives["connect-src"];
    expect(await sources(true)).toEqual(
      expect.arrayContaining(["https://ingress.example.com", "wss://ingress.example.com"]),
    );
    expect(await sources(true)).not.toContain("https://sandboxes.example.com");
    expect(await sources(false)).toEqual(
      expect.arrayContaining(["https://sandboxes.example.com", "wss://sandboxes.example.com"]),
    );
    expect(await sources(false)).not.toContain("https://ingress.example.com");
  });

  test("the route is public and uncached", async () => {
    const app = createApp({
      settings: testSettings({ productAccessMode: "managed" }),
      db: {} as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
    });
    const response = await app.request("http://localhost/v1/config/content-security");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { version: number; directives: object };
    expect(body.version).toBe(1);
    expect(Object.keys(body.directives).sort()).toEqual([
      "connect-src",
      "form-action",
      "frame-src",
      "img-src",
      "media-src",
      "script-src",
    ]);
  });
});
