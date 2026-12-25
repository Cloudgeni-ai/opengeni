import { describe, expect, test } from "bun:test";
import { buildSchema, introspectionFromSchema } from "graphql";

import {
  MICROSOFT_OUTLOOK_MAIL_INTEGRATION_DEFINITION,
  MICROSOFT_OUTLOOK_CALENDAR_INTEGRATION_DEFINITION,
  MICROSOFT_ONEDRIVE_INTEGRATION_DEFINITION,
  MAX_INTEGRATION_SPEC_BYTES,
  MAX_CURATED_INTEGRATION_SPEC_BYTES,
  applyCredentialPlacements,
  compileGraphqlRevision,
  compileOpenApiRevision,
  directIntegrationTransport,
  filterOpenApiDocumentForDefinition,
  genericPathScopeOperations,
  googleDiscoveryToOpenApi,
  IntegrationInvocationError,
  invokeGraphqlOperation,
  invokeOpenApiOperation,
  parseOpenApiDocument,
  validateGraphqlSelection,
} from "../src";

const authority = {
  accountId: "account-1",
  workspaceId: "workspace-1",
  sessionId: "session-1",
  turnId: "turn-1",
  attemptId: "attempt-1",
  initiatingSubjectId: "user:1",
  connectionRef: "connection-1",
};

describe("OpenAPI compiler and local MCP invocation", () => {
  test("keeps ordinary documents bounded while explicitly allowing larger curated sources", () => {
    const source = JSON.stringify({
      openapi: "3.1.0",
      info: {
        title: "Large provider",
        version: "1",
        description: "x".repeat(MAX_INTEGRATION_SPEC_BYTES),
      },
      paths: {},
    });
    expect(() => parseOpenApiDocument(source)).toThrow("8388608 bytes");
    expect(
      parseOpenApiDocument(source, {
        maxBytes: MAX_CURATED_INTEGRATION_SPEC_BYTES,
      }).openapi,
    ).toBe("3.1.0");
    for (const maxBytes of [0, -1, 1.5, Infinity, MAX_CURATED_INTEGRATION_SPEC_BYTES + 1]) {
      expect(() => parseOpenApiDocument("{}", { maxBytes })).toThrow(RangeError);
    }
  });

  test("OneDrive excludes the nested Excel API without dropping file or sharing operations", () => {
    const file = "/drives/{drive-id}/items/{driveItem-id}";
    const paths = Object.fromEntries(
      [
        file,
        `${file}/children`,
        `${file}/workbook`,
        `${file}/workbook/worksheets`,
        `${file}/workbookOther`,
        "/shares/{sharedDriveItem-id}/driveItem",
        "/users",
      ].map((path) => [path, { get: { responses: { "200": { description: "OK" } } } }]),
    );
    const document = { openapi: "3.1.0", info: { title: "Graph", version: "1" }, paths };
    const filtered = filterOpenApiDocumentForDefinition(
      document,
      MICROSOFT_ONEDRIVE_INTEGRATION_DEFINITION,
    );
    expect(Object.keys(filtered.paths as object)).toEqual([
      file,
      "/drives/{drive-id}/root:/{path}",
      `${file}/children`,
      "/shares/{sharedDriveItem-id}/driveItem",
    ]);
    // The generic tools reach the rest of the file API, never the Excel API.
    expect(
      genericPathScopeOperations(document, MICROSOFT_ONEDRIVE_INTEGRATION_DEFINITION).map(
        (operation) => operation.path,
      ),
    ).toEqual([
      file,
      `${file}/children`,
      `${file}/workbookOther`,
      "/shares/{sharedDriveItem-id}/driveItem",
    ]);
  });

  test("Outlook Calendar keeps availability and omits meeting suggestions needing shared-calendar grants", () => {
    const paths = Object.fromEntries(
      ["/me/calendar/getSchedule", "/me/events", "/me/findMeetingTimes", "/me/reminderView"].map(
        (path) => [path, { post: { responses: { "200": { description: "OK" } } } }],
      ),
    );
    const document = { openapi: "3.1.0", info: { title: "Graph", version: "1" }, paths };
    const filtered = filterOpenApiDocumentForDefinition(
      document,
      MICROSOFT_OUTLOOK_CALENDAR_INTEGRATION_DEFINITION,
    );
    expect(Object.keys(filtered.paths as object)).toEqual([
      "/me/calendar/getSchedule",
      "/me/events",
    ]);
    expect(
      genericPathScopeOperations(document, MICROSOFT_OUTLOOK_CALENDAR_INTEGRATION_DEFINITION).map(
        (operation) => operation.path,
      ),
    ).toEqual(["/me/calendar/getSchedule", "/me/events", "/me/reminderView"]);
  });

  const document = {
    openapi: "3.1.0",
    info: { title: "Widgets", version: "1.0.0" },
    servers: [{ url: "https://api.example.com/v1/" }],
    paths: {
      "/widgets/{id}": {
        get: {
          operationId: "widgets.get",
          summary: "Get a widget",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "expand", in: "query", schema: { type: "boolean" } },
          ],
          responses: {
            "200": {
              description: "Widget",
              content: { "application/json": { schema: { type: "object" } } },
            },
          },
        },
        delete: {
          operationId: "widgets.delete",
          summary: "Delete a widget",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "204": { description: "Deleted" } },
        },
      },
    },
  };

  test("compiles deterministic safety metadata and invokes through destination-bound auth", async () => {
    const revision = compileOpenApiRevision(document, { definitionId: "widgets" });
    expect(revision.tools).toEqual([
      expect.objectContaining({ id: "widgets_get", safety: "read", approvalMode: "never" }),
      expect.objectContaining({
        id: "widgets_delete",
        safety: "destructive",
        approvalMode: "ask",
      }),
    ]);
    const calls: Array<{ url: string; authorization: string | null }> = [];
    const result = await invokeOpenApiOperation(
      {
        revision,
        authority,
        credentialResolver: {
          resolve: async () => ({
            audience: { origin: "https://api.example.com", pathPrefix: "/v1/" },
            placements: [
              { carrier: "header", name: "Authorization", prefix: "Bearer ", value: "secret" },
              { carrier: "query", name: "tenant", value: "acme" },
            ],
          }),
        },
        transport: directIntegrationTransport(async (input, init) => {
          calls.push({
            url: String(input),
            authorization: new Headers(init?.headers).get("authorization"),
          });
          return new Response(JSON.stringify({ id: "abc" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }),
      },
      "widgets_get",
      { path: { id: "abc" }, query: { expand: true } },
    );
    expect(calls).toEqual([
      {
        url: "https://api.example.com/v1/widgets/abc?expand=true&tenant=acme",
        authorization: "Bearer secret",
      },
    ]);
    expect(result).toEqual({
      ok: true,
      status: 200,
      contentType: "application/json",
      data: { id: "abc" },
    });
  });

  test("does not replay a mutation after an ambiguous provider authorization failure", async () => {
    const revision = compileOpenApiRevision(document, { definitionId: "widgets" });
    let calls = 0;
    const credentialResolutions: boolean[] = [];
    const invocation = invokeOpenApiOperation(
      {
        revision,
        authority,
        credentialResolver: {
          resolve: async (request) => {
            credentialResolutions.push(request.forceRefresh === true);
            return {
              audience: { origin: "https://api.example.com", pathPrefix: "/v1/" },
              placements: [{ carrier: "header", name: "Authorization", value: "expired-token" }],
            };
          },
        },
        transport: directIntegrationTransport(async () => {
          calls += 1;
          return new Response(JSON.stringify({ error: "expired" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }),
      },
      "widgets_delete",
      { path: { id: "abc" } },
    );
    await expect(invocation).rejects.toMatchObject({
      code: "authorization_rejected",
      outcome: "unknown",
      retryable: false,
      status: 401,
    });
    expect(calls).toBe(1);
    expect(credentialResolutions).toEqual([false, true]);
  });

  test("sends a change once more after the provider clearly refused its expired token", async () => {
    const widgets = compileOpenApiRevision(document, { definitionId: "widgets" });
    const graph = compileGraphqlRevision(
      introspectionFromSchema(
        buildSchema("type Query { ok: Boolean } type Mutation { archive(id: ID!): Boolean }"),
      ),
      { definitionId: "graph", endpoint: "https://api.example.com/v1/graphql" },
    );
    const archive = Object.keys(graph.bindings).find((id) => id.includes("archive"))!;
    for (const kind of ["openapi", "graphql"] as const) {
      for (const renewed of ["fresh-token", "still-refused", null]) {
        const sent: string[] = [];
        const options = {
          authority,
          credentialResolver: {
            resolve: async (request: { forceRefresh?: boolean }) =>
              request.forceRefresh && !renewed
                ? null
                : {
                    audience: { origin: "https://api.example.com", pathPrefix: "/v1/" },
                    placements: [
                      {
                        carrier: "header" as const,
                        name: "Authorization",
                        value: request.forceRefresh ? renewed! : "expired-token",
                      },
                    ],
                  },
          },
          transport: directIntegrationTransport(async (_input, init) => {
            const authorization = new Headers(init?.headers).get("authorization") ?? "";
            sent.push(authorization);
            return authorization === "fresh-token"
              ? Response.json({ data: { archive: true } })
              : new Response(null, {
                  status: 401,
                  headers: { "www-authenticate": 'Bearer error="invalid_token"' },
                });
          }),
        };
        const change =
          kind === "openapi"
            ? invokeOpenApiOperation({ ...options, revision: widgets }, "widgets_delete", {
                path: { id: "abc" },
              })
            : invokeGraphqlOperation(
                { ...options, revision: graph, endpoint: "https://api.example.com/v1/graphql" },
                archive,
                { id: "abc" },
              );
        if (renewed === "fresh-token") expect(await change).toMatchObject({ ok: true });
        else
          await expect(change).rejects.toMatchObject({
            code: "authorization_rejected",
            outcome: "unknown",
            status: 401,
          });
        expect(sent).toEqual(["expired-token", ...(renewed ? [renewed] : [])]);
      }
    }
  });

  test("refreshes and retries a read exactly once after a provider 401", async () => {
    const revision = compileOpenApiRevision(document, { definitionId: "widgets" });
    const credentialResolutions: boolean[] = [];
    const authorizations: string[] = [];
    const result = await invokeOpenApiOperation(
      {
        revision,
        authority,
        credentialResolver: {
          resolve: async (request) => {
            credentialResolutions.push(request.forceRefresh === true);
            return {
              audience: { origin: "https://api.example.com", pathPrefix: "/v1/" },
              placements: [
                {
                  carrier: "header",
                  name: "Authorization",
                  value: request.forceRefresh ? "fresh-token" : "expired-token",
                },
              ],
            };
          },
        },
        transport: directIntegrationTransport(async (_input, init) => {
          const authorization = new Headers(init?.headers).get("authorization") ?? "";
          authorizations.push(authorization);
          return authorization === "fresh-token"
            ? new Response(JSON.stringify({ id: "abc" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              })
            : new Response(null, { status: 401 });
        }),
      },
      "widgets_get",
      { path: { id: "abc" } },
    );
    expect(credentialResolutions).toEqual([false, true]);
    expect(authorizations).toEqual(["expired-token", "fresh-token"]);
    expect(result).toMatchObject({ ok: true, status: 200, data: { id: "abc" } });
  });

  test("rejects a near-identical credential whose audience path is too narrow", () => {
    const url = new URL("https://api.example.com/v1/widgets");
    expect(() =>
      applyCredentialPlacements(url, new Headers(), {
        audience: { origin: "https://api.example.com", pathPrefix: "/v2/" },
        placements: [{ carrier: "header", name: "Authorization", value: "secret" }],
      }),
    ).toThrow(IntegrationInvocationError);
    expect(url.toString()).toBe("https://api.example.com/v1/widgets");
  });

  test("applies cookie/query placements atomically and rejects unsafe destinations", () => {
    const url = new URL("https://api.example.com/v1/widgets");
    const headers = new Headers({ "X-Existing": "retained" });
    applyCredentialPlacements(url, headers, {
      audience: { origin: "https://api.example.com", pathPrefix: "/v1/" },
      placements: [
        { carrier: "header", name: "X-Client", prefix: "Key ", value: "client-secret" },
        { carrier: "query", name: "api_key", value: "query-secret" },
        { carrier: "cookie", name: "session_key", value: "cookie-secret" },
      ],
    });
    expect(url.toString()).toBe("https://api.example.com/v1/widgets?api_key=query-secret");
    expect(headers.get("x-client")).toBe("Key client-secret");
    expect(headers.get("cookie")).toBe("session_key=cookie-secret");

    for (const placements of [
      [
        { carrier: "query" as const, name: "api_key", value: "one" },
        { carrier: "query" as const, name: "api_key", value: "two" },
      ],
      [{ carrier: "header" as const, name: "Host", value: "attacker.example" }],
      [{ carrier: "query" as const, name: "api_key", value: "secret\r\nleak" }],
      [{ carrier: "cookie" as const, name: "session_key", value: "secret; injected=yes" }],
    ]) {
      const rejectedUrl = new URL("https://api.example.com/v1/widgets");
      const rejectedHeaders = new Headers({ "X-Existing": "retained" });
      expect(() =>
        applyCredentialPlacements(rejectedUrl, rejectedHeaders, {
          audience: { origin: "https://api.example.com", pathPrefix: "/v1/" },
          placements,
        }),
      ).toThrow(IntegrationInvocationError);
      expect(rejectedUrl.toString()).toBe("https://api.example.com/v1/widgets");
      expect([...rejectedHeaders.entries()]).toEqual([["x-existing", "retained"]]);
    }
  });
});

describe("GraphQL compiler and invocation", () => {
  const introspection = introspectionFromSchema(
    buildSchema(`
      input WidgetInput { name: String! }
      type Widget { id: ID!, name: String! }
      type Query { widget(id: ID!): Widget }
      type Mutation { createWidget(input: WidgetInput!): Widget! }
    `),
  );

  test("compiles queries and mutations with approval-safe defaults", async () => {
    const revision = compileGraphqlRevision(introspection, {
      definitionId: "widgets-graphql",
      endpoint: "https://graphql.example.com/api",
    });
    expect(revision.tools).toEqual([
      expect.objectContaining({ id: "query_widget", safety: "read", approvalMode: "never" }),
      expect.objectContaining({
        id: "mutation_createwidget",
        safety: "write",
        approvalMode: "ask",
      }),
    ]);
    let body: Record<string, unknown> | null = null;
    const result = await invokeGraphqlOperation(
      {
        revision,
        endpoint: "https://graphql.example.com/api",
        authority,
        transport: directIntegrationTransport(async (_input, init) => {
          body = JSON.parse(String(init?.body));
          return new Response(JSON.stringify({ data: { widget: { id: "1", name: "One" } } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }),
      },
      "query_widget",
      { id: "1", select: "id name" },
    );
    expect(body).toMatchObject({
      variables: { id: "1" },
      operationName: "query_widget",
    });
    expect(String(body?.query)).toContain("widget(id: $id) { id name }");
    expect(result).toEqual({
      ok: true,
      status: 200,
      data: { widget: { id: "1", name: "One" } },
      errors: null,
    });
  });

  test("rejects operation injection in a custom selection", () => {
    expect(() => validateGraphqlSelection("id } mutation Bad { createWidget")).toThrow(
      IntegrationInvocationError,
    );
  });
});

describe("provider adapters and MCP manifest", () => {
  test("converts Google Discovery methods and schema references into OpenAPI", () => {
    const openapi = googleDiscoveryToOpenApi({
      name: "gmail",
      title: "Gmail API",
      version: "v1",
      rootUrl: "https://gmail.googleapis.com/",
      servicePath: "",
      schemas: {
        LabelList: { type: "object", properties: { labels: { type: "array" } } },
      },
      resources: {
        users: {
          resources: {
            labels: {
              methods: {
                list: {
                  id: "gmail.users.labels.list",
                  description: `Lists labels. ${"Detailed provider documentation. ".repeat(20)}`,
                  path: "gmail/v1/users/{userId}/labels",
                  httpMethod: "GET",
                  parameters: {
                    userId: { type: "string", location: "path", required: true },
                  },
                  response: { $ref: "LabelList" },
                },
              },
            },
          },
        },
      },
    });
    const revision = compileOpenApiRevision(openapi, {
      definitionId: "gmail-openapi-fixture",
      provider: "google",
    });
    expect(revision.tools).toEqual([
      expect.objectContaining({
        id: "gmail_users_labels_list",
        name: "gmail.users.labels.list",
        description: expect.stringContaining("Detailed provider documentation."),
        safety: "read",
      }),
    ]);
    expect(revision.tools[0]!.name.length).toBeLessThanOrEqual(200);
  });

  test("compiles a stable Google revision when Discovery parameter keys are reordered", () => {
    const discovery = (parameters: Record<string, unknown>) => ({
      name: "gmail",
      title: "Gmail API",
      version: "v1",
      rootUrl: "https://gmail.googleapis.com/",
      servicePath: "",
      resources: {
        users: {
          resources: {
            messages: {
              methods: {
                list: {
                  id: "gmail.users.messages.list",
                  path: "gmail/v1/users/{userId}/messages",
                  httpMethod: "GET",
                  parameters,
                },
              },
            },
          },
        },
      },
    });
    const userId = { type: "string", location: "path", required: true };
    const pageToken = { type: "string", location: "query" };
    const compile = (parameters: Record<string, unknown>) =>
      compileOpenApiRevision(googleDiscoveryToOpenApi(discovery(parameters)), {
        integrationId: "gmail-openapi-fixture",
        provider: "google",
      });

    const first = compile({ userId, pageToken });
    const second = compile({ pageToken, userId });

    expect(first.contentSha256).toBe(second.contentSha256);
    expect(first.id).toBe(second.id);
  });

  test("filters the Microsoft Graph mega-spec to the selected workload", () => {
    const filtered = filterOpenApiDocumentForDefinition(
      {
        openapi: "3.1.0",
        info: { title: "Graph", version: "v1" },
        paths: {
          "/me/messages": { get: {} },
          "/me/messages/{message-id}": { delete: {} },
          "/me/drive": { get: {} },
        },
      },
      MICROSOFT_OUTLOOK_MAIL_INTEGRATION_DEFINITION,
    );
    expect(Object.keys(filtered.paths as Record<string, unknown>)).toEqual([
      "/me/messages",
      "/me/messages/{message-id}",
    ]);
    expect(filtered.servers).toEqual([{ url: "https://graph.microsoft.com/v1.0" }]);
    expect(MICROSOFT_OUTLOOK_MAIL_INTEGRATION_DEFINITION.provider).toEqual({
      id: "microsoft",
      domain: "graph.microsoft.com",
    });
  });
});
