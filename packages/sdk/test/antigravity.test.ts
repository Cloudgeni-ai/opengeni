import { expect, test } from "bun:test";
import { OpenGeniClient } from "../src/client";

test("Google Antigravity signs in by pasting Google's code and binds reconnect to the account", async () => {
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
      return Response.json(
        new URL(request.url).pathname.endsWith("/connect/complete")
          ? { outcome: "connected" }
          : { authorizationUrl: "https://example.test/consent", connectToken: "signed-token" },
      );
    },
  });
  await client.listAntigravityAccounts("ws");
  expect(await client.antigravityConnectStart("ws")).toEqual({
    authorizationUrl: "https://example.test/consent",
    connectToken: "signed-token",
  });
  await client.antigravityConnectStart("ws", "account-1");
  expect(
    await client.antigravityConnectComplete("ws", { connectToken: "signed-token", code: "pasted" }),
  ).toEqual({ outcome: "connected" });
  await client.disconnectAntigravityAccount("ws", "account-1");
  const base = "/v1/workspaces/ws/antigravity";
  expect(requests).toEqual([
    ["GET", `${base}/accounts`, null],
    ["POST", `${base}/connect/start`, { scope: "user" }],
    ["POST", `${base}/connect/start`, { scope: "user", accountId: "account-1" }],
    ["POST", `${base}/connect/complete`, { connectToken: "signed-token", code: "pasted" }],
    ["DELETE", `${base}/accounts/account-1`, {}],
  ]);
});
