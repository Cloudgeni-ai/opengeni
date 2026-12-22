import { expect, test } from "bun:test";
import { OpenGeniClient } from "../src/client";
import {
  deleteCustomApiOAuthApp,
  listCustomApiOAuthApps,
  saveCustomApiOAuthApp,
  startCustomApiOAuth,
} from "../src/custom-api-oauth";

test("custom API sign-in calls reach their exact routes with encoded identifiers", async () => {
  const requests: { path: string; search: string; method: string; body: unknown }[] = [];
  const client = new OpenGeniClient({
    baseUrl: "https://opengeni.example",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      requests.push({
        path: url.pathname,
        search: url.search,
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return init?.method === "DELETE"
        ? new Response(null, { status: 204 })
        : new Response(JSON.stringify({ apps: [], authorizationUrl: null }), {
            headers: { "Content-Type": "application/json" },
          });
    },
  });
  const workspace = "workspace/encoded";
  await listCustomApiOAuthApps(client, workspace);
  const request = {
    authorizationUrl: "https://login.example.com/authorize",
    tokenUrl: "https://login.example.com/token",
    clientId: "client",
    tokenEndpointAuthMethod: "none" as const,
    scopes: ["read"],
    sendResourceParameter: false,
  };
  await saveCustomApiOAuthApp(client, workspace, "api.example.com/x", request);
  await deleteCustomApiOAuthApp(client, workspace, "api.example.com/x", 3);
  await startCustomApiOAuth(client, workspace, {
    providerDomain: "api.example.com",
    ownership: "personal",
  });
  const ws = "/v1/workspaces/workspace%2Fencoded/integrations";
  expect(requests).toEqual([
    { path: `${ws}/custom-oauth-apps`, search: "", method: "GET", body: null },
    {
      path: `${ws}/custom-oauth-apps/api.example.com%2Fx`,
      search: "",
      method: "PUT",
      body: request,
    },
    {
      path: `${ws}/custom-oauth-apps/api.example.com%2Fx`,
      search: "?expectedVersion=3",
      method: "DELETE",
      body: null,
    },
    {
      path: `${ws}/custom-oauth/start`,
      search: "",
      method: "POST",
      body: { providerDomain: "api.example.com", ownership: "personal" },
    },
  ]);
});
