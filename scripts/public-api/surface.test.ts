import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  allowlisted,
  decodeShape,
  diffSnapshots,
  encodeShape,
  extractSdkMethods,
  flattenJsonSchema,
  matchRoutes,
  moduleExports,
  normalizeSdkPath,
  sdkClassSurface,
  validateAllowlist,
  type Snapshot,
} from "./surface";

function shapeOf(schema: z.ZodType, io: "input" | "output") {
  return encodeShape(
    flattenJsonSchema(
      z.toJSONSchema(schema, { io, unrepresentable: "any" }) as Record<string, unknown>,
    ),
  );
}

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    schemaVersion: 1,
    generatedBy: "test",
    sdkMajor: 7,
    routes: [],
    ingress: [],
    unmatchedSdkCalls: [],
    events: {},
    schemas: {},
    exports: {},
    sdkMembers: {},
    ...overrides,
  };
}

const route = (method: string, path: string, request: string[] = [], response: string[] = []) => ({
  method,
  path,
  sdk: ["OpenGeniClient.x"],
  request,
  response,
});

function breakingIds(before: Snapshot, after: Snapshot): string[] {
  return diffSnapshots(before, after)
    .filter((finding) => finding.breaking)
    .map((finding) => finding.id);
}

describe("SDK path extraction", () => {
  test("normalizes template placeholders and strips query suffixes", () => {
    expect(normalizeSdkPath("/v1/workspaces/\0/sessions/\0")).toBe("/v1/workspaces/:p/sessions/:p");
    expect(normalizeSdkPath("/v1/workspaces/\0/files\0")).toBe("/v1/workspaces/:p/files");
    expect(normalizeSdkPath("/v1/")).toBeNull();
    expect(normalizeSdkPath("/v1/workspaces?limit=1")).toBe("/v1/workspaces");
    expect(normalizeSdkPath("/v1/\0")).toBeNull();
    expect(normalizeSdkPath("/healthz")).toBeNull();
  });

  test("prefers a parameter-aligned route over a literal the placeholder could name", () => {
    const registered = [
      { method: "GET", path: "/v1/workspaces/:workspaceId/sessions/:id" },
      { method: "GET", path: "/v1/workspaces/:workspaceId/sessions/drafts" },
      { method: "POST", path: "/v1/workspaces/:workspaceId/sessions/:id" },
    ];
    expect(matchRoutes("/v1/workspaces/:p/sessions/:p", "GET", registered)).toEqual([
      { method: "GET", path: "/v1/workspaces/:workspaceId/sessions/:id" },
    ]);
    expect(
      matchRoutes("/v1/workspaces/:p/:p/status", "GET", [
        { method: "GET", path: "/v1/workspaces/:workspaceId/codex/status" },
      ]),
    ).toHaveLength(1);
    expect(matchRoutes("/v1/workspaces/:p/missing", "GET", registered)).toEqual([]);
  });

  test("collects verbs, paths, helper prefixes, request/response types, and @internal", () => {
    const dir = mkdtempSync(join(tmpdir(), "public-api-sdk-"));
    const file = join(dir, "client.ts");
    writeFileSync(
      file,
      `function sessionRoot(workspaceId: string, sessionId: string) {
  return \`/v1/workspaces/\${workspaceId}/sessions/\${sessionId}\`;
}
export class Client {
  async getSession(workspaceId: string, sessionId: string): Promise<Session> {
    return this.requestJson<Session>("GET", sessionRoot(workspaceId, sessionId));
  }
  async getEvents(workspaceId: string, sessionId: string): Promise<SessionEvent[]> {
    return this.requestJson("GET", \`\${sessionRoot(workspaceId, sessionId)}/events\`);
  }
  opaqueHelper() {
    const sessionRoot = unknownHelper;
    return this.requestJson("GET", sessionRoot("workspace", "session"));
  }
  async createThing(workspaceId: string, request: CreateThingRequest): Promise<Thing> {
    return await this.requestJson<Thing>("POST", \`/v1/workspaces/\${workspaceId}/things\`, request);
  }
  transport() {
    const root = (id: string) => \`/v1/workspaces/\${id}/connect\`;
    return { catalog: (id: string) => this.requestJson("GET", \`\${root(id)}/catalog\`) };
  }
  /** Web app only. @internal */
  async secret(): Promise<void> {
    await this.requestJson("DELETE", "/v1/secret/thing");
  }
}`,
    );
    const methods = extractSdkMethods([file]);
    expect([...methods.find((method) => method.name === "Client.getSession")!.paths]).toEqual([
      "/v1/workspaces/:p/sessions/:p",
    ]);
    expect([...methods.find((method) => method.name === "Client.getEvents")!.paths]).toEqual([
      "/v1/workspaces/:p/sessions/:p/events",
    ]);
    expect(methods.some((method) => method.name === "Client.opaqueHelper")).toBe(false);
    const create = methods.find((method) => method.name === "Client.createThing")!;
    expect([...create.verbs]).toEqual(["POST"]);
    expect([...create.paths]).toEqual(["/v1/workspaces/:p/things"]);
    expect([...create.requestTypes]).toContain("CreateThingRequest");
    expect([...create.responseTypes]).toContain("Thing");
    const transport = methods.find((method) => method.name === "Client.transport")!;
    expect([...transport.paths]).toContain("/v1/workspaces/:p/connect/catalog");
    expect(methods.find((method) => method.name === "Client.secret")?.internal).toBe(true);
  });

  test("follows path helpers across files and names an internal class by its heir", () => {
    const dir = mkdtempSync(join(tmpdir(), "public-api-helpers-"));
    const helper = join(dir, "requests.ts");
    const file = join(dir, "sessions.ts");
    writeFileSync(
      helper,
      "export function sessionRoot(id: string) { return `/v1/workspaces/${id}/sessions`; }\n" +
        "export function opaque(id: string) { return resolvePath(id); }\n",
    );
    writeFileSync(
      file,
      `import { sessionRoot as root, opaque } from "./requests";
/** One area. @internal */
export class SessionsApi {
  list(id: string) { return this.requestJson("GET", root(id)); }
  other(id: string) { return this.requestJson("GET", opaque(id)); }
}
export class Client extends SessionsApi {}`,
    );
    const methods = extractSdkMethods([helper, file]);
    expect([...methods.find((method) => method.name === "Client.list")!.paths]).toEqual([
      "/v1/workspaces/:p/sessions",
    ]);
    expect(methods.some((method) => method.name === "Client.other")).toBe(false);
  });
});

describe("export surface", () => {
  test("follows re-exports transitively and keeps value vs type-only kinds", () => {
    const dir = mkdtempSync(join(tmpdir(), "public-api-exports-"));
    mkdirSync(join(dir, "nested"));
    writeFileSync(
      join(dir, "nested", "index.ts"),
      "export const value = 1;\nexport type Shape = { a: string };\nexport class Box {}\n",
    );
    writeFileSync(
      join(dir, "index.ts"),
      `export * from "./nested";
export { value as renamed } from "./nested";
export type { Box as BoxType } from "./nested";
import { Box } from "./nested";
export { Box as LocalBox };
export * from "@external/pkg";
`,
    );
    const exports = Object.fromEntries(moduleExports(join(dir, "index.ts")));
    expect(exports).toEqual({
      value: "value",
      Shape: "type",
      Box: "value",
      renamed: "value",
      BoxType: "type",
      LocalBox: "value",
      "* from @external/pkg": "value",
    });
  });
});

describe("public SDK client inheritance", () => {
  const method = `getOrganizationApiKey(organizationId: string, apiKeyId: string): Promise<ApiKey> { throw new Error(); }`;

  function hierarchy() {
    const dir = mkdtempSync(join(tmpdir(), "public-api-inheritance-"));
    const files = [
      "browser",
      "operator",
      "barrel",
      "artifact",
      "embedding",
      "root",
      "core",
      "artifacts",
      "authority",
    ].map((name) => join(dir, `${name}.ts`));
    const write = (name: string, source: string) => writeFileSync(join(dir, `${name}.ts`), source);
    write("barrel", 'export * from "./operator";');
    write(
      "embedding",
      'import { OpenGeniClient as Artifacts } from "./artifact"; export class OpenGeniEmbeddingClient extends Artifacts {}',
    );
    write(
      "root",
      'export { OpenGeniEmbeddingClient as OpenGeniClient } from "./embedding"; export type { OpenGeniEmbeddingClient as TypeOnlyClient } from "./embedding";',
    );
    write(
      "core",
      'import { OpenGeniDocumentAuthorityClient as Authority } from "./barrel"; export { Authority as OpenGeniCoreClient };',
    );
    write("artifacts", 'export { OpenGeniClient } from "./artifact";');
    write("authority", 'export { OpenGeniDocumentAuthorityClient } from "./operator";');
    const entries = {
      "@opengeni/sdk": join(dir, "root.ts"),
      "@opengeni/sdk/core": join(dir, "core.ts"),
      "@opengeni/sdk/artifacts": join(dir, "artifacts.ts"),
      "@opengeni/sdk/document-authority": join(dir, "authority.ts"),
    };
    const configure = (browser: string, operator: string, artifact = "") => {
      write("browser", `export class OpenGeniClient { ${browser} }`);
      write(
        "operator",
        `import { OpenGeniClient as Browser } from "./browser"; export class OpenGeniDocumentAuthorityClient extends Browser { ${operator} }`,
      );
      write(
        "artifact",
        `import { OpenGeniDocumentAuthorityClient as Authority } from "./barrel"; export class OpenGeniClient extends Authority { ${artifact} }`,
      );
    };
    return {
      files,
      entries,
      configure,
      collect: () => sdkClassSurface(files, entries),
      browser: join(dir, "browser.ts"),
    };
  }

  test("moving a method to the shared non-browser base preserves every public alias", () => {
    const fixture = hierarchy();
    fixture.configure(method, "");
    const before = snapshot(fixture.collect());
    fixture.configure("", method);
    const after = snapshot(fixture.collect());

    expect(breakingIds(before, after)).toEqual([]);
    for (const [entry, name] of [
      ["@opengeni/sdk", "OpenGeniClient"],
      ["@opengeni/sdk/core", "OpenGeniCoreClient"],
      ["@opengeni/sdk/artifacts", "OpenGeniClient"],
      ["@opengeni/sdk/document-authority", "OpenGeniDocumentAuthorityClient"],
    ])
      expect(after.sdkSignatures![`${entry}:${name}`]).toHaveProperty("getOrganizationApiKey");
    expect(after.sdkSignatures).not.toHaveProperty("@opengeni/sdk:TypeOnlyClient");
    const browser = sdkClassSurface(fixture.files, { browser: fixture.browser });
    expect(browser.sdkSignatures!["browser:OpenGeniClient"]).not.toHaveProperty(
      "getOrganizationApiKey",
    );
  });

  test("an internal base class is not an API name, and its methods stay on every alias", () => {
    const fixture = hierarchy();
    fixture.configure("", method);
    const before = snapshot(fixture.collect());
    writeFileSync(
      fixture.browser,
      `/** One area. @internal */ export class KeysApi { ${method} } export class OpenGeniClient extends KeysApi {}`,
    );
    const after = snapshot(fixture.collect());
    expect(breakingIds(before, after)).toEqual([]);
    expect(after.sdkMembers).not.toHaveProperty("KeysApi");
    expect(after.sdkMembers.OpenGeniClient).toContain("getOrganizationApiKey");
  });

  test("moving a file does not change a type it imports inline", () => {
    const fixture = hierarchy();
    fixture.configure("", method.replace("Promise<ApiKey>", 'Promise<import("./types").ApiKey>'));
    const before = snapshot(fixture.collect());
    for (const path of ['import("../types").ApiKey', "ApiKey"]) {
      fixture.configure("", method.replace("Promise<ApiKey>", `Promise<${path}>`));
      expect(breakingIds(before, snapshot(fixture.collect()))).toEqual([]);
    }
    for (const path of ['import("../types").OtherKey', 'import("other").ApiKey']) {
      fixture.configure("", method.replace("Promise<ApiKey>", `Promise<${path}>`));
      expect(breakingIds(before, snapshot(fixture.collect()))).not.toEqual([]);
    }
  });

  test("removing an inherited core method fails even when root and artifact retain it", () => {
    const fixture = hierarchy();
    fixture.configure("", method);
    const before = snapshot(fixture.collect());
    fixture.configure("", "", method);
    const after = snapshot(fixture.collect());

    expect(after.sdkSignatures!["@opengeni/sdk:OpenGeniClient"]).toHaveProperty(
      "getOrganizationApiKey",
    );
    expect(breakingIds(before, after)).toContain(
      "signature:@opengeni/sdk/core:OpenGeniCoreClient.getOrganizationApiKey",
    );
    expect(breakingIds(before, after)).toContain(
      "signature:@opengeni/sdk/document-authority:OpenGeniDocumentAuthorityClient.getOrganizationApiKey",
    );
  });

  test.each([
    method.replace("organizationId: string", "organizationId: number"),
    method.replace("apiKeyId: string", "apiKeyId: string, required: boolean"),
    method.replace("Promise<ApiKey>", "Promise<ApiKey | null>"),
  ])("rejects incompatible inherited signatures: %s", (changed) => {
    const fixture = hierarchy();
    fixture.configure("", method);
    const before = snapshot(fixture.collect());
    fixture.configure("", changed);
    expect(breakingIds(before, snapshot(fixture.collect()))).toContain(
      "signature:@opengeni/sdk/core:OpenGeniCoreClient.getOrganizationApiKey",
    );
  });

  test("parameter names, implementation bodies and optional additions are not breaks", () => {
    const fixture = hierarchy();
    fixture.configure("", method);
    const before = snapshot(fixture.collect());
    fixture.configure(
      "",
      "getOrganizationApiKey(org: string, key: string, signal?: AbortSignal): Promise<ApiKey> { return fetchOtherImplementation(); }",
    );
    expect(breakingIds(before, snapshot(fixture.collect()))).toEqual([]);
  });

  test("an inline options object may gain optional members, but not required or changed ones", () => {
    const fixture = hierarchy();
    const list = (members: string) =>
      `list(id: string, options: { ${members} } = {}): Promise<ApiKey> { throw new Error(); }`;
    fixture.configure("", list("query?: string; limit?: number"));
    const before = snapshot(fixture.collect());
    fixture.configure("", list("query?: string; person?: string; limit?: number"));
    expect(breakingIds(before, snapshot(fixture.collect()))).toEqual([]);
    for (const changed of [
      "query?: string; person: string; limit?: number",
      "query?: number; limit?: number",
      "query?: string",
    ]) {
      fixture.configure("", list(changed));
      expect(breakingIds(before, snapshot(fixture.collect()))).toContain(
        "signature:@opengeni/sdk/core:OpenGeniCoreClient.list",
      );
    }
  });

  test("an inline option may widen its accepted values, but not narrow or retype them", () => {
    const fixture = hierarchy();
    const list = (members: string) =>
      `list(id: string, options: { ${members} } = {}): Promise<ApiKey> { throw new Error(); }`;
    fixture.configure("", list('mode?: "a" | "b" | undefined'));
    const before = snapshot(fixture.collect());
    fixture.configure("", list('mode?: "a" | "b" | "c" | undefined'));
    expect(breakingIds(before, snapshot(fixture.collect()))).toEqual([]);
    for (const changed of [
      'mode?: "a" | undefined',
      'mode: "a" | "b" | "c"',
      'readonly mode?: "a" | "b" | "c" | undefined',
      "mode?: number",
    ]) {
      fixture.configure("", list(changed));
      expect(breakingIds(before, snapshot(fixture.collect()))).toContain(
        "signature:@opengeni/sdk/core:OpenGeniCoreClient.list",
      );
    }
  });

  test("narrow overrides and lost overloads cannot hide behind inherited signatures", () => {
    const fixture = hierarchy();
    const overloads =
      "read(id: string): string; read(id: number): number; read(id: string | number): string | number { throw new Error(); }";
    fixture.configure("", overloads);
    const before = snapshot(fixture.collect());
    fixture.configure("", overloads, "read(id: number): number { throw new Error(); }");
    expect(breakingIds(before, snapshot(fixture.collect()))).toContain(
      "signature:@opengeni/sdk:OpenGeniClient.read",
    );
    fixture.configure("", "read(id: number): number { throw new Error(); }");
    expect(breakingIds(before, snapshot(fixture.collect()))).toContain(
      "signature:@opengeni/sdk/core:OpenGeniCoreClient.read",
    );
  });
});

describe("schema compatibility rules", () => {
  const Request = z.object({ name: z.string(), mode: z.enum(["a", "b"]).optional() });
  const Response = z.object({
    id: z.string(),
    status: z.enum(["idle", "running"]),
    note: z.string().optional(),
  });

  function withSchemas(request: z.ZodType, response: z.ZodType): Snapshot {
    return snapshot({
      routes: [route("POST", "/v1/things", ["Req"], ["Res"])],
      schemas: {
        Req: { io: ["input"], shape: shapeOf(request, "input") },
        Res: { io: ["output"], shape: shapeOf(response, "output") },
      },
    });
  }

  test("shapes round-trip through the compact encoding", () => {
    const shape = flattenJsonSchema(
      z.toJSONSchema(Response, { io: "output" }) as Record<string, unknown>,
    );
    expect(decodeShape(encodeShape(shape))).toEqual(shape);
    expect(encodeShape(shape)["$.status"]).toBe('enum!=["\\"idle\\"","\\"running\\""]');
  });

  test("identical snapshots have no findings", () => {
    expect(diffSnapshots(withSchemas(Request, Response), withSchemas(Request, Response))).toEqual(
      [],
    );
  });

  test("additive changes are not breaking", () => {
    const before = withSchemas(Request, Response);
    const after = withSchemas(
      Request.extend({ extra: z.string().optional(), mode: z.enum(["a", "b", "c"]).optional() }),
      Response.extend({ added: z.number(), status: z.enum(["idle", "running", "paused"]) }),
    );
    const findings = diffSnapshots(before, after);
    expect(findings.filter((finding) => finding.breaking)).toEqual([]);
    expect(findings.map((finding) => finding.message)).toEqual(
      expect.arrayContaining([
        "Req $.extra: field added",
        "Res $.added: field added",
        'Res $.status: values added: "paused"',
      ]),
    );
  });

  test("literal-to-enum expansion follows enum policy without weakening other guards", () => {
    const before = withSchemas(
      z.object({ mode: z.literal("a").optional() }),
      z.object({ model: z.literal("a") }),
    );
    expect(
      breakingIds(
        before,
        withSchemas(
          z.object({ mode: z.enum(["a", "b"]).optional() }),
          z.object({ model: z.enum(["a", "b"]) }),
        ),
      ),
    ).toEqual([]);
    expect(
      breakingIds(
        before,
        withSchemas(
          z.object({ mode: z.enum(["a", "b"]) }),
          z.object({ model: z.enum(["a", "b"]).optional() }),
        ),
      ),
    ).toEqual(["schema:Req:$.mode", "schema:Res:$.model"]);
    expect(
      breakingIds(
        before,
        withSchemas(
          z.object({ mode: z.enum(["b", "c"]).optional() }),
          z.object({ model: z.literal([1, 2]) }),
        ),
      ),
    ).toEqual(["schema:Req:$.mode", "schema:Res:$.model"]);
  });

  test("new required request fields, narrowed request enums, and optional->required are breaking", () => {
    const before = withSchemas(Request, Response);
    expect(
      breakingIds(before, withSchemas(Request.extend({ must: z.string() }), Response)),
    ).toEqual(["schema:Req:$.must"]);
    expect(
      breakingIds(
        before,
        withSchemas(Request.extend({ mode: z.enum(["a"]).optional() }), Response),
      ),
    ).toEqual(["schema:Req:$.mode"]);
    expect(
      breakingIds(before, withSchemas(Request.extend({ mode: z.enum(["a", "b"]) }), Response)),
    ).toEqual(["schema:Req:$.mode"]);
  });

  test("removed, retyped, weakened, or newly nullable response fields are breaking", () => {
    const before = withSchemas(Request, Response);
    expect(breakingIds(before, withSchemas(Request, Response.omit({ note: true })))).toEqual([
      "schema:Res:$.note",
    ]);
    expect(breakingIds(before, withSchemas(Request, Response.extend({ id: z.number() })))).toEqual([
      "schema:Res:$.id",
    ]);
    expect(
      breakingIds(before, withSchemas(Request, Response.extend({ id: z.string().optional() }))),
    ).toEqual(["schema:Res:$.id"]);
    expect(
      breakingIds(before, withSchemas(Request, Response.extend({ id: z.string().nullable() }))),
    ).toEqual(["schema:Res:$.id"]);
  });

  test("a removed request union variant is breaking; a removed response variant is not", () => {
    const own = z.object({ kind: z.literal("own") });
    const none = z.object({ kind: z.literal("none") });
    const Union = z.discriminatedUnion("kind", [
      own,
      none,
      z.object({ kind: z.literal("shared"), groupId: z.string() }),
    ]);
    const Narrow = z.discriminatedUnion("kind", [own, none]);
    const before = withSchemas(z.object({ sandbox: Union }), Response);
    const after = withSchemas(z.object({ sandbox: Narrow }), Response);
    expect(breakingIds(before, after)).toEqual(["schema:Req:$.sandbox"]);
    const responseBefore = withSchemas(Request, z.object({ sandbox: Union }));
    const responseAfter = withSchemas(Request, z.object({ sandbox: Narrow }));
    expect(breakingIds(responseBefore, responseAfter)).toEqual([]);
  });

  test("a field moved to a differently named schema breaks only when that shape breaks", () => {
    const a = z.object({ kind: z.literal("a"), url: z.string() });
    const b = z.object({ kind: z.literal("b") });
    const c = z.object({ kind: z.literal("c"), text: z.string() });
    const source = shapeOf(z.discriminatedUnion("kind", [a, b]), "input");
    const request = (ref: string) => ({
      io: ["input" as const],
      shape: { $: "object", "$.source": `ref(${ref})` },
    });
    const before = snapshot({
      schemas: { Req: request("Source"), Source: { io: ["input"], shape: source } },
    });
    const widened = snapshot({
      schemas: {
        Req: request("SourceInput"),
        Source: { io: ["input"], shape: source },
        SourceInput: {
          io: ["input"],
          shape: shapeOf(z.discriminatedUnion("kind", [a, b, c]), "input"),
        },
      },
    });
    expect(breakingIds(before, widened)).toEqual([]);
    const narrowed = snapshot({
      schemas: {
        Req: request("SourceInput"),
        Source: { io: ["input"], shape: source },
        SourceInput: { io: ["input"], shape: shapeOf(z.discriminatedUnion("kind", [a]), "input") },
      },
    });
    expect(breakingIds(before, narrowed)).toEqual(["schema:Req:$.source"]);
  });

  test("an inline union variant moved into a named schema breaks only when its shape breaks", () => {
    const key = z.object({ type: z.literal("key"), key: z.string() });
    const text = z.object({ type: z.literal("text"), value: z.string(), delay: z.number() });
    const stricter = text.extend({ submit: z.boolean() });
    const inline = (variant: z.ZodObject) =>
      snapshot({
        schemas: {
          Action: {
            io: ["input"],
            shape: shapeOf(z.discriminatedUnion("type", [key, variant]), "input"),
          },
        },
      });
    const named = (variant: z.ZodObject) => {
      const shape = { ...inline(text).schemas.Action!.shape };
      for (const path of Object.keys(shape)) {
        if (path.startsWith("$|type=text.")) delete shape[path];
      }
      shape["$|type=text"] = "ref(TextAction)";
      return snapshot({
        schemas: {
          Action: { io: ["input"], shape },
          TextAction: { io: ["input"], shape: shapeOf(variant, "input") },
        },
      });
    };
    expect(diffSnapshots(inline(text), named(text))).toEqual([
      {
        id: "schema:Action:$|type=text",
        breaking: false,
        message: "Action $|type=text: type changed object -> ref(TextAction) (compatible shape)",
      },
    ]);
    // The reverse move, from a named schema back inline, is judged the same way.
    expect(breakingIds(named(text), inline(text))).toEqual([]);
    // A move that also changes the value is still reported, field by field.
    expect(breakingIds(inline(text), named(stricter))).toContain("schema:Action:$|type=text");
    expect(breakingIds(named(text), inline(stricter))).toContain("schema:Action:$|type=text");
  });

  test("a field widened into a union that keeps its previous value is additive", () => {
    const action = shapeOf(z.object({ type: z.literal("click"), x: z.number() }), "input");
    const request = (shape: Record<string, string>) =>
      snapshot({
        schemas: { Req: { io: ["input"], shape }, Action: { io: ["input"], shape: action } },
      });
    const before = request({ $: "object", "$.action": "ref(Action)!" });
    const widened = request({
      $: "object",
      "$.action": 'union!=["0","type=batch"]',
      "$.action|0": "ref(Action)",
      "$.action|type=batch": "object",
      "$.action|type=batch.type": 'const!=["\\"batch\\""]',
      "$.action|type=batch.steps": "array!",
      "$.action|type=batch.steps[]": "string",
    });
    expect(breakingIds(before, widened)).toEqual([]);
    expect(diffSnapshots(before, widened).map((finding) => finding.message)).toEqual([
      "Req $.action: type changed ref(Action) -> union (still accepts ref(Action))",
      "Req $.action: values added: 0, type=batch",
      "Req $.action|type=batch: field added",
    ]);
    // A union none of whose variants keeps the old value still breaks callers.
    const replaced = request({
      $: "object",
      "$.action": 'union!=["a","b"]',
      "$.action|a": "string",
      "$.action|b": "number",
    });
    expect(breakingIds(before, replaced)).toEqual(["schema:Req:$.action"]);
  });
});

describe("surface-level rules", () => {
  test("route, ingress, event-type, export, and SDK member removals are breaking", () => {
    const before = snapshot({
      routes: [route("GET", "/v1/a"), route("GET", "/v1/b")],
      ingress: ["POST /v1/webhooks/automations/:endpointId"],
      events: { SessionEventType: ["turn.started", "user.message"] },
      exports: { "@opengeni/sdk": { OpenGeniClient: "value", Session: "type", helper: "value" } },
      sdkMembers: { OpenGeniClient: ["createSession", "sendMessage"] },
    });
    const after = snapshot({
      routes: [route("GET", "/v1/a"), route("GET", "/v1/c")],
      ingress: [],
      events: { SessionEventType: ["turn.started", "turn.new"] },
      exports: {
        "@opengeni/sdk": {
          OpenGeniClient: "value",
          Session: "type",
          helper: "type",
          added: "value",
        },
      },
      sdkMembers: { OpenGeniClient: ["createSession", "sendMessage2"] },
    });
    expect(breakingIds(before, after).sort()).toEqual(
      [
        "event:SessionEventType:user.message",
        "export:@opengeni/sdk:helper",
        "ingress:POST /v1/webhooks/automations/:endpointId",
        "member:OpenGeniClient.sendMessage",
        "route:GET /v1/b",
      ].sort(),
    );
    const additive = diffSnapshots(before, after)
      .filter((finding) => !finding.breaking)
      .map((finding) => finding.id);
    expect(additive).toEqual(
      expect.arrayContaining([
        "route:GET /v1/c",
        "event:SessionEventType:turn.new",
        "export:@opengeni/sdk:added",
      ]),
    );
  });
});

describe("breaking-change allowlist", () => {
  const historical = {
    ids: ["route:GET /v1/b", "schema:Res:*"],
    deprecation: ".changeset/remove-b.md",
    removedInMajor: 8,
    sunset: "2027-01-01",
    reason: "Replaced by /v1/c; announced in the 7.4 changelog.",
  };
  const approved = {
    ids: ["route:GET /v1/b", "schema:Res:*"],
    approval: "https://github.com/Cloudgeni-ai/opengeni/pull/1#issuecomment-1",
    reason: "Owner-approved exception logged in the compatibility policy.",
  };

  test("new entries must record a security exception or a linked owner approval", () => {
    expect(validateAllowlist([historical, approved])).toHaveLength(2);
    expect(
      validateAllowlist([{ ...approved, approval: undefined, securityException: true }]),
    ).toHaveLength(1);
    expect(() => validateAllowlist([{ ...approved, approval: undefined }])).toThrow(
      /does not authorize a breaking change/,
    );
    expect(() => validateAllowlist([{ ...approved, approval: "trust me" }])).toThrow(/approval/);
    expect(() => validateAllowlist([{ ...historical, deprecation: "trust me" }])).toThrow(
      /deprecation/,
    );
    expect(() => validateAllowlist([{ ...historical, removedInMajor: "8" }])).toThrow(
      /removedInMajor/,
    );
    expect(() => validateAllowlist([{ ...historical, sunset: "later" }])).toThrow(/sunset/);
    expect(() => validateAllowlist([{ ...approved, ids: [] }])).toThrow(/ids/);
    expect(() => validateAllowlist({})).toThrow(/array/);
  });

  test("a major release never admits a breaking change; only an exception does", () => {
    const [old, valid] = validateAllowlist([historical, approved]);
    const finding = (id: string) => ({ id, breaking: true, message: id });
    expect(allowlisted(finding("route:GET /v1/b"), [old!])).toBeNull();
    expect(allowlisted(finding("route:GET /v1/b"), [valid!])).toBe(valid!);
    expect(allowlisted(finding("schema:Res:$.id"), [valid!])).toBe(valid!);
    expect(allowlisted(finding("route:GET /v1/z"), [valid!])).toBeNull();
    const security = { ...old!, securityException: true };
    expect(allowlisted(finding("route:GET /v1/b"), [security])).toBe(security);
  });
});
