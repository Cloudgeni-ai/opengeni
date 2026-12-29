import { describe, expect, spyOn, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import { prepareAgentTools } from "../src/index";

// A tool server's answer is stored and shown (a failed turn's payload, a tool
// result, an auth-needed card). Whatever Opengeni itself sent to that server
// must not come back that way, while the server's own words stay readable.

const workspaceId = "22222222-2222-4222-8222-222222222222";
const TOKEN = "planted-Token-8f3kQ2zR7v";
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
});
