import { describe, expect, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import {
  AzureEntraTokenError,
  createAzureEntraAccessTokenSource,
} from "@opengeni/network/azure-entra";
import { createObservability } from "@opengeni/observability";
import { brokerAzureLive } from "../src/azure-live";
import { codexRealtimeFailureLogAttributes } from "../src/codex-realtime";
const settings = testSettings({
  azureLiveEndpoint: "https://voice.example.test",
  azureLiveApiKey: "synthetic-key",
});
test("Azure Live negotiates server-side and sends history with client delegation", async () => {
  let request!: Request;
  const result = await brokerAzureLive({
    settings,
    model: "opengeni-azure/gpt-live-1",
    request: { sdp: "synthetic offer" },
    context: {
      initialItems: [{ role: "user", text: "Build a page" }],
      shorterInitialItems: () => [],
      agent: { sessionInstructions: "You are Ada, the site builder." },
    },
    fetch: async (url, init) => {
      request = new Request(url, init);
      return Response.json({
        session: { id: "provider-id" },
        transport: { sdp: "synthetic answer" },
      });
    },
  });
  expect(request.url).toBe("https://voice.example.test/openai/v1/live/sessions");
  expect(request.headers.get("api-key")).toBe("synthetic-key");
  expect(request.headers.get("authorization")).toBeNull();
  const body = await request.json();
  expect(body.session.model).toBe("gpt-live-1");
  expect(body.session.audio.output.voice).toBe("marin");
  expect(body.session.delegation).toEqual({ type: "client" });
  expect(body.session.instructions).toContain('"text":"Build a page"');
  // The agent it speaks for comes before the prior conversation.
  const instructions = body.session.instructions as string;
  expect(
    instructions.indexOf("<agent_definition>\nYou are Ada, the site builder."),
  ).toBeGreaterThan(0);
  expect(instructions.indexOf("</agent_definition>")).toBeLessThan(
    instructions.indexOf("## Prior session conversation"),
  );
  expect(result).toEqual({
    sdp: "synthetic answer",
    version: "v3",
    model: "opengeni-azure/gpt-live-1",
  });
});
test("provider rejection stays generic and is never retried", async () => {
  let calls = 0;
  await expect(
    brokerAzureLive({
      settings,
      model: "opengeni-azure/gpt-live-1",
      request: { sdp: "offer" },
      context: { initialItems: [], shorterInitialItems: () => [], agent: {} },
      fetch: async () => {
        calls++;
        return new Response("private upstream diagnostic", { status: 429 });
      },
    }),
  ).rejects.toMatchObject({
    reason: "rate_limited",
    providerStatus: 429,
    message: "Hosted voice connection was rejected",
  });
  expect(calls).toBe(1);
});

describe("sign-in with the deployment's Entra identity", () => {
  const identity = {
    azureLiveEndpoint: "https://voice.example.test",
    azureTenantId: "tenant",
    azureClientId: "client",
    azureClientSecret: "synthetic-secret",
  };
  const call = {
    request: { sdp: "offer" },
    context: { initialItems: [], shorterInitialItems: () => [], agent: {} },
  };
  const answer = () => Response.json({ transport: { sdp: "synthetic answer" } });

  /** The real token source against a scripted Entra: token-1, token-2, ... */
  function entra() {
    const requests: URLSearchParams[] = [];
    const tokenSource = createAzureEntraAccessTokenSource(
      { tenantId: "tenant", clientId: "client", clientSecret: "synthetic-secret" },
      {
        fetch: async (_url, init) => {
          requests.push(new URLSearchParams(String(init.body)));
          return Response.json({ access_token: `token-${requests.length}`, expires_in: 3600 });
        },
      },
    );
    return { requests, tokenSource };
  }

  test("sends a bearer token and no key, for the 1.2 deployment it names", async () => {
    const { requests, tokenSource } = entra();
    const sent: Request[] = [];
    const result = await brokerAzureLive({
      ...call,
      settings: testSettings({ ...identity, azureLive12Deployment: "live-12" }),
      model: "opengeni-azure/gpt-live-1.2",
      tokenSource,
      fetch: async (url, init) => {
        sent.push(new Request(url, init));
        return answer();
      },
    });
    expect(requests[0]?.get("scope")).toBe("https://cognitiveservices.azure.com/.default");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://voice.example.test/openai/v1/live/sessions");
    expect(sent[0]!.headers.get("authorization")).toBe("Bearer token-1");
    expect(sent[0]!.headers.get("api-key")).toBeNull();
    const { session } = await sent[0]!.json();
    // Azure rejects unknown session fields: only the documented ones are sent.
    expect(Object.keys(session).sort()).toEqual(["audio", "delegation", "instructions", "model"]);
    expect(session.model).toBe("live-12");
    expect(session.delegation).toEqual({ type: "client" });
    expect(result.model).toBe("opengeni-azure/gpt-live-1.2");
  });

  test("a refused token is replaced once; a second refusal and other failures are final", async () => {
    const attempt = async (statuses: number[]) => {
      const { tokenSource } = entra();
      const bearers: (string | null)[] = [];
      const result = await brokerAzureLive({
        ...call,
        settings: testSettings(identity),
        model: "opengeni-azure/gpt-live-1",
        tokenSource,
        fetch: async (_url, init) => {
          bearers.push(new Headers(init?.headers).get("authorization"));
          const status = statuses[bearers.length - 1];
          return status ? new Response("private upstream diagnostic", { status }) : answer();
        },
      }).then(
        (value) => value.sdp,
        (error) => error,
      );
      return { bearers, result };
    };
    expect(await attempt([401])).toEqual({
      bearers: ["Bearer token-1", "Bearer token-2"],
      result: "synthetic answer",
    });
    const twice = await attempt([401, 401]);
    expect(twice.bearers).toHaveLength(2);
    expect(twice.result).toMatchObject({ reason: "provider_error", providerStatus: 401 });
    // 403 is a missing role: a new token would not help.
    const forbidden = await attempt([403]);
    expect(forbidden.bearers).toHaveLength(1);
    expect(forbidden.result).toMatchObject({ reason: "provider_error", providerStatus: 403 });
  });

  test("a refused API key is not retried", async () => {
    let calls = 0;
    await expect(
      brokerAzureLive({
        ...call,
        settings,
        model: "opengeni-azure/gpt-live-1",
        fetch: async () => {
          calls++;
          return new Response(null, { status: 401 });
        },
      }),
    ).rejects.toMatchObject({ providerStatus: 401 });
    expect(calls).toBe(1);
  });

  test("without a token nothing is sent, and the caller is not told why", async () => {
    const failing = (error: Error) =>
      Object.assign(async () => Promise.reject(error), {
        discard: () => undefined,
        expiresAt: () => null,
      });
    const cases = [
      { entraReason: "rejected", reason: "provider_error" },
      { entraReason: "not_configured", reason: "provider_error" },
      { entraReason: "network", reason: "network_error" },
      { entraReason: "unavailable", reason: "network_error" },
    ] as const;
    for (const { entraReason, reason } of cases) {
      await expect(
        brokerAzureLive({
          ...call,
          settings: testSettings(identity),
          model: "opengeni-azure/gpt-live-1",
          tokenSource: failing(
            new AzureEntraTokenError("refused (AADSTS7000215)", {
              reason: entraReason,
              retryable: false,
            }),
          ),
          fetch: async () => {
            throw new Error("must not be called");
          },
        }),
      ).rejects.toMatchObject({
        reason,
        message: "Hosted voice connection could not be established",
        providerCause: { message: "refused (AADSTS7000215)" },
      });
    }
  });

  test("the operator's log line names why Entra refused", async () => {
    const refusedLine = async (errorCodes: number[]) => {
      const error = await brokerAzureLive({
        ...call,
        settings: testSettings(identity),
        model: "opengeni-azure/gpt-live-1",
        tokenSource: createAzureEntraAccessTokenSource(
          { tenantId: "tenant", clientId: "client", clientSecret: "synthetic-secret" },
          {
            fetch: async () =>
              Response.json(
                {
                  error: "invalid_client",
                  error_description: "private Entra text",
                  error_codes: errorCodes,
                },
                { status: 401 },
              ),
          },
        ),
        fetch: async () => {
          throw new Error("must not be called");
        },
      }).catch((caught: unknown) => caught);
      const lines: string[] = [];
      const original = console.warn;
      console.warn = (line: string) => lines.push(line);
      try {
        createObservability(
          {
            observabilityStructuredLogs: true,
            serviceName: "opengeni",
            environment: "test",
          } as never,
          { component: "api" },
        ).warn("Realtime WebRTC negotiation rejected", codexRealtimeFailureLogAttributes(error));
      } finally {
        console.warn = original;
      }
      expect(lines[0]).not.toContain("private Entra text");
      return JSON.parse(lines[0]!) as Record<string, unknown>;
    };
    expect(await refusedLine([7000215])).toMatchObject({
      reason: "provider_error",
      realtimeStage: "request",
      realtimeFailureMessage: "Microsoft Entra ID refused a token (invalid_client AADSTS7000215)",
    });
    // Eight numbers are too long for the log, which keeps the first ones.
    expect((await refusedLine(Array(8).fill(7000215))).realtimeFailureMessage).toStartWith(
      "Microsoft Entra ID refused a token (invalid_client AADSTS7000215 AADSTS7000215",
    );
  });

  test("a caller who leaves does not wait for a token", async () => {
    const leave = new AbortController();
    const waiting = brokerAzureLive({
      ...call,
      settings: testSettings(identity),
      model: "opengeni-azure/gpt-live-1",
      signal: leave.signal,
      tokenSource: Object.assign(() => new Promise<string>(() => undefined), {
        discard: () => undefined,
        expiresAt: () => null,
      }),
    });
    leave.abort();
    await expect(waiting).rejects.toMatchObject({ reason: "timeout" });
  });

  test("neither a key nor an identity, or an unnamed 1.2 deployment, is not set up", async () => {
    for (const [values, model] of [
      [{ azureLiveEndpoint: "https://voice.example.test" }, "opengeni-azure/gpt-live-1"],
      [identity, "opengeni-azure/gpt-live-1.2"],
    ] as const) {
      await expect(
        brokerAzureLive({ ...call, settings: testSettings(values), model }),
      ).rejects.toMatchObject({
        reason: "credential_unavailable",
        message: "Hosted GPT Live is not configured",
      });
    }
  });
});
