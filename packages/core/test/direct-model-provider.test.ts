import { expect, test } from "bun:test";
import { COMPATIBLE_MODEL_NO_API_KEY } from "@opengeni/contracts";
import { DestinationPolicyError, LocalhostRerouteUnreachableError } from "@opengeni/network";
import {
  COMPATIBLE_MODEL_PRIVATE_URL_REFUSAL,
  compatibleModelBaseUrlRefusal,
  discoverCompatibleModelReasoning,
  verifyDirectModelAccess,
} from "../src/domain/direct-model-provider";

test("a compatible model's reasoning levels are read from its /models entry, then the listing", async () => {
  const entry = {
    id: "acme/thinker",
    object: "model",
    supported_reasoning_efforts: ["none", "low", "high", "max", "ultra"],
    reasoning_effort: "high",
  };
  const requested: string[] = [];
  const single = (async (url: string, init: RequestInit) => {
    requested.push(url);
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer private-test-key");
    return Response.json(entry);
  }) as typeof fetch;
  const input = { baseUrl: "https://inference.example.com/v1", model: "acme/thinker" };
  // "ultra" has no Opengeni name and is skipped; the endpoint's default is kept.
  expect(await discoverCompatibleModelReasoning(input, "private-test-key", single)).toEqual({
    efforts: ["none", "low", "high", "max"],
    defaultEffort: "high",
  });
  expect(requested).toEqual(["https://inference.example.com/v1/models/acme/thinker"]);

  // No single-model route: the full listing is read instead.
  const listing = (async (url: string) =>
    url.endsWith("/models")
      ? Response.json({
          data: [
            { id: "acme/other", supported_reasoning_efforts: ["max"] },
            { id: "acme/thinker", reasoning_efforts: ["low", "medium", "high"] },
          ],
        })
      : new Response("not found", { status: 404 })) as typeof fetch;
  expect(await discoverCompatibleModelReasoning(input, "private-test-key", listing)).toEqual({
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
  });

  // Anything else is best effort: no levels, never an error.
  const silent = (async () => Response.json({ id: "acme/thinker" })) as typeof fetch;
  expect(await discoverCompatibleModelReasoning(input, "private-test-key", silent)).toBeNull();
  const broken = (async () => {
    throw new TypeError("network down");
  }) as typeof fetch;
  expect(await discoverCompatibleModelReasoning(input, "private-test-key", broken)).toBeNull();
  const garbage = (async () => new Response("<html>")) as typeof fetch;
  expect(await discoverCompatibleModelReasoning(input, "private-test-key", garbage)).toBeNull();
});

test("connection checks use the exact official route, with redirects and response storage disabled", async () => {
  for (const provider of ["openai", "azure_openai"] as const) {
    let requestedUrl = "";
    let request: RequestInit = {};
    const transport = (async (url: string, init: RequestInit) => {
      requestedUrl = url;
      request = init;
      return Response.json({ status: "completed" });
    }) as typeof fetch;
    await verifyDirectModelAccess(
      {
        provider,
        model: "my-model",
        ...(provider === "azure_openai" ? { endpoint: "https://customer.openai.azure.com" } : {}),
      },
      "private-test-key",
      transport,
    );
    expect(requestedUrl).toBe(
      provider === "openai"
        ? "https://api.openai.com/v1/responses"
        : "https://customer.openai.azure.com/openai/v1/responses",
    );
    expect(request.redirect).toBe("error");
    expect(JSON.parse(request.body as string)).toEqual({
      model: "my-model",
      input: "Reply OK.",
      max_output_tokens: 32,
      store: false,
    });
    const headers = new Headers(request.headers);
    expect(headers.get(provider === "openai" ? "authorization" : "api-key")).toBe(
      provider === "openai" ? "Bearer private-test-key" : "private-test-key",
    );
  }
});

test("provider errors have actionable messages and never reflect upstream secrets", async () => {
  for (const [status, message] of [
    [401, "API key"],
    [403, "permissions"],
    [404, "deployment"],
    [400, "deployment"],
    [429, "quota"],
    [500, "Try again"],
  ] as const) {
    const transport = (async () =>
      Response.json({ error: { message: "private-test-key" } }, { status })) as typeof fetch;
    try {
      await verifyDirectModelAccess(
        {
          provider: "azure_openai",
          model: "deployment",
          endpoint: "https://customer.openai.azure.com",
        },
        "private-test-key",
        transport,
      );
      throw new Error("Expected connection rejection");
    } catch (error) {
      expect((error as Error).message).toContain(message);
      expect((error as Error).message).not.toContain("private-test-key");
    }
  }
});

test("invalid routes never dispatch and network errors are safe to display", async () => {
  let calls = 0;
  const transport = (async () => {
    calls++;
    throw new Error("private-test-key");
  }) as typeof fetch;
  await expect(
    verifyDirectModelAccess(
      { provider: "azure_openai", model: "deployment", endpoint: "https://evil.test" },
      "private-test-key",
      transport,
    ),
  ).rejects.toThrow();
  expect(calls).toBe(0);
  await expect(
    verifyDirectModelAccess({ provider: "openai", model: "model" }, "private-test-key", transport),
  ).rejects.toThrow("couldn’t reach");
  expect(calls).toBe(1);
});

test("an OpenAI-compatible endpoint is checked with one short Chat Completions or Responses call", async () => {
  for (const api of [undefined, "chat", "responses"] as const) {
    let requestedUrl = "";
    let request: RequestInit = {};
    const transport = (async (url: string, init: RequestInit) => {
      requestedUrl = url;
      request = init;
      return Response.json(
        api === "responses"
          ? { output: [{ type: "message", content: [] }] }
          : { choices: [{ message: { role: "assistant", content: "OK" } }] },
      );
    }) as typeof fetch;
    await verifyDirectModelAccess(
      {
        provider: "openai_compatible",
        baseUrl: "https://api.example.com/v1",
        model: "org/model:tag",
        ...(api ? { api } : {}),
      },
      "private-test-key",
      transport,
    );
    expect(requestedUrl).toBe(
      api === "responses"
        ? "https://api.example.com/v1/responses"
        : "https://api.example.com/v1/chat/completions",
    );
    expect(request.redirect).toBe("error");
    expect(new Headers(request.headers).get("authorization")).toBe("Bearer private-test-key");
    expect(JSON.parse(request.body as string)).toEqual(
      api === "responses"
        ? { model: "org/model:tag", input: "Reply OK.", max_output_tokens: 32 }
        : {
            model: "org/model:tag",
            messages: [{ role: "user", content: "Reply OK." }],
            max_tokens: 32,
            stream: false,
          },
    );
  }
});

test("OpenAI-compatible check failures are actionable and never reflect the endpoint's reply", async () => {
  const config = {
    provider: "openai_compatible" as const,
    baseUrl: "https://api.example.com/v1",
    model: "model",
  };
  for (const [status, message] of [
    [401, "API key"],
    [404, "base URL"],
    [400, "model ID exactly"],
    [429, "quota"],
    [500, "Try again"],
  ] as const) {
    const transport = (async () =>
      Response.json({ error: { message: "private-test-key" } }, { status })) as typeof fetch;
    const error = await verifyDirectModelAccess(config, "private-test-key", transport).catch(
      (caught: unknown) => caught as Error,
    );
    expect(error?.message).toContain(message);
    expect(error?.message).not.toContain("private-test-key");
  }
  // A success status without a chat reply is not a working endpoint.
  const html = (async () => new Response("<html>private-test-key</html>")) as typeof fetch;
  await expect(verifyDirectModelAccess(config, "private-test-key", html)).rejects.toThrow(
    "couldn’t complete",
  );
  const refused = (async () => {
    throw new Error("Model endpoint may not target a private or special-use network address");
  }) as typeof fetch;
  const unreachable = await verifyDirectModelAccess(config, "private-test-key", refused).catch(
    (caught: unknown) => caught as Error & { status?: number },
  );
  expect(unreachable?.message).toContain("couldn’t reach your endpoint");
  // Shown to the person as is: the API replaces every 502 with a generic outage message.
  expect(unreachable?.status).toBe(422);
  // A public name that the pinned transport finds private gets the cloud explanation.
  const pinned = (async () => {
    throw new DestinationPolicyError("private_or_special_use", "Model endpoint may not target");
  }) as typeof fetch;
  await expect(verifyDirectModelAccess(config, "private-test-key", pinned)).rejects.toThrow(
    COMPATIBLE_MODEL_PRIVATE_URL_REFUSAL,
  );
});

test("an endpoint without a key is checked and read with no Authorization header", async () => {
  const seen: (string | null)[] = [];
  const transport = (async (url: string, init: RequestInit) => {
    seen.push(new Headers(init.headers).get("authorization"));
    return String(url).endsWith("/chat/completions")
      ? Response.json({ choices: [{ message: { content: "OK" } }] })
      : Response.json({ data: [] });
  }) as typeof fetch;
  const config = {
    provider: "openai_compatible" as const,
    baseUrl: "http://localhost:11434/v1",
    model: "llama3.2",
  };
  await verifyDirectModelAccess(config, COMPATIBLE_MODEL_NO_API_KEY, transport);
  await discoverCompatibleModelReasoning(config, COMPATIBLE_MODEL_NO_API_KEY, transport);
  expect(seen.length).toBeGreaterThan(1);
  expect(seen.every((header) => header === null)).toBe(true);
  // An endpoint that does want a key says so instead of blaming a key that was never sent.
  const locked = (async () => new Response(null, { status: 401 })) as typeof fetch;
  await expect(
    verifyDirectModelAccess(config, COMPATIBLE_MODEL_NO_API_KEY, locked),
  ).rejects.toThrow("asks for an API key");
});

test("hosted deployments accept only public HTTPS base URLs; self-host also accepts local ones", () => {
  const cloud = { environment: "production", integrationsAllowPrivateNetworkTargets: false };
  const selfHost = { environment: "production", integrationsAllowPrivateNetworkTargets: true };
  // The single-machine profile allows private addresses for model endpoints only.
  const singleNode = {
    ...cloud,
    environment: "single-node",
    modelEndpointsAllowPrivateNetworkTargets: true,
  };
  for (const url of [
    "http://localhost:11434/v1",
    "https://localhost/v1",
    "http://127.0.0.1:1234/v1",
    "https://10.0.0.8/v1",
    "http://192.168.1.20:11434/v1",
    "https://[::1]/v1",
    "https://models.local/v1",
    "https://llm.cluster.internal/v1",
    "https://ollama/v1",
    "https://app.localhost/v1",
    // Deliberately stricter than before: a trailing dot doesn't hide a private name.
    "https://localhost./v1",
    "https://a.local./v1",
  ]) {
    expect(compatibleModelBaseUrlRefusal(url, cloud)).toBe(COMPATIBLE_MODEL_PRIVATE_URL_REFUSAL);
    expect(compatibleModelBaseUrlRefusal(url, selfHost)).toBeNull();
    expect(compatibleModelBaseUrlRefusal(url, singleNode)).toBeNull();
  }
  for (const url of ["http://api.example.com/v1", "https://8.8.8.8/v1"]) {
    expect(compatibleModelBaseUrlRefusal(url, cloud)).toContain("public HTTPS base URL");
    expect(compatibleModelBaseUrlRefusal(url, selfHost)).toBeNull();
  }
  expect(compatibleModelBaseUrlRefusal("https://api.example.com/v1", cloud)).toBeNull();
  // An operator-approved private host is accepted over https only, and never
  // as an IP literal, a single-label or a .local/.internal/.localhost name.
  const approved = {
    ...cloud,
    integrationsPrivateNetworkAllowedHosts: [
      "ollama.lan:11434",
      "10.0.0.5:443",
      "ollama.internal:443",
      "metadata:443",
    ],
  };
  expect(compatibleModelBaseUrlRefusal("https://ollama.lan:11434/v1", approved)).toBeNull();
  expect(compatibleModelBaseUrlRefusal("http://ollama.lan:11434/v1", approved)).toContain(
    "public HTTPS base URL",
  );
  for (const url of ["https://10.0.0.5/v1", "https://ollama.internal/v1", "https://metadata/v1"]) {
    expect(compatibleModelBaseUrlRefusal(url, approved)).toBe(COMPATIBLE_MODEL_PRIVATE_URL_REFUSAL);
  }
  expect(compatibleModelBaseUrlRefusal("http://localhost:11434/v1", approved)).toBe(
    COMPATIBLE_MODEL_PRIVATE_URL_REFUSAL,
  );
  expect(COMPATIBLE_MODEL_PRIVATE_URL_REFUSAL).toContain("localhost and private addresses");
});

test("a container that finds nothing at localhost on the computer says how to fix it", async () => {
  const transport = (async () => {
    throw new LocalhostRerouteUnreachableError("10.0.0.7", "11434");
  }) as unknown as typeof fetch;
  const error = await verifyDirectModelAccess(
    { provider: "openai_compatible", model: "qwen2.5", baseUrl: "http://localhost:11434/v1" },
    COMPATIBLE_MODEL_NO_API_KEY,
    transport,
  ).catch((caught: unknown) => caught);
  expect(error).toMatchObject({ status: 422 });
  expect((error as Error).message).toContain("at 10.0.0.7, but nothing answered on port 11434");
  expect((error as Error).message).toContain("is running");
  expect((error as Error).message).toContain("OLLAMA_HOST=0.0.0.0");
});

test("a container that can't find the computer at all says how to reach it", async () => {
  const transport = (async () => {
    throw new LocalhostRerouteUnreachableError("host.docker.internal", "11434", {
      hostFound: false,
    });
  }) as unknown as typeof fetch;
  const error = await verifyDirectModelAccess(
    { provider: "openai_compatible", model: "qwen2.5", baseUrl: "http://localhost:11434/v1" },
    COMPATIBLE_MODEL_NO_API_KEY,
    transport,
  ).catch((caught: unknown) => caught);
  expect(error).toMatchObject({ status: 422 });
  expect((error as Error).message).toContain("host.docker.internal:host-gateway");
  expect((error as Error).message).toContain("LAN address");
});

test("a compatible endpoint's named refusal reason is shown, and its reply text never is", async () => {
  const config = {
    provider: "openai_compatible" as const,
    baseUrl: "https://api.example.com/v1",
    model: "deepseek-v4.1-flash",
  };
  const status = async (response: Response) =>
    await verifyDirectModelAccess(config, "private-test-key", (async () => response) as typeof fetch)
      .then(() => "")
      .catch((caught: unknown) => (caught as Error).message);

  // The refusal this exists for: the provider names a missing header as a
  // machine-readable type, which is the only part of its reply worth quoting.
  const named = await status(
    Response.json(
      {
        type: "error",
        error: { type: "MissingSessionID", message: "Request is missing x-opencode-session" },
      },
      { status: 400 },
    ),
  );
  expect(named).toContain("(MissingSessionID)");
  expect(named).toContain("model ID exactly");
  // The provider's prose is not reflected, the same as any other reply text.
  expect(named).not.toContain("x-opencode-session");

  // error.code is the fallback when the provider names no type.
  expect(await status(Response.json({ error: { code: "model_not_found" } }, { status: 404 }))).toContain(
    "(model_not_found)",
  );

  // A reason that is prose (and here carries the key) is not a reason we quote.
  const prose = await status(
    Response.json({ error: { type: "private-test-key is not allowed" } }, { status: 400 }),
  );
  expect(prose).not.toContain("private-test-key");
  expect(prose).not.toContain("(");

  // A non-JSON refusal is survived with today's message.
  const html = await status(new Response("<html>private-test-key</html>", { status: 400 }));
  expect(html).toContain("couldn’t use this model");
  expect(html).not.toContain("private-test-key");

  // Non-compatible providers keep their own message, unchanged.
  const openai = await verifyDirectModelAccess(
    { provider: "openai", model: "gpt-6-sol" },
    "private-test-key",
    (async () => Response.json({ error: { type: "MissingSessionID" } }, { status: 400 })) as typeof fetch,
  )
    .then(() => "")
    .catch((caught: unknown) => (caught as Error).message);
  expect(openai).toContain("OpenAI couldn’t use this model");
  expect(openai).not.toContain("MissingSessionID");
});
