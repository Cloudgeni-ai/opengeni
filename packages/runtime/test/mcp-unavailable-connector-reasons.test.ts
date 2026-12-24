import { expect, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import { mcpUnavailableReason, prepareAgentTools } from "../src/index";

// A connector configured for the turn but left without tools must say why in
// tool discovery, so the model never guesses the cause of a missing connector.

const workspaceId = "22222222-2222-4222-8222-222222222222";

function connectorSettings() {
  return testSettings({
    mcpServers: [
      {
        id: "acme",
        name: "Acme",
        url: "https://mcp.acme.example/mcp",
        connectionRef: { providerDomain: "acme.example", kind: "oauth2", subjectScope: "subject" },
        cacheToolsList: false,
      },
    ],
  });
}

test("a sign-in that is not usable in this workspace names that cause, not a bare 401", async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const prepared = await prepareAgentTools(
      connectorSettings(),
      [{ kind: "mcp", id: "acme", optional: true }],
      {
        workspaceId,
        credentialSubjectId: "subject-a",
        resolveCredential: async () => ({
          status: "auth_needed",
          reason: "personal_authority_unavailable",
          providerDomain: "acme.example",
        }),
        mcpFetchImpl: async () => {
          throw new Error("a request without a credential must not reach the provider");
        },
      },
    );
    try {
      expect(prepared.mcpServers).toHaveLength(0);
      expect(Object.fromEntries(prepared.unavailableMcpServers)).toEqual({
        acme: "could not connect: the person's own sign-in for it is not usable in this workspace for this turn, for example right after their workspace access changed; this can clear within minutes, otherwise they can sign in to it again.",
      });
    } finally {
      await prepared.close();
    }
  } finally {
    console.warn = originalWarn;
  }
});

test("a missing or expired sign-in gets its own plain reason", async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    for (const [reason, expected] of [
      [
        "missing_connection",
        "could not connect: no signed-in account is available for it; the person can sign in to it and try again.",
      ],
      [
        "expired",
        "could not connect: its sign-in expired or could not be renewed; the person can sign in to it again.",
      ],
    ] as const) {
      const prepared = await prepareAgentTools(
        connectorSettings(),
        [{ kind: "mcp", id: "acme", optional: true }],
        {
          workspaceId,
          credentialSubjectId: "subject-a",
          resolveCredential: async () => ({
            status: "auth_needed",
            reason,
            providerDomain: "acme.example",
          }),
        },
      );
      try {
        expect(prepared.unavailableMcpServers.get("acme")).toBe(expected);
      } finally {
        await prepared.close();
      }
    }
  } finally {
    console.warn = originalWarn;
  }
});

// Gmail, Calendar, Drive, Slack and the like run in this process and ask for
// their credential themselves, and an account runs under an opaque route id.
test("a lapsed account of a built-in connector is named, with the cause", async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  const route = `account-${"a".repeat(64)}`;
  try {
    for (const [url, providerDomain, connector] of [
      ["https://gmailmcp.googleapis.com/mcp/v1", "gmailmcp.googleapis.com", "Gmail"],
      [
        "https://calendarmcp.googleapis.com/mcp/v1",
        "calendarmcp.googleapis.com",
        "Google Calendar",
      ],
      ["https://mcp.slack.com/mcp", "slack.com", "Slack"],
    ] as const) {
      const prepared = await prepareAgentTools(
        testSettings({
          mcpServers: [
            {
              id: route,
              name: connector,
              url,
              connectionRef: {
                providerDomain,
                kind: "oauth2",
                subjectScope: "subject",
                connectionId: "11111111-1111-4111-8111-111111111111",
              },
              cacheToolsList: false,
            },
          ],
        }),
        [{ kind: "mcp", id: route, optional: true }],
        {
          workspaceId,
          credentialSubjectId: "subject-a",
          mcpAccountLabels: new Map([
            [
              route,
              {
                model: "alice@example.test · Yours",
                connector,
                providerDomain,
                account: "alice@example.test",
              },
            ],
          ]),
          resolveCredential: async () => ({
            status: "auth_needed",
            reason: "refresh_failed",
            providerDomain,
          }),
          mcpFetchImpl: async () => {
            throw new Error("a request without a credential must not reach the provider");
          },
        },
      );
      try {
        expect(prepared.unavailableMcpServers.get(route)).toBe(
          `${connector} · alice@example.test: could not connect: its sign-in expired or could not be renewed; the person can sign in to it again.`,
        );
      } finally {
        await prepared.close();
      }
    }
  } finally {
    console.warn = originalWarn;
  }
});

test("connectors the caller already left out are reported beside runtime failures", async () => {
  const prepared = await prepareAgentTools(testSettings({ mcpServers: [] }), [], {
    workspaceId,
    preparationUnavailableMcpServers: new Map([
      ["tickets", "not loaded this turn: no signed-in account for it was available to this turn."],
    ]),
  });
  try {
    expect(Object.fromEntries(prepared.unavailableMcpServers)).toEqual({
      tickets: "not loaded this turn: no signed-in account for it was available to this turn.",
    });
  } finally {
    await prepared.close();
  }
});

// An address that gave no answer is never a sign-in problem. Setup keeps the
// connection as it is and every turn tries the address again, so the model is
// told that instead of a bare error class or a reconnect it does not need.
test.each([
  [
    "https://does-not-exist.invalid/mcp",
    "production",
    "could not connect: this deployment could not find the connector's address (its DNS lookup failed). This is not a sign-in problem and nothing needs reconnecting: the address is tried again automatically on every turn, so it works again by itself once it can be found.",
  ],
  [
    "https://127.0.0.1/mcp",
    "production",
    "could not connect: this deployment's network rules do not allow the connector's address. This is not a sign-in problem: whoever manages this deployment can allow the address, and it is tried again automatically on every turn.",
  ],
  [
    "http://127.0.0.1:9/mcp",
    "test",
    "could not connect: the connector's address could not be reached (the connection was refused or timed out). This is not a sign-in problem and nothing needs reconnecting: it is tried again automatically on every turn.",
  ],
] as const)(
  "an address that gave no answer (%s) says why and that it is retried",
  async (url, environment, expected) => {
    const originalWarn = console.warn;
    console.warn = () => {};
    const connectionId = crypto.randomUUID();
    try {
      const prepared = await prepareAgentTools(
        testSettings({
          environment,
          integrationsAllowPrivateNetworkTargets: environment === "test",
          sandboxBackend: "none",
          mcpServers: [
            {
              id: "acme",
              url,
              connectionRef: { providerDomain: new URL(url).hostname, kind: "api_key" },
            },
          ],
        }),
        [{ kind: "mcp", id: "acme", optional: true }],
        {
          workspaceId,
          resolveCredential: async () => ({
            status: "ok",
            connectionId,
            headers: { Authorization: "Bearer test-only" },
          }),
        },
      );
      try {
        expect(prepared.mcpServers).toHaveLength(0);
        expect(prepared.unavailableMcpServers.get("acme")).toBe(expected);
      } finally {
        await prepared.close();
      }
    } finally {
      console.warn = originalWarn;
    }
  },
);

test("other failures keep their earlier wording", () => {
  const http = Object.assign(new Error("server error"), { status: 503 });
  expect(mcpUnavailableReason(http, "list")).toBe(
    "connected but could not list its tools (HTTP 503, Error); this may be temporary",
  );
  // A server that answered was reached, even when its 5xx counts as retryable.
  expect(mcpUnavailableReason(http, "list", undefined, { unreachable: true })).toBe(
    "connected but could not list its tools (HTTP 503, Error); this may be temporary",
  );
  expect(
    mcpUnavailableReason(http, "connect", "expired", { destinationPolicyReason: "dns_not_found" }),
  ).toBe(
    "could not connect: its sign-in expired or could not be renewed; the person can sign in to it again.",
  );
});
