import { expect, test } from "bun:test";
import {
  LocalhostRerouteUnreachableError,
  modelEndpointFetch,
  type DnsAddress,
} from "@opengeni/network";
import { isModelEndpointTransportFailure } from "../src/model-provider-client";
import { ReplayableJsonOpenAI } from "../src/replayable-json-body";

async function bodyText(body: unknown): Promise<string> {
  return typeof body === "string" ? body : new Response(body as BodyInit).text();
}

test("a turn's streamed request tries the container's localhost first, then the computer, whole", async () => {
  const attempts: { addresses: readonly DnsAddress[]; body: string }[] = [];
  let pinned: readonly DnsAddress[] = [];
  const transport = modelEndpointFetch(
    {
      environment: "single-node",
      integrationsAllowPrivateNetworkTargets: false,
      modelEndpointsAllowPrivateNetworkTargets: true,
      modelEndpointsLocalhostAddress: "10.0.0.7",
    },
    {
      inContainer: true,
      agentFactory: (addresses) => {
        pinned = addresses;
        return { close: () => {}, destroy: () => {} };
      },
      fetchImpl: async (_input, init) => {
        attempts.push({ addresses: pinned, body: await bodyText(init?.body) });
        if (pinned[0]?.address === "127.0.0.1")
          throw Object.assign(new TypeError("fetch failed"), {
            cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
          });
        return Response.json({
          id: "chatcmpl-1",
          object: "chat.completion",
          created: 1,
          model: "qwen2.5",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: { role: "assistant", content: "mango" },
            },
          ],
        });
      },
    },
  );
  const client = new ReplayableJsonOpenAI({
    apiKey: "unused",
    baseURL: "http://localhost:11434/v1",
    maxRetries: 0,
    fetch: transport,
  });
  const reply = await client.chat.completions.create({
    model: "qwen2.5",
    messages: [{ role: "user", content: "Name a fruit." }],
  });
  expect(reply.choices[0]?.message.content).toBe("mango");
  expect(attempts.map((attempt) => attempt.addresses[0]?.address)).toEqual([
    "127.0.0.1",
    "10.0.0.7",
  ]);
  // The body was rebuilt, not half-read, for the second attempt.
  expect(attempts[1]!.body).toBe(attempts[0]!.body);
  expect(JSON.parse(attempts[1]!.body)).toMatchObject({ model: "qwen2.5" });
});

test("a localhost model nobody answers counts as the person's endpoint being unreachable", () => {
  expect(
    isModelEndpointTransportFailure(new LocalhostRerouteUnreachableError("10.0.0.7", "11434")),
  ).toBe(true);
  expect(
    isModelEndpointTransportFailure(
      new LocalhostRerouteUnreachableError("host.docker.internal", "11434", { hostFound: false }),
    ),
  ).toBe(true);
});
