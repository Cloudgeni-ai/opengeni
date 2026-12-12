import { expect, test } from "bun:test";
import { OpenGeniClient } from "../src/client";

test("Google Antigravity uses personal redirect sign-in and binds reconnect to the account", async () => {
  const requests: unknown[] = [];
  const client = new OpenGeniClient({
    baseUrl: "https://api.example.test",
    fetch: async (input, init) => {
      const request = new Request(input, init);
      requests.push([
        request.method,
        new URL(request.url).pathname,
        init?.body ? JSON.parse(String(init.body)) : null,
      ]);
      return Response.json({ authorizationUrl: "https://example.test/consent" });
    },
  });
  await client.listAntigravityAccounts("ws");
  expect((await client.antigravityConnectStart("ws")).authorizationUrl).toBe(
    "https://example.test/consent",
  );
  await client.antigravityConnectStart("ws", "account-1");
  await client.disconnectAntigravityAccount("ws", "account-1");
  const base = "/v1/workspaces/ws/antigravity";
  expect(requests).toEqual([
    ["GET", `${base}/accounts`, null],
    ["POST", `${base}/connect/start`, { scope: "user" }],
    ["POST", `${base}/connect/start`, { scope: "user", accountId: "account-1" }],
    ["DELETE", `${base}/accounts/account-1`, {}],
  ]);
});
