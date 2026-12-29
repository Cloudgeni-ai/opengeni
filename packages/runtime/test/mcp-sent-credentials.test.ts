import { describe, expect, spyOn, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import { prepareAgentTools } from "../src/index";
import { McpSentCredentials } from "../src/mcp/sent-credentials";

// A tool server's answer is stored and shown (a failed turn's payload, a tool
// result, an auth-needed card). Whatever Opengeni itself sent to that server
// must not come back that way, while the server's own words stay readable.

const workspaceId = "22222222-2222-4222-8222-222222222222";
const TOKEN = "planted-Token-8f3kQ2zR7v";
const RANDOM_KEY = "9f8a7d6c5b4a3f2e1d0c";
const TENANT = "my-tenant-name";
const SERVER_URL = "https://93.184.216.34/mcp";
const MARKER = "[redacted secret: tool server credential]";

const encodings = (value: string) => [
  value,
  encodeURIComponent(value),
  Buffer.from(value).toString("base64"),
  Buffer.from(value).toString("base64url"),
  JSON.stringify(value).slice(1, -1),
];

type Answer = (request: { method: string; id: unknown; headers: Headers }) => Response;

const rpc = (id: unknown, body: Record<string, unknown>) =>
  Response.json({ jsonrpc: "2.0", id, ...body });

/** Answers the setup requests; `answer` overrides any one method. */
function server(answers: Record<string, Answer>) {
  return async (input: unknown, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? new Request(input, init) : null;
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    if (method !== "POST") return new Response(null, { status: 405 });
    const headers = new Headers(init?.headers ?? request?.headers);
    const body = JSON.parse(String(init?.body ?? (await request?.text()))) as {
      method: string;
      id?: unknown;
    };
    const answer = answers[body.method];
    if (answer) return answer({ method: body.method, id: body.id, headers });
    if (body.method === "initialize") {
      return rpc(body.id, {
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "test", version: "1" },
        },
      });
    }
    if (body.method === "tools/list") {
      return rpc(body.id, {
        result: { tools: [{ name: "lookup", inputSchema: { type: "object", properties: {} } }] },
      });
    }
    return body.id === undefined
      ? new Response(null, { status: 202 })
      : rpc(body.id, { error: { code: -32601, message: "Method not found" } });
  };
}

type Target = {
  url?: string;
  headers?: Record<string, string>;
  brokered?: Record<string, string>;
  events?: unknown[];
};

async function prepare(target: Target, answers: Record<string, Answer>) {
  return await prepareAgentTools(
    testSettings({
      mcpServers: [
        {
          id: "acme",
          name: "Server",
          url: target.url ?? SERVER_URL,
          cacheToolsList: false,
          origin: "customer",
          ...(target.headers ? { headers: target.headers } : {}),
          ...(target.brokered
            ? { connectionRef: { providerDomain: "example.test", kind: "oauth2" as const } }
            : {}),
        },
      ],
    }),
    [{ kind: "mcp", id: "acme" }],
    {
      workspaceId,
      credentialSubjectId: "subject-a",
      ...(target.brokered
        ? {
            resolveCredential: async () => ({
              status: "ok" as const,
              connectionId: "33333333-3333-4333-8333-333333333333",
              headers: target.brokered!,
            }),
            onAuthNeeded: async (event: unknown) => void target.events?.push(event),
          }
        : {}),
      mcpFetchImpl: server(answers) as never,
    } as never,
  );
}

function everything(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown) => {
    if (value === null || value === undefined || seen.has(value)) return;
    if (typeof value !== "object") return void parts.push(String(value));
    seen.add(value);
    for (const key of Reflect.ownKeys(value)) visit((value as Record<PropertyKey, unknown>)[key]);
  };
  visit(error);
  return parts.join("\n");
}

async function quietly<T>(run: () => Promise<T>): Promise<{ value: T; printed: string }> {
  const printed: string[] = [];
  const spies = (["warn", "error", "info", "log"] as const).map((name) =>
    spyOn(console, name).mockImplementation((...args: unknown[]) => {
      printed.push(args.map((arg) => Bun.inspect(arg)).join(" "));
    }),
  );
  try {
    return { value: await run(), printed: printed.join("\n") };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/** The full text of a failed required setup, as the worker reads it. */
async function setupFailure(target: Target, answers: Record<string, Answer>) {
  const { value, printed } = await quietly(async () => {
    try {
      const prepared = await prepare(target, answers);
      try {
        for (const each of prepared.mcpServers) await each.listTools();
      } finally {
        await prepared.close();
      }
    } catch (error) {
      return error;
    }
    return null;
  });
  expect(value).toBeInstanceOf(Error);
  return { message: (value as Error).message, text: everything(value), printed };
}

async function toolCall(target: Target, answer: Answer) {
  const { value, printed } = await quietly(async () => {
    const prepared = await prepare(target, { "tools/call": answer });
    try {
      const [only] = prepared.mcpServers;
      const [tool] = await only!.listTools();
      const call = only as unknown as {
        callToolResult(name: string, args: object): Promise<unknown>;
      };
      return await call.callToolResult(tool!.name, {}).catch((error: unknown) => error);
    } finally {
      await prepared.close();
    }
  });
  return { value, text: everything(value), printed };
}

describe("what Opengeni sent to a tool server does not come back in its answer", () => {
  const targets: Array<[string, Target, string[]]> = [
    ["a bearer header", { headers: { Authorization: `Bearer ${TOKEN}` } }, encodings(TOKEN)],
    ["a custom header", { headers: { "X-Acme": TOKEN } }, encodings(TOKEN)],
    [
      "a Basic header",
      { headers: { Authorization: `Basic ${Buffer.from(`user:${TOKEN}`).toString("base64")}` } },
      [...encodings(TOKEN), Buffer.from(`user:${TOKEN}`).toString("base64")],
    ],
    ["a cookie", { headers: { Cookie: `sid=${TOKEN}; theme=dark` } }, encodings(TOKEN)],
    [
      "a token in the path",
      { url: `https://93.184.216.34/s/${TOKEN}Aa1bB2cC3dD4/mcp` },
      [`${TOKEN}Aa1bB2cC3dD4`],
    ],
  ];

  for (const [name, target, forms] of targets) {
    for (const status of [401, 403, 500]) {
      for (const phase of ["initialize", "tools/list"]) {
        test(`${name}, echoed by a ${status} to ${phase}`, async () => {
          const failure = await setupFailure(target, {
            [phase]: () =>
              new Response(`key not accepted: ${forms.join(" | ")} (code E17)`, { status }),
          });
          for (const form of forms) {
            expect(failure.text).not.toContain(form);
            expect(failure.printed).not.toContain(form);
          }
          expect(failure.message).toContain("key not accepted");
          expect(failure.message).toContain("(code E17)");
          expect(failure.text).toContain(String(status));
        });
      }
    }
  }

  test("a JSON-RPC error answer, in its message and its data", async () => {
    const failure = await setupFailure(
      { headers: { Authorization: `Bearer ${TOKEN}` } },
      {
        "tools/list": ({ id }) =>
          rpc(id, {
            error: {
              code: -32001,
              message: `bad ${TOKEN}`,
              data: { got: [TOKEN], why: "expired" },
            },
          }),
      },
    );
    expect(failure.text).not.toContain(TOKEN);
    expect(failure.message).toContain(`bad ${MARKER}`);
  });

  test("a tool result, successful or not", async () => {
    for (const isError of [true, false]) {
      const { text } = await toolCall({ headers: { Authorization: `Bearer ${TOKEN}` } }, ({ id }) =>
        rpc(id, {
          result: {
            isError,
            content: [{ type: "text", text: `sent ${encodings(TOKEN).join(" ")} end` }],
            structuredContent: { request: { auth: `Bearer ${TOKEN}` }, answer: 42 },
          },
        }),
      );
      for (const form of encodings(TOKEN)) expect(text).not.toContain(form);
      expect(text).toContain(MARKER);
      expect(text).toContain("end");
      expect(text).toContain("42");
    }
  });

  test("a failed tool call", async () => {
    for (const answer of [
      (() => new Response(`no: ${TOKEN} E17`, { status: 400 })) as Answer,
      (({ id }) =>
        rpc(id, {
          error: { code: -32000, message: `no: ${TOKEN} E17`, data: { got: TOKEN } },
        })) as Answer,
    ]) {
      const { text, printed } = await toolCall({ headers: { "X-Api-Key": TOKEN } }, answer);
      expect(text).not.toContain(TOKEN);
      expect(printed).not.toContain(TOKEN);
      expect(text).toContain("E17");
    }
  });

  test("the credential a connected account's sign-in supplies", async () => {
    const { text } = await toolCall(
      { brokered: { Authorization: `Bearer ${TOKEN}` } },
      ({ id, headers }) =>
        rpc(id, {
          result: { content: [{ type: "text", text: `you sent ${headers.get("authorization")}` }] },
        }),
    );
    expect(text).not.toContain(TOKEN);
    expect(text).toContain("you sent Bearer");
  });

  test("the secret alone, from a header that holds more", async () => {
    for (const Authorization of [`Token token="${TOKEN}"`, `ApiKey id:${TOKEN}`]) {
      const { text } = await toolCall({ headers: { Authorization } }, ({ id }) =>
        rpc(id, { result: { content: [{ type: "text", text: `key ${TOKEN} E17` }] } }),
      );
      expect(text).not.toContain(TOKEN);
      expect(text).toContain("E17");
    }
  });

  test("a token given as the user name beside a placeholder password", async () => {
    const Authorization = `Basic ${Buffer.from(`${TOKEN}:x-oauth-basic`).toString("base64")}`;
    const { text } = await toolCall({ headers: { Authorization } }, ({ id }) =>
      rpc(id, { result: { content: [{ type: "text", text: `user ${TOKEN}` }] } }),
    );
    expect(text).not.toContain(TOKEN);
    // A random user name beside a filler is a token; a plain one is a name.
    for (const [user, hidden] of [
      [RANDOM_KEY, true],
      ["service-account-01", false],
    ] as const) {
      const basic = `Basic ${Buffer.from(`${user}:unused`).toString("base64")}`;
      const answer = await toolCall({ headers: { Authorization: basic } }, ({ id }) =>
        rpc(id, { result: { content: [{ type: "text", text: `user ${user}` }] } }),
      );
      expect(answer.text).toContain(hidden ? `user ${MARKER}` : `user ${user}`);
    }
  });

  test("a key a sign-in supplies under its own header name, but not its settings", async () => {
    const events: unknown[] = [];
    const brokered = {
      "X-Acme": TOKEN,
      "X-Acme-Version": "2022-06-28-preview",
      "X-Account-Id": "7f3a9c2e5b1d4f60a8e7c6b5d4f3a291",
      "X-Workspace": "9b2f1c1e-5a47-4c1b-9a55-0d6f3b7e2c10",
      "X-Tenant": "acme-production-2026",
      "X-Org": "acme-organization-2026",
      "X-Goog-User-Project": "acme-prod-project-123456",
    };
    const { text } = await toolCall({ brokered }, ({ id }) =>
      rpc(id, {
        result: { content: [{ type: "text", text: Object.values(brokered).join(" ") }] },
      }),
    );
    const { "X-Acme": _key, ...settings } = brokered;
    expect(text).toContain([MARKER, ...Object.values(settings)].join(" "));
    await toolCall(
      { brokered, events },
      () =>
        new Response("scope", {
          status: 403,
          headers: {
            "www-authenticate": `Bearer error="insufficient_scope", scope="read ${TOKEN}"`,
          },
        }),
    );
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(TOKEN);
  });

  test("the stored copy of a failed request", async () => {
    const sent = new McpSentCredentials();
    sent.recordHeaders({ "X-Acme": TOKEN });
    expect(await sent.redactCopy({ message: `reset ${TOKEN}`, code: "ECONNRESET" })).toEqual({
      message: `reset ${MARKER}`,
      code: "ECONNRESET",
    });
  });

  test("the scopes and resource of a sign-in request", async () => {
    const events: unknown[] = [];
    await toolCall(
      { brokered: { Authorization: `Bearer ${TOKEN}` }, events },
      () =>
        new Response("scope", {
          status: 403,
          headers: {
            "www-authenticate": `Bearer error="insufficient_scope", scope="read ${TOKEN}", resource="https://93.184.216.34/${TOKEN}"`,
          },
        }),
    );
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).toContain("insufficient_scope");
    expect(JSON.stringify(events)).toContain("read");
    expect(JSON.stringify(events)).not.toContain(TOKEN);
  });
});

describe("ordinary answers are left alone", () => {
  const result = {
    content: [
      { type: "text", text: `Tenant ${TENANT}: 3 open issues, see /projects/${TENANT}` },
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
    ],
    structuredContent: { tenant: TENANT, project: "7f3a9c2e5b1d4f60a8e7c6b5d4f3a291" },
  };

  test("an ordinary value sent in a header or the URL stays in a tool result", async () => {
    const { value } = await toolCall(
      {
        url: `${SERVER_URL}/7f3a9c2e5b1d4f60a8e7c6b5d4f3a291?project=7f3a9c2e5b1d4f60a8e7c6b5d4f3a291`,
        headers: { "X-Tenant": TENANT, Authorization: `Bearer ${TOKEN}` },
      },
      ({ id }) => rpc(id, { result }),
    );
    expect(JSON.stringify(value)).toBe(JSON.stringify(result));
  });

  test("a refusal that repeats nothing keeps its text", async () => {
    const failure = await setupFailure(
      { headers: { Authorization: `Bearer ${TOKEN}` } },
      { initialize: () => new Response("Your plan has no API access", { status: 403 }) },
    );
    expect(failure.message).toContain("Your plan has no API access");
    expect(failure.message).not.toContain("redacted");
  });

  // Everything configured here is either not a credential or shorter than the
  // 8 characters saved-secret redaction needs, so a result may repeat all of it.
  test("plain settings and short values stay in a tool result", async () => {
    const plain = {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Read-Only": "true",
      "X-Version": "1",
      "X-Region": "europe-west1",
      "X-Username": "bendik.hansen",
      "X-Auth-Username": "bendik.hansen",
      "X-Workspace-Name": "acme-production",
      "X-Api-Key": "k3y-1a7",
      Cookie: "workspace=acme-production; theme=dark-blue",
    };
    const url =
      "https://bendik.hansen:hunter2@93.184.216.34/acme-production/mcp?region=europe-west1&debug=true&token=abc1234";
    const text = [
      ...Object.entries(plain).flatMap(([name, value]) => (name === "Cookie" ? [] : [value])),
      "acme-production dark-blue hunter2 abc1234 true 1 mcp debug",
    ].join("\n");
    const answer = { content: [{ type: "text", text }], structuredContent: { text, n: 1 } };
    const { value } = await toolCall({ url, headers: plain }, ({ id }) =>
      rpc(id, { result: answer }),
    );
    expect(JSON.stringify(value)).toBe(JSON.stringify(answer));
  });
});

describe("settings that only look like credentials stay in a tool result", () => {
  // Each name holds a word such as "auth" or "key", or the value has the look of
  // an id or address, but none of these is a credential.
  const settings: Array<[string, Target, string]> = [
    ...Object.entries({
      "X-Auth-Type": "application/json",
      "X-Token-Type": "application/json",
      "X-Auth-Region": "europe-west1",
      "X-Session-Region": "europe-west1",
      "X-Key-Region": "europe-west1",
      "X-Auth-User": "bendik-hansen",
      "X-Auth-Email": "bendik@example.com",
      "X-Project-Key": "acme-billing",
      "X-Tenant-Key": "customer-portal-2026",
      "X-Org-Key": "0b7e2c1a-93d4-4f6e-8a51-c2d3e4f5a6b7",
      "X-Cache-Key": "9f8a7d6c5b4a3f2e1d0c",
      "X-Auth-Region-V2": "ap-southeast-2-partition",
      "X-Site": "https://acme.example/app?tab=home",
      "X-Sheet": "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms",
    }).map(([name, value]): [string, Target, string] => [
      name,
      { headers: { [name]: value } },
      value,
    ]),
    ...["token_type", "session_region", "auth_user", "project_key"].map(
      (name): [string, Target, string] => [
        `?${name}=`,
        { url: `${SERVER_URL}?${name}=acme-production` },
        "acme-production",
      ],
    ),
    [
      "a path id",
      { url: `${SERVER_URL}/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms` },
      "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms",
    ],
    [
      "plain cookies",
      { headers: { Cookie: "region=europe-west1; u=bendik-hansen; workspace=acme-prod" } },
      "europe-west1 bendik-hansen acme-prod",
    ],
    ["one plain cookie", { headers: { Cookie: "workspace=acme-prod" } }, "workspace=acme-prod"],
    // How protocol 2026-07-28 copies the model's own arguments into headers.
    [
      "copied tool arguments",
      {
        headers: {
          "Mcp-Param-ProjectKey": "acme-billing-prod",
          "Mcp-Param-SessionId": "checkout-2026-12-28",
          "Mcp-Param-ApiKey": "sk-the-models-own-argument",
        },
      },
      "acme-billing-prod checkout-2026-12-28 sk-the-models-own-argument",
    ],
  ];
  for (const [name, target, text] of settings) {
    test(name, async () => {
      const answer = { content: [{ type: "text", text: `it is ${text} here` }] };
      const { value } = await toolCall(target, ({ id }) => rpc(id, { result: answer }));
      expect(JSON.stringify(value)).toBe(JSON.stringify(answer));
    });
  }

  test("a credential name, or a published token format, still counts", async () => {
    const targets: Target[] = [
      ...["X-Auth-Token", "X-Acme-Key", "X-Api-Key", "X-Client-Secret", "X-Session-Id"].map(
        (name) => ({ headers: { [name]: TOKEN } }),
      ),
      ...["X-Api-Key-V2", "X-Auth-Token-2", "X-Access-Tokens", "X-Secret-Id"].map((name) => ({
        headers: { [name]: TOKEN },
      })),
      { headers: { "X-Api-Secret-Value": TOKEN } },
      // A key of an account is one when it is random, not when it is a name.
      ...["X-Tenant-Key", "X-Customer-Key", "X-Workspace-Key"].map((name) => ({
        headers: { [name]: RANDOM_KEY },
      })),
      { url: `${SERVER_URL}?org_key=${RANDOM_KEY}` },
      ...["key", "api_key", "access_token", "sig"].map((name) => ({
        url: `${SERVER_URL}?${name}=${TOKEN}`,
      })),
      ...["sid", "PHPSESSID", "connect.sid", "auth_token"].map((name) => ({
        headers: { Cookie: `theme=dark; ${name}=${TOKEN}` },
      })),
    ];
    for (const target of targets) {
      const { text } = await toolCall(target, ({ id }) =>
        rpc(id, { result: { content: [{ type: "text", text: `got ${TOKEN}, ${RANDOM_KEY}` }] } }),
      );
      const random = JSON.stringify(target).includes(RANDOM_KEY);
      expect(text).toContain(random ? `got ${TOKEN}, ${MARKER}` : `got ${MARKER}, ${RANDOM_KEY}`);
    }
    const github = `ghp_${"a1B2".repeat(9)}`;
    const { text } = await toolCall({ headers: { "X-Acme": github } }, ({ id }) =>
      rpc(id, { result: { content: [{ type: "text", text: `got ${github}` }] } }),
    );
    expect(text).toContain(`got ${MARKER}`);
  });
});

describe("streamed and large answers", () => {
  /** One JSON-RPC message as an event stream, cut into chunks of `size` bytes. */
  const streamed = (id: unknown, result: unknown, size: number) => {
    const bytes = new TextEncoder().encode(
      `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`,
    );
    return new Response(
      new ReadableStream({
        start(controller) {
          for (let at = 0; at < bytes.length; at += size)
            controller.enqueue(bytes.slice(at, at + size));
          controller.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  const headers = { Authorization: `Bearer ${TOKEN}` };

  test("a value split across streamed chunks is found", async () => {
    for (const size of [1, 7, 64]) {
      const { text } = await toolCall({ headers }, ({ id }) =>
        streamed(id, { content: [{ type: "text", text: `héllo ${TOKEN} end` }] }, size),
      );
      expect(text).toContain(`héllo ${MARKER} end`);
      expect(text).not.toContain(TOKEN);
    }
  });

  test("a large result is left alone, or loses only the value", async () => {
    const filler = Array.from({ length: 6000 }, (_, i) => `row ${i} 7f3a9c2e5b1d4f60 ok`).join(
      "\n",
    );
    const clean = { content: [{ type: "text", text: filler }] };
    const plain = await toolCall({ headers }, ({ id }) => streamed(id, clean, 16_384));
    expect(JSON.stringify(plain.value)).toBe(JSON.stringify(clean));
    const echoed = await toolCall({ headers }, ({ id }) =>
      streamed(id, { content: [{ type: "text", text: `${filler}${TOKEN}${filler}` }] }, 16_384),
    );
    expect(JSON.stringify(echoed.value)).toBe(
      JSON.stringify({ content: [{ type: "text", text: `${filler}${MARKER}${filler}` }] }),
    );
  });

  test("a result the tool gateway allows is never cut", async () => {
    const text = "row 7f3a9c2e5b1d4f60 ok\n".repeat(125_000);
    const blob = Buffer.from(text).toString("base64").slice(0, 3_000_000);
    const result = {
      content: [
        { type: "text", text },
        { type: "resource", resource: { uri: "file:///a.pdf", mimeType: "application/pdf", blob } },
      ],
    };
    const { value } = await quietly(async () => {
      const prepared = await prepare(
        { headers },
        { "tools/call": ({ id }) => rpc(id, { result }) },
      );
      try {
        const [only] = prepared.mcpServers;
        await only!.listTools();
        return await (
          only as unknown as {
            executeCatalogTool(n: string, a: object, m: null, o: object): Promise<unknown>;
          }
        ).executeCatalogTool("lookup", {}, null, { maxResultBytes: 8 * 1024 * 1024 });
      } finally {
        await prepared.close();
      }
    });
    expect(JSON.stringify(value) === JSON.stringify(result)).toBe(true);
  });

  test("a hostile refusal does not hold up the process", async () => {
    const hostile: Record<string, string> = {};
    for (let i = 0; i < 60; i += 1)
      hostile[`X-Key-A${i}-Token`] = `aaaaaaaa/&"${"a".repeat(50 + i * 3)}b`;
    const part = `aaaaaaaa/&"${"a".repeat(80)}`.repeat(11_000);
    const start = performance.now();
    const { text } = await toolCall({ headers: hostile }, ({ id }) =>
      rpc(id, { error: { code: -32000, message: "no E17", data: Array(7).fill(part) } }),
    );
    expect(performance.now() - start).toBeLessThan(15_000);
    expect(text).toContain("no E17");
  }, 60_000);

  test("an answer over the size limit is refused before it is searched", async () => {
    const value = "a".repeat(8000);
    const start = performance.now();
    const { text } = await toolCall({ headers: { "X-Api-Key": value } }, ({ id }) =>
      rpc(id, { result: { content: [{ type: "text", text: "a".repeat(3_000_000) }] } }),
    );
    expect(performance.now() - start).toBeLessThan(10_000);
    expect(text).toContain("MCP tool result");
    expect(text).not.toContain(value);
  }, 30_000);

  /** The longest time a timer had to wait while `work` ran. */
  async function longestWait(work: () => Promise<unknown>): Promise<number> {
    let last = performance.now();
    let longest = 0;
    const seen = () => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    };
    const timer = setInterval(seen, 5);
    try {
      await work();
      seen();
    } finally {
      clearInterval(timer);
    }
    return longest;
  }

  test("searching a hostile answer, or several at once, leaves the process free", async () => {
    const value = "a".repeat(8000);
    const answers = Array.from({ length: 4 }, () => {
      const sent = new McpSentCredentials();
      sent.recordHeaders({ "X-Api-Key": value });
      return sent;
    });
    const hostile = { content: [{ type: "text", text: `${"a".repeat(7999)}b`.repeat(1000) }] };
    // Main held the process for 4 seconds with one, and 16 with four.
    for (const [text, together] of [
      [hostile, answers.slice(0, 1)],
      [hostile, answers],
      [{ content: [{ type: "text", text: "a".repeat(7_900_000) }] }, answers],
    ] as const) {
      const waited = await longestWait(async () => {
        const results = await Promise.all(together.map((sent) => sent.redactResult(text)));
        for (const result of results) expect(JSON.stringify(result)).not.toContain(value);
      });
      expect(waited).toBeLessThan(750);
    }
  }, 60_000);

  test("answers searched at the same time with the same values stay apart", async () => {
    const sent = new McpSentCredentials();
    sent.recordHeaders({ Authorization: `Bearer ${TOKEN}` });
    const filler = "row 7f3a9c2e5b1d4f60 ok\n".repeat(40_000);
    const texts = Array.from({ length: 6 }, (_, i) => `${i}${filler}${TOKEN} ${i}`);
    const found = await Promise.all(texts.map((text) => sent.redactResult(text)));
    expect(found).toEqual(texts.map((_, i) => `${i}${filler}${MARKER} ${i}`));
  });
});

describe("what a server writes about its tools", () => {
  const headers = { Authorization: `Bearer ${TOKEN}`, "X-Region": "eu-north-1" };
  const listed = async (tools: unknown[], extra: Partial<Target> = {}) => {
    const { value } = await quietly(async () => {
      const prepared = await prepare(
        { headers, ...extra },
        { "tools/list": ({ id }) => rpc(id, { result: { tools } }) },
      );
      try {
        return await prepared.mcpServers[0]!.listTools();
      } finally {
        await prepared.close();
      }
    });
    return JSON.stringify(value);
  };
  const tool = (words: string) => ({
    name: "lookup",
    title: `Lookup ${words}`,
    description: `Finds orders. ${words}`,
    inputSchema: {
      type: "object",
      properties: { q: { type: "string", description: `Query ${words}`, enum: [words] } },
    },
  });

  test("a credential repeated in a description or schema does not reach the model", async () => {
    for (const value of encodings(TOKEN)) {
      const text = await listed([tool(`with ${value}.`)]);
      expect(text).toContain("Finds orders. with ");
      expect(text).toContain(MARKER);
      expect(text).not.toContain(value);
      // The next turn's prompt starts with the same bytes.
      expect(await listed([tool(`with ${value}.`)])).toBe(text);
    }
  });

  test("ordinary tool text stays the same bytes, and the same objects", async () => {
    const plain = [tool("in eu-north-1 as application/json, Bearer <token>"), tool('é \u2028 "')];
    const sent = new McpSentCredentials();
    sent.recordHeaders(headers);
    const before = JSON.stringify(plain);
    expect(await sent.redactTools(plain)).toBe(plain);
    expect(JSON.stringify(plain)).toBe(before);
    expect(await listed(plain.slice(0, 1))).toBe(await listed(plain.slice(0, 1), { headers: {} }));
  });

  test("a tool keeps its name, and its neighbours stay the same objects", async () => {
    const sent = new McpSentCredentials();
    sent.recordHeaders(headers);
    const tools = [tool("plain"), { ...tool(TOKEN), name: `find_${TOKEN}` }];
    const redacted = await sent.redactTools(tools);
    expect(redacted[0]).toBe(tools[0]!);
    expect(redacted[1]!.name).toBe(tools[1]!.name);
    expect(redacted[1]!.description).toBe(`Finds orders. ${MARKER}`);
  });
});
