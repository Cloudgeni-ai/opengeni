import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  APP_PACKAGE_FORMAT,
  APP_SERVER_MAX_TOTAL_BYTES,
  AppServerBundle,
  AppServerFetchRequest,
  isAppServerEgressHost,
  isAppServerModulePath,
  AppServerManifest,
} from "@opengeni/contracts";
import {
  AppServerChecksUnavailableError,
  appServerAccountRouteBindings,
  appServerViewerMayUse,
  routeAppServerTool,
} from "../src/app-server/tool-routes";
import { AppServerError, type AppServerDeps } from "../src/app-server/context";
import { appServerManifestOf, requireAppServerPublishable } from "../src/app-server/publish";
import { appServerOutboundFetch, appServerToolValue } from "../src/app-server/host-calls";
import { mintAppServerRunToken, verifyAppServerRunToken } from "../src/app-server/token";
import { parseAppPackageWithServer, portableServerTools } from "../src/app-packages/server";
import {
  asAppAutomation,
  memberMayUseSource,
  sourceOfSyncAction,
  toolDataReaderOf,
} from "../src/site-tool-data";
import type { SiteToolAccountInventory } from "../src/site-tool-routing";

const SECRET = ["{", "{secret:Shared/Weather/api key}}"].join("");
const OTHER_SECRET = ["{", "{secret:Shared/Other/key}}"].join("");

describe("app server bundle", () => {
  test("accepts ES module paths and public hosts only", () => {
    expect(isAppServerModulePath("index.js")).toBe(true);
    expect(isAppServerModulePath("lib/util.mjs")).toBe(true);
    expect(isAppServerModulePath("../escape.js")).toBe(false);
    expect(isAppServerModulePath("/abs.js")).toBe(false);
    expect(isAppServerEgressHost("api.linear.app")).toBe(true);
    expect(isAppServerEgressHost("localhost")).toBe(false);
    expect(isAppServerEgressHost("10.0.0.1")).toBe(false);
    expect(isAppServerEgressHost("API.example.com")).toBe(false);
  });

  test("needs main among the files, unique paths, and empty files remove the code", () => {
    expect(AppServerBundle.safeParse({ files: [] }).success).toBe(true);
    expect(
      AppServerBundle.safeParse({ main: "a.js", files: [{ path: "b.js", content: "" }] }).success,
    ).toBe(false);
    expect(
      AppServerBundle.safeParse({
        main: "a.js",
        files: [
          { path: "a.js", content: "" },
          { path: "a.js", content: "" },
        ],
      }).success,
    ).toBe(false);
    expect(
      AppServerBundle.safeParse({ main: "a.js", files: [{ path: "a.js", content: "" }] }).success,
    ).toBe(true);
    expect(appServerManifestOf({ files: [] })).toBeNull();
    // Secrets go only to listed hosts, so a bundle with secrets lists some.
    expect(
      AppServerBundle.safeParse({
        main: "a.js",
        files: [{ path: "a.js", content: "" }],
        secrets: [SECRET],
      }).success,
    ).toBe(false);
    expect(
      AppServerBundle.safeParse({
        main: "a.js",
        files: [{ path: "a.js", content: "" }],
        tools: ["linear/list_issues", "not a tool"],
      }).success,
    ).toBe(false);
  });

  test("freezes a manifest whose digest follows the code, hosts and secrets", () => {
    const base = {
      main: "index.js",
      files: [{ path: "index.js", content: "export default {}" }],
      egress: ["api.example.com"],
      secrets: [SECRET],
    };
    const one = appServerManifestOf(base)!;
    expect(one.manifest.files[0]!.sizeBytes).toBe(17);
    expect(appServerManifestOf(base)!.manifest.digest).toBe(one.manifest.digest);
    expect(appServerManifestOf({ ...base, egress: [] })!.manifest.digest).not.toBe(
      one.manifest.digest,
    );
    expect(appServerManifestOf({ ...base, secrets: [] })!.manifest.digest).not.toBe(
      one.manifest.digest,
    );
    const withTools = appServerManifestOf({ ...base, tools: ["linear/list_issues"] })!;
    expect(withTools.manifest.tools).toEqual(["linear/list_issues"]);
    expect(withTools.manifest.digest).not.toBe(one.manifest.digest);
    // New uploads get unwrapped tool results; stored manifests without the field stay raw.
    expect(one.manifest.toolResults).toBe("value");
    const { toolResults: _dropped, ...stored } = one.manifest;
    expect(AppServerManifest.parse(stored).toolResults).toBe("raw");
    // A bundle downloaded with "raw" keeps it on the way back up.
    expect(appServerManifestOf({ ...base, toolResults: "raw" })!.manifest.toolResults).toBe("raw");
    expect(() =>
      appServerManifestOf({
        main: "index.js",
        files: [{ path: "index.js", content: "x".repeat(APP_SERVER_MAX_TOTAL_BYTES + 1) }],
      }),
    ).toThrow(AppServerError);
  });

  test("page requests need a path starting with /", () => {
    expect(AppServerFetchRequest.safeParse({ path: "/issues?x=1" }).success).toBe(true);
    expect(AppServerFetchRequest.safeParse({ path: "https://evil.example/" }).success).toBe(false);
  });
});

describe("app server tool results", () => {
  test("unwrap to the tool's JSON value, as app syncs read it", () => {
    const issues = { issues: [{ id: "ENG-1" }] };
    expect(
      appServerToolValue({
        content: [{ type: "text", text: "ignored" }],
        structuredContent: issues,
      }),
    ).toEqual(issues);
    expect(
      appServerToolValue({
        content: [
          { type: "image", data: "x" },
          { type: "text", text: "not json" },
          { type: "text", text: JSON.stringify(issues) },
        ],
      }),
    ).toEqual(issues);
    expect(appServerToolValue({ content: [{ type: "text", text: "Done." }] })).toBe("Done.");
    expect(appServerToolValue({ content: [] })).toBeNull();
    // A result that isn't MCP-shaped passes through.
    expect(appServerToolValue(issues)).toEqual(issues);
    expect(appServerToolValue([1, 2])).toEqual([1, 2]);
  });

  test("a tool error throws with the tool's message", () => {
    let caught: unknown;
    try {
      appServerToolValue({ isError: true, content: [{ type: "text", text: "Team not found" }] });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AppServerError);
    expect((caught as AppServerError).message).toBe("Team not found");
    expect((caught as AppServerError).details).toEqual({ reason: "tool_error" });
  });
});

describe("app server run token", () => {
  const claims = {
    runId: "11111111-1111-4111-8111-111111111111",
    accountId: "acct",
    workspaceId: "ws",
    siteId: "22222222-2222-4222-8222-222222222222",
    versionId: "33333333-3333-4333-8333-333333333333",
    expiresAt: Date.now() + 10_000,
  };

  test("verifies with the current or previous secret, until it expires", () => {
    const token = mintAppServerRunToken("old", claims);
    expect(verifyAppServerRunToken(["new", "old"], token)).toEqual(claims);
    expect(verifyAppServerRunToken(["new"], token)).toBeNull();
    expect(verifyAppServerRunToken(["old"], token, claims.expiresAt + 1)).toBeNull();
  });

  test("rejects a token whose claims were changed", () => {
    const token = mintAppServerRunToken("s", claims);
    const [, signature] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify([
        claims.runId,
        claims.accountId,
        claims.workspaceId,
        "44444444-4444-4444-8444-444444444444",
        claims.versionId,
        claims.expiresAt,
      ]),
    ).toString("base64url");
    expect(verifyAppServerRunToken(["s"], `${forged}.${signature}`)).toBeNull();
    expect(verifyAppServerRunToken(["s"], `${token}.extra`)).toBeNull();
  });

  test("carries a sync run's chain depth only when deeper than one hop", () => {
    const plain = mintAppServerRunToken("s", claims);
    // Tokens without a deeper chain stay byte-identical, so older releases verify them.
    expect(mintAppServerRunToken("s", { ...claims, chainDepth: 1 })).toBe(plain);
    const deep = mintAppServerRunToken("s", { ...claims, chainDepth: 3 });
    expect(verifyAppServerRunToken(["s"], deep)).toEqual({ ...claims, chainDepth: 3 });
    // A hand-signed depth of 1 or a fraction is not one we mint.
    const key = createHmac("sha256", "s").update("opengeni-app-server-run-token-v1").digest();
    for (const depth of [1, 1.5]) {
      const payload = Buffer.from(
        JSON.stringify([
          claims.runId,
          claims.accountId,
          claims.workspaceId,
          claims.siteId,
          claims.versionId,
          claims.expiresAt,
          depth,
        ]),
      ).toString("base64url");
      const signature = createHmac("sha256", key).update(payload).digest("base64url");
      expect(verifyAppServerRunToken(["s"], `${payload}.${signature}`)).toBeNull();
    }
  });
});

describe("app server tool routing", () => {
  const inventory: SiteToolAccountInventory = {
    canonical: new Map([["linear", { name: "Linear" } as never]]),
    plain: new Set(["opengeni", "weather", "hosted", "catalog"]),
    accounts: [
      { serverId: "linear__mine", canonicalServerId: "linear", shared: false } as never,
      { serverId: "linear__team", canonicalServerId: "linear", shared: true } as never,
    ],
    servers: new Map([
      ["weather", { url: "https://weather.example/mcp" }],
      ["opengeni", {}],
      [
        "hosted",
        {
          url: "https://hosted.example/mcp",
          connectionRef: {
            authoritySource: "host",
            connectionId: "c1",
            providerDomain: "hosted.example",
            subjectScope: "subject",
          },
        },
      ],
      ["catalog", { url: "https://catalog.example/mcp" }],
    ]),
    capabilityServers: new Set(["catalog"]),
  };
  const declared = [
    { serverId: "linear", toolName: "list_issues" },
    { serverId: "weather", toolName: "forecast" },
    { serverId: "opengeni", toolName: "session_create" },
    { serverId: "hosted", toolName: "read" },
    { serverId: "catalog", toolName: "read" },
  ];
  const route = (serverId: string, toolName: string, from = inventory) =>
    routeAppServerTool(from, declared, { serverId, toolName });

  test("a connector tool runs on the workspace's shared account, never a personal one", () => {
    expect(route("linear", "list_issues")).toEqual({
      serverId: "linear__team",
      toolName: "list_issues",
    });
    expect(route("linear__mine", "list_issues")).toEqual({
      serverId: "linear__team",
      toolName: "list_issues",
    });
    expect(route("linear__team", "list_issues")).toEqual({
      serverId: "linear__team",
      toolName: "list_issues",
    });
  });

  test("without a shared account the call fails instead of using a person's", () => {
    const personalOnly = {
      ...inventory,
      accounts: inventory.accounts.filter((account) => account.shared !== true),
    };
    expect(() => route("linear", "list_issues", personalOnly)).toThrow(/shared/);
    expect(() => route("linear__mine", "list_issues", personalOnly)).toThrow(/shared/);
  });

  test("only declared tools, and never first-party tools that act as a person", () => {
    expect(() => route("linear", "delete_issue")).toThrow(/doesn't declare/);
    expect(() => route("opengeni", "session_create")).toThrow(/act as a person/);
    expect(route("weather", "forecast")).toEqual({ serverId: "weather", toolName: "forecast" });
    expect(() => route("unknown", "list_issues")).toThrow(AppServerError);
  });

  test("never a host-authority connection or a server enabled from the catalog", () => {
    // Either may carry a person's own credentials (the deployer's included).
    expect(() => route("hosted", "read")).toThrow(/act as a person/);
    expect(() => route("catalog", "read")).toThrow(/act as a person/);
    // Without the capability list the server is refused, not assumed workspace-wide.
    const { capabilityServers: _omitted, ...unknownOrigin } = inventory;
    expect(() => route("weather", "forecast", unknownOrigin)).toThrow(/act as a person/);
  });

  test("a granted personal account route runs on its connector's shared account", () => {
    // The app's principal sees only shared accounts: the granting person's
    // own route isn't in its inventory, so the grant names its connector.
    const service: SiteToolAccountInventory = {
      ...inventory,
      accounts: inventory.accounts.filter((account) => account.shared === true),
    };
    const personal = [{ serverId: "linear__mine", toolName: "list_issues" }];
    expect(() =>
      routeAppServerTool(service, personal, { serverId: "linear__mine", toolName: "list_issues" }),
    ).toThrow(/isn't available/);
    expect(
      routeAppServerTool(
        service,
        personal,
        { serverId: "linear__mine", toolName: "list_issues" },
        { linear__mine: "linear" },
      ),
    ).toEqual({ serverId: "linear__team", toolName: "list_issues" });
    // Still only declared tools.
    expect(() =>
      routeAppServerTool(
        service,
        personal,
        { serverId: "linear__mine", toolName: "delete_issue" },
        { linear__mine: "linear" },
      ),
    ).toThrow(/doesn't declare/);
  });
});

describe("server code in app packages", () => {
  const base = {
    format: APP_PACKAGE_FORMAT,
    version: 1,
    app: { title: "Board", html: "<h1>Board</h1>" },
  };
  const server = {
    main: "index.js",
    files: [{ path: "index.js", content: "export default { fetch: () => new Response('ok') };" }],
    egress: ["api.example.com"],
    tools: ["linear/list_issues"],
    toolResults: "value" as const,
  };
  const parse = (value: unknown) =>
    parseAppPackageWithServer({ ...base, app: { ...base.app, server: value } });

  test("reads the version's server code beside its HTML", () => {
    const parsed = parse(server);
    expect(parsed.problems).toEqual([]);
    expect(parsed.serverInvalid).toBeNull();
    expect(parsed.package.app.server).toEqual(server);
  });

  test("an older package has none, and `{ files: [] }` says the version has none", () => {
    expect(parseAppPackageWithServer(base).package.app.server).toBeUndefined();
    expect(parseAppPackageWithServer(base).serverInvalid).toBeNull();
    expect(parse({ files: [] }).package.app.server).toEqual({ files: [] });
  });

  test("invalid server code is left out and says why; the app still reads", () => {
    const parsed = parse({ ...server, main: "missing.js" });
    expect(parsed.package.app.server).toBeUndefined();
    expect(parsed.package.app.html).toBe("<h1>Board</h1>");
    expect(parsed.serverInvalid).toContain("main");
    expect(parse("index.js").serverInvalid).not.toBeNull();
  });

  test("a null server field is invalid, not an older package without code", () => {
    const parsed = parse(null);
    expect(parsed.package.app.server).toBeUndefined();
    expect(parsed.serverInvalid).not.toBeNull();
  });

  test("files over the combined size limit are invalid, though each fits on its own", () => {
    const half = "x".repeat(APP_SERVER_MAX_TOTAL_BYTES / 2 + 1);
    const parsed = parse({
      ...server,
      files: [
        { path: "index.js", content: half },
        { path: "lib.js", content: half },
      ],
    });
    expect(parsed.package.app.server).toBeUndefined();
    expect(parsed.serverInvalid).toContain("in all");
  });

  test("fields a newer Opengeni adds are ignored, not a reason to drop the code", () => {
    const parsed = parse({ ...server, schedule: { cron: "0 * * * *" } });
    expect(parsed.serverInvalid).toBeNull();
    expect(parsed.package.app.server).toEqual(server);
  });

  test("an account route gets its connector declared beside it, so another workspace routes the call", () => {
    const route = `account-${"a".repeat(64)}`;
    const source: SiteToolAccountInventory = {
      canonical: new Map([["linear", { name: "Linear" } as never]]),
      plain: new Set(),
      accounts: [{ serverId: route, canonicalServerId: "linear", shared: true } as never],
    };
    const destination: SiteToolAccountInventory = {
      canonical: new Map([["linear", { name: "Linear" } as never]]),
      plain: new Set(),
      accounts: [
        {
          serverId: `account-${"b".repeat(64)}`,
          canonicalServerId: "linear",
          shared: true,
        } as never,
      ],
    };
    const bundle = { ...server, tools: [`${route}/list_issues`] };
    const call = { serverId: route, toolName: "list_issues" };
    const asDeclared = (tools: readonly string[]) =>
      tools.map((tool) => ({
        serverId: tool.slice(0, tool.indexOf("/")),
        toolName: tool.slice(tool.indexOf("/") + 1),
      }));
    // As exported before: the destination can't route the code's call.
    expect(() => routeAppServerTool(destination, asDeclared(bundle.tools), call)).toThrow(
      AppServerError,
    );

    const portable = portableServerTools(source, bundle);
    expect(portable.unresolved).toEqual([]);
    expect(portable.bundle.tools).toEqual([`${route}/list_issues`, "linear/list_issues"]);
    expect(routeAppServerTool(destination, asDeclared(portable.bundle.tools!), call)).toEqual({
      serverId: `account-${"b".repeat(64)}`,
      toolName: "list_issues",
    });
    // Back in its own workspace the route still runs as itself.
    expect(routeAppServerTool(source, asDeclared(portable.bundle.tools!), call)).toEqual(call);

    // A route whose connector isn't known here is reported, not guessed.
    const unknown = portableServerTools(
      { canonical: new Map(), plain: new Set(), accounts: [] },
      bundle,
    );
    expect(unknown.unresolved).toEqual([`${route}/list_issues`]);
    expect(unknown.bundle.tools).toEqual(bundle.tools);
  });

  test("an account route keeps its own connector; a same-named tool of another connector never stands in", () => {
    const route = `account-${"a".repeat(64)}`;
    const source: SiteToolAccountInventory = {
      canonical: new Map([
        ["linear", { name: "Linear" } as never],
        ["github", { name: "GitHub" } as never],
      ]),
      plain: new Set(),
      accounts: [{ serverId: route, canonicalServerId: "linear", shared: true } as never],
    };
    const destination: SiteToolAccountInventory = {
      canonical: source.canonical,
      plain: new Set(),
      accounts: [
        {
          serverId: `account-${"b".repeat(64)}`,
          canonicalServerId: "github",
          shared: true,
        } as never,
      ],
    };
    const asDeclared = (tools: readonly string[]) =>
      tools.map((tool) => ({
        serverId: tool.slice(0, tool.indexOf("/")),
        toolName: tool.slice(tool.indexOf("/") + 1),
      }));
    const call = { serverId: route, toolName: "search" };

    // The route is Linear's; the code also names GitHub's `search`. Pairing by
    // name would send the route's call to GitHub, so it is reported and dropped.
    const ambiguous = portableServerTools(source, {
      ...server,
      tools: [`${route}/search`, "github/search"],
    });
    expect(ambiguous.unresolved).toEqual([`${route}/search`]);
    expect(ambiguous.bundle.tools).toEqual(["github/search"]);
    expect(() =>
      routeAppServerTool(destination, asDeclared(ambiguous.bundle.tools!), call),
    ).toThrow(/doesn't declare/);

    // A route whose connection isn't visible here isn't paired by name either.
    const invisible = portableServerTools(
      { accounts: [] },
      { ...server, tools: [`${route}/search`, "github/search"] },
    );
    expect(invisible.unresolved).toEqual([`${route}/search`]);
    expect(invisible.bundle.tools).toEqual(["github/search"]);

    // With its own connector already declared, the route exports as it is.
    const paired = portableServerTools(source, {
      ...server,
      tools: [`${route}/search`, "linear/search"],
    });
    expect(paired.unresolved).toEqual([]);
    expect(paired.bundle.tools).toEqual([`${route}/search`, "linear/search"]);
  });
});

describe("app package server code across workspaces", () => {
  const route = (digit: string) => `account-${digit.repeat(64)}`;
  const linearAt = (serverId: string): SiteToolAccountInventory => ({
    canonical: new Map([
      ["linear", { name: "Linear" } as never],
      ["github", { name: "GitHub" } as never],
    ]),
    plain: new Set(),
    accounts: [{ serverId, canonicalServerId: "linear", shared: true } as never],
  });
  const calling = (tool: string) =>
    `export default { fetch: (request, env) => env.tools.call(${JSON.stringify(tool)}, {}) };`;
  const asDeclared = (tools: readonly string[]) =>
    tools.map((tool) => ({
      serverId: tool.slice(0, tool.indexOf("/")),
      toolName: tool.slice(tool.indexOf("/") + 1),
    }));
  /** The tool the code calls, as its text names it. */
  const calledTool = (bundle: { files: Array<{ content: string }> }) => {
    const name = /call\("([^"]+)"/u.exec(bundle.files[0]!.content)![1]!;
    return asDeclared([name])[0]!;
  };

  test("installed elsewhere, the code and its tools stay as they came; the route is bound to its connector", () => {
    const a = route("a");
    const code = {
      main: "index.js",
      files: [{ path: "index.js", content: calling(`${a}/list_issues`) }],
      tools: [`${a}/list_issues`],
    };
    // Exported from A, where the route is a shared Linear account.
    const fromA = portableServerTools(linearAt(a), code).bundle;
    expect(fromA.tools).toEqual([`${a}/list_issues`, "linear/list_issues"]);
    // Installed in B: A's route is bound to Linear, which runs it on B's shared account.
    const inB = appServerAccountRouteBindings(linearAt(route("b")), asDeclared(fromA.tools!));
    expect(inB).toEqual({ [a]: "linear" });
    expect(
      routeAppServerTool(linearAt(route("b")), asDeclared(fromA.tools!), calledTool(fromA), inB),
    ).toEqual({ serverId: route("b"), toolName: "list_issues" });
    // Exported from B, the code and its tools are what A exported, so C binds
    // the route the same way and runs it on C's shared account.
    const fromB = portableServerTools(linearAt(route("b")), fromA, inB);
    expect(fromB).toEqual({ bundle: fromA, unresolved: [] });
    // Even when B can't read its tools: the binding names the connector.
    expect(portableServerTools({ accounts: [] }, fromA, inB)).toEqual({
      bundle: fromA,
      unresolved: [],
    });
    const inC = appServerAccountRouteBindings(
      linearAt(route("c")),
      asDeclared(fromB.bundle.tools!),
    );
    expect(
      routeAppServerTool(
        linearAt(route("c")),
        asDeclared(fromB.bundle.tools!),
        calledTool(fromA),
        inC,
      ),
    ).toEqual({ serverId: route("c"), toolName: "list_issues" });

    // Installed back in A, the route is A's own account: nothing to bind.
    expect(appServerAccountRouteBindings(linearAt(a), asDeclared(fromA.tools!))).toEqual({});
  });

  test("a route is bound only to the one connector a run here would use, and the binding holds", () => {
    const a = route("a");
    const b = linearAt(route("b"));
    // GitHub's tool of the same name too: a run here couldn't pair it, so no binding.
    expect(
      appServerAccountRouteBindings(
        b,
        asDeclared([`${a}/search`, "linear/search", "github/search"]),
      ),
    ).toEqual({});
    // The route's tools pair with different connectors: not one account, so no binding.
    expect(
      appServerAccountRouteBindings(
        b,
        asDeclared([`${a}/search`, `${a}/list_issues`, "linear/search", "github/list_issues"]),
      ),
    ).toEqual({});
    // Bound at install, the route keeps its connector even where pairing by name is ambiguous.
    const declared = asDeclared([`${a}/search`, "linear/search", "github/search"]);
    const call = { serverId: a, toolName: "search" };
    expect(() => routeAppServerTool(b, declared, call)).toThrow(AppServerError);
    expect(routeAppServerTool(b, declared, call, { [a]: "linear" })).toEqual({
      serverId: route("b"),
      toolName: "search",
    });
    // A binding to a connector that isn't here runs nowhere else.
    expect(() =>
      routeAppServerTool(b, asDeclared([`${a}/search`, "linear/search"]), call, {
        [a]: "jira",
      }),
    ).toThrow(AppServerError);
  });
});

describe("app server publish checks", () => {
  test("a vault that can't be read right now is retryable, not a refusal of the secret", async () => {
    // Every read fails, as in a vault outage: the resolver reports `unavailable`.
    const db = new Proxy(
      {},
      {
        get: () => {
          throw new Error("vault provider unavailable");
        },
      },
    );
    const failure = await requireAppServerPublishable(
      {
        db,
        settings: {
          environment: "test",
          sitesServerCodeEnabled: true,
          sitesGatewayInternalOrigin: "http://gateway.internal",
          sitesGatewaySecret: "secret",
        },
      } as never,
      {
        accountId: "acct",
        workspaceId: "ws",
        subjectId: "user:admin",
        permissions: ["capabilities:manage", "secrets:use"],
        permissionMode: "explicit",
      } as never,
      {
        main: "index.js",
        files: [],
        egress: ["api.example.com"],
        secrets: [SECRET],
        tools: [],
        digest: "0".repeat(64),
      },
      { "index.js": "" },
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AppServerChecksUnavailableError);
  });
});

describe("app server outbound fetch", () => {
  const manifest: AppServerManifest = {
    main: "index.js",
    files: [{ path: "index.js", sha256: "0".repeat(64), sizeBytes: 1 }],
    egress: ["api.example.com"],
    secrets: [SECRET],
    tools: [],
    digest: "0".repeat(64),
  };
  const sent: Array<{ url: string; init: RequestInit }> = [];
  const deps = {
    settings: { environment: "test" },
    appServerOutboundFetch: async (url: string, init: RequestInit) => {
      sent.push({ url, init });
      return new Response("ok", { status: 200, headers: { "set-cookie": "a=b" } });
    },
  } as unknown as AppServerDeps;
  const scope = { accountId: "acct", workspaceId: "ws" };
  const fetchWith = (input: Record<string, unknown>) =>
    appServerOutboundFetch(deps, scope, manifest, input);

  test("reaches listed hosts over https and drops cookies from the answer", async () => {
    const result = await fetchWith({ url: "https://api.example.com/v1?q=1", headers: [] });
    expect(result.status).toBe(200);
    expect(Buffer.from(result.bodyBase64, "base64").toString()).toBe("ok");
    expect(result.headers.some(([name]) => name === "set-cookie")).toBe(false);
    expect(sent.at(-1)?.init.redirect).toBe("manual");
  });

  test("refuses other hosts, plain http, ports and credentials in the URL", async () => {
    for (const url of [
      "https://other.example.com/",
      "http://api.example.com/",
      "https://api.example.com:8443/",
      "https://user:pass@api.example.com/",
    ])
      await expect(fetchWith({ url })).rejects.toThrow(AppServerError);
  });

  test("only listed secrets, and only in header values", async () => {
    await expect(
      fetchWith({ url: "https://api.example.com/", headers: [["authorization", OTHER_SECRET]] }),
    ).rejects.toThrow(/only use the vault secrets its version lists/);
    await expect(fetchWith({ url: `https://api.example.com/?key=${SECRET}` })).rejects.toThrow(
      /headers, not the URL/,
    );
    await expect(
      fetchWith({
        url: "https://api.example.com/",
        method: "POST",
        bodyBase64: Buffer.from(SECRET).toString("base64"),
      }),
    ).rejects.toThrow(/not the body/);
  });

  test("a secret goes out only for a viewer who may use it", async () => {
    const before = sent.length;
    const refused = await appServerOutboundFetch(
      deps,
      scope,
      manifest,
      { url: "https://api.example.com/", headers: [["authorization", SECRET]] },
      undefined,
      { mayUseSecrets: async () => false },
    ).catch((error: AppServerError) => error);
    expect(refused).toBeInstanceOf(AppServerError);
    expect((refused as AppServerError).details.reason).toBe("not_permitted");
    expect(sent.length).toBe(before);
  });
});

describe("app server viewer permission", () => {
  const viewer: SiteToolAccountInventory = {
    canonical: new Map([["linear", { name: "Linear" } as never]]),
    plain: new Set(["weather"]),
    accounts: [
      { serverId: "linear__team", canonicalServerId: "linear", shared: true } as never,
      { serverId: "linear__mine", canonicalServerId: "linear", shared: false } as never,
    ],
  };
  test("the viewer must reach the same shared account, or the account-less server", () => {
    expect(appServerViewerMayUse(viewer, { serverId: "linear__team", toolName: "x" })).toBe(true);
    expect(appServerViewerMayUse(viewer, { serverId: "weather", toolName: "x" })).toBe(true);
    // Their own account doesn't count, nor a shared account they can't reach.
    expect(appServerViewerMayUse(viewer, { serverId: "linear__mine", toolName: "x" })).toBe(false);
    expect(appServerViewerMayUse(viewer, { serverId: "linear__other", toolName: "x" })).toBe(false);
    expect(appServerViewerMayUse(viewer, { serverId: "linear", toolName: "x" })).toBe(false);
  });
});

describe("stored tool data", () => {
  const member = { permissions: ["workspace:read"], permissionMode: "exact" } as never;
  const inventory: SiteToolAccountInventory = {
    canonical: new Map([["linear", { name: "Linear" } as never]]),
    plain: new Set(["weather"]),
    accounts: [{ serverId: "linear__mine", canonicalServerId: "linear", shared: false } as never],
  };
  test("data from a shared account needs that same account; other data needs the connector", () => {
    const shared = { target: "sql", connector: "linear", route: "linear__team", shared: true };
    expect(memberMayUseSource(member, inventory, shared)).toBe(false);
    expect(
      memberMayUseSource(
        member,
        {
          ...inventory,
          accounts: [
            { serverId: "linear__team", canonicalServerId: "linear", shared: true } as never,
          ],
        },
        shared,
      ),
    ).toBe(true);
    const owners = { target: "sql", connector: "linear", route: "linear__owner", shared: false };
    expect(memberMayUseSource(member, inventory, owners)).toBe(true);
    expect(memberMayUseSource(member, { ...inventory, accounts: [] }, owners)).toBe(false);
    expect(
      memberMayUseSource(member, inventory, { ...owners, connector: "weather", route: "weather" }),
    ).toBe(true);
    expect(
      memberMayUseSource(member, inventory, { ...owners, connector: "vault", route: "vault" }),
    ).toBe(false);
  });
  test("a live shared sync counts from its definition", () => {
    expect(
      sourceOfSyncAction({
        kind: "app_sync",
        collection: "issues",
        mode: "shared",
        tool: { serverId: "linear__owner", toolName: "list_issues" },
        declaredTools: [
          { serverId: "linear__owner", toolName: "list_issues" },
          { serverId: "linear", toolName: "list_issues" },
        ],
        ownerAccount: null,
      }),
    ).toEqual({
      target: "collection:issues",
      connector: "linear",
      route: "linear__owner",
      shared: false,
    });
    expect(
      sourceOfSyncAction({
        collection: "rows",
        target: { table: "rows" },
        tool: { serverId: "linear", toolName: "list_issues" },
        declaredTools: [],
      })?.target,
    ).toBe("sql");
  });
  test("only accesses the API built for the app's automation read as the system", () => {
    // A scheduled agent session's principal looks like a sync's; it still reads as its person.
    const scheduled = { caller: { principal: "schedule:abc" }, subjectId: "user:1" };
    expect(toolDataReaderOf(scheduled)).toEqual({ subjectId: "user:1" });
    expect(toolDataReaderOf({ ...scheduled, subjectId: null })).toEqual({ subjectId: null });
    expect(toolDataReaderOf(asAppAutomation({ ...scheduled }))).toBe("system");
  });
});
