import { expect, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import type { McpConnectionAccountBinding } from "@opengeni/contracts";
import { selectedSessionRemoteMcpTargets } from "@opengeni/runtime";
import {
  connectorActionPoliciesForAccountRoutes,
  resolveConnectorActionPolicy,
} from "@opengeni/db";
import {
  accountRouteAuthNeededPayload,
  expandMcpAccountRoutes,
} from "../src/activities/mcp-account-routes";

const personal: McpConnectionAccountBinding = {
  serverId: "mail-account-personal",
  canonicalServerId: "mail",
  connectionId: "11111111-1111-4111-8111-111111111111",
  originWorkspaceId: "33333333-3333-4333-8333-333333333333",
  subjectScope: "subject",
  ownerSubjectId: "human:alice",
  accountLabel: "alice@example.test",
  providerDomain: "example.test",
  kind: "oauth2",
  connectionRef: {
    connectionId: "11111111-1111-4111-8111-111111111111",
    providerDomain: "example.test",
    kind: "oauth2",
    subjectScope: "subject",
  },
};
const workspace: McpConnectionAccountBinding = {
  ...personal,
  serverId: "mail-account-workspace",
  connectionId: "22222222-2222-4222-8222-222222222222",
  subjectScope: "workspace",
  ownerSubjectId: null,
  accountLabel: "Team inbox",
  connectionRef: {
    ...personal.connectionRef,
    connectionId: "22222222-2222-4222-8222-222222222222",
    subjectScope: "workspace",
  },
};
const settings = () =>
  testSettings({
    mcpServers: [
      {
        id: "mail",
        url: "https://example.test/mcp",
        requireApproval: "always",
        allowedTools: ["read", "send"],
        headers: { Authorization: "synthetic-old-account-token" },
        connectionRef: {
          connectionId: personal.connectionId,
          providerDomain: "example.test",
          kind: "oauth2",
          subjectScope: "subject",
        },
      },
    ],
  });

test("account routes resolve canonical preferences only for the exact frozen connection", () => {
  const preference = {
    id: crypto.randomUUID(),
    connectionId: personal.connectionId,
    serverId: "mail",
    toolName: "send",
    actionName: "*",
    policy: "allow" as const,
    version: 1,
  };
  const snapshot = connectorActionPoliciesForAccountRoutes([preference], [personal, workspace]);
  for (const binding of [personal, workspace]) {
    const resolved = resolveConnectorActionPolicy(snapshot, {
      connectionId: binding.connectionId,
      serverId: binding.serverId,
      toolName: "send",
      actionName: "send",
      defaultDecision: "ask",
    });
    expect(resolved).toMatchObject(
      binding === personal
        ? { managed: true, source: "explicit", entry: { policy: "allow", id: preference.id } }
        : { managed: true, source: "default", decision: "ask" },
    );
  }
  expect(
    resolveConnectorActionPolicy(snapshot, {
      connectionId: personal.connectionId,
      serverId: workspace.serverId,
      toolName: "send",
      actionName: "send",
      defaultDecision: "ask",
    }),
  ).toMatchObject({ source: "default", decision: "ask" });
  expect(connectorActionPoliciesForAccountRoutes([preference], null)).toEqual([preference]);
});

test("auth recovery keeps exact execution alias and adds only frozen canonical identity", () => {
  const payload = {
    serverId: personal.serverId,
    providerDomain: personal.providerDomain,
    reason: "personal_authority_unavailable" as const,
  };
  expect(accountRouteAuthNeededPayload(payload, [personal])).toEqual({
    ...payload,
    canonicalServerId: "mail",
    connectionSubjectScope: "subject",
    accountLabel: "alice@example.test",
  });
  expect(
    accountRouteAuthNeededPayload({ ...payload, serverId: workspace.serverId }, [workspace]),
  ).toMatchObject({
    serverId: workspace.serverId,
    canonicalServerId: "mail",
    connectionSubjectScope: "workspace",
  });
  expect(
    accountRouteAuthNeededPayload({ ...payload, serverId: "unknown" }, [personal]),
  ).not.toHaveProperty("canonicalServerId");
});

test("simultaneous routes retain canonical restrictions and distinct exact account identities", () => {
  const original = settings();
  const result = expandMcpAccountRoutes({
    settings: original,
    tools: [{ kind: "mcp", id: "mail", eager: true }],
    bindings: [personal, workspace],
  });
  expect(result.tools.map((tool) => tool.id)).toEqual([personal.serverId, workspace.serverId]);
  expect(result.tools.every((tool) => tool.eager)).toBe(true);
  expect(result.settings.mcpServers.map((server) => server.connectionRef?.connectionId)).toEqual([
    personal.connectionId,
    workspace.connectionId,
  ]);
  expect(result.settings.mcpServers.map((server) => server.connectionRef?.subjectScope)).toEqual([
    "subject",
    "workspace",
  ]);
  for (const server of result.settings.mcpServers) {
    expect(server.requireApproval).toBe("always");
    expect(server.allowedTools).toEqual(["read", "send"]);
    expect(server.headers).toBeUndefined();
  }
  expect(result.accountLabels.get(personal.serverId)).toEqual({
    model: "mail — alice@example.test · Yours",
    connector: "mail",
    providerDomain: "example.test",
    account: "alice@example.test",
    defaultAccount: "mail — alice@example.test · Yours",
  });
  expect(result.accountLabels.get(workspace.serverId)).toEqual({
    model: "mail — Team inbox · Shared",
    connector: "mail",
    providerDomain: "example.test",
    account: "Team inbox",
    defaultAccount: "mail — alice@example.test · Yours",
  });
  expect(original.mcpServers[0]?.id).toBe("mail");
});

test("people see a connector's account only when there are several to tell apart", () => {
  const single = expandMcpAccountRoutes({
    settings: settings(),
    tools: [{ kind: "mcp", id: "mail" }],
    bindings: [{ ...personal, accountLabel: "alice@example.test · Only me" }],
  });
  // The model is still told exactly which account it is using, and whose it is;
  // a label admitted with the older scope words reads the same.
  expect(single.accountLabels.get(personal.serverId)).toEqual({
    model: "mail — alice@example.test · Yours",
    connector: "mail",
    providerDomain: "example.test",
  });

  const sameIdentity = expandMcpAccountRoutes({
    settings: settings(),
    tools: [{ kind: "mcp", id: "mail" }],
    bindings: [
      { ...personal, accountLabel: "alice@example.test · Yours" },
      { ...workspace, accountLabel: "alice@example.test · Shared" },
    ],
  });
  expect(sameIdentity.accountLabels.get(personal.serverId)?.account).toBe(
    "alice@example.test · Yours",
  );
  expect(sameIdentity.accountLabels.get(workspace.serverId)?.account).toBe(
    "alice@example.test · Shared",
  );

  const distinct = expandMcpAccountRoutes({
    settings: settings(),
    tools: [{ kind: "mcp", id: "mail" }],
    bindings: [
      { ...personal, accountLabel: "alice@example.test · Yours" },
      { ...workspace, accountLabel: "team@example.test · This workspace" },
    ],
  });
  expect(distinct.accountLabels.get(personal.serverId)?.account).toBe("alice@example.test");
  expect(distinct.accountLabels.get(workspace.serverId)?.account).toBe("team@example.test");
});

test("the person's own account is a connector's default and comes first; ambiguity has none", () => {
  // Accepted bindings are sorted by route id, so a shared account can come first.
  const sharedFirst = expandMcpAccountRoutes({
    settings: settings(),
    tools: [{ kind: "mcp", id: "mail" }],
    bindings: [workspace, personal],
  });
  expect(sharedFirst.tools.map((tool) => tool.id)).toEqual([personal.serverId, workspace.serverId]);
  expect(sharedFirst.settings.mcpServers.map((server) => server.id)).toEqual([
    personal.serverId,
    workspace.serverId,
  ]);
  for (const binding of [personal, workspace]) {
    expect(sharedFirst.accountLabels.get(binding.serverId)?.defaultAccount).toBe(
      "mail — alice@example.test · Yours",
    );
  }

  // Several of the person's own accounts, or only shared ones, have no default.
  const secondPersonal: McpConnectionAccountBinding = {
    ...personal,
    serverId: "mail-account-personal-2",
    connectionId: "44444444-4444-4444-8444-444444444444",
    accountLabel: "alice@work.example.test",
    connectionRef: {
      ...personal.connectionRef,
      connectionId: "44444444-4444-4444-8444-444444444444",
    },
  };
  const secondShared: McpConnectionAccountBinding = {
    ...workspace,
    serverId: "mail-account-workspace-2",
    connectionId: "55555555-5555-4555-8555-555555555555",
    accountLabel: "Support inbox",
    connectionRef: {
      ...workspace.connectionRef,
      connectionId: "55555555-5555-4555-8555-555555555555",
    },
  };
  for (const bindings of [
    [personal, secondPersonal, workspace],
    [workspace, secondShared],
    [personal],
  ]) {
    const result = expandMcpAccountRoutes({
      settings: settings(),
      tools: [{ kind: "mcp", id: "mail" }],
      bindings,
    });
    for (const label of result.accountLabels.values())
      expect(label).not.toHaveProperty("defaultAccount");
  }
});

test("empty accepted bindings remove authenticated defaults while null keeps historical behavior", () => {
  const original = settings();
  original.mcpServers.push({ id: "public", url: "https://public.test/mcp", cacheToolsList: false });
  const tools = [
    { kind: "mcp" as const, id: "mail" },
    { kind: "mcp" as const, id: "public" },
  ];
  const empty = expandMcpAccountRoutes({ settings: original, tools, bindings: [] });
  expect(empty.tools.map((tool) => tool.id)).toEqual(["public"]);
  expect(empty.settings.mcpServers.map((server) => server.id)).toEqual(["public"]);
  // The connector accepted with no account is reported, never silently missing.
  expect(empty.unavailable).toEqual([{ id: "mail", name: "mail", reason: "no_account" }]);
  const legacy = expandMcpAccountRoutes({ settings: original, tools, bindings: null });
  expect(legacy.tools).toEqual(tools);
  expect(legacy.settings).toBe(original);
  expect(legacy.unavailable).toEqual([]);
});

test("a selected connector whose sign-in was not admitted for the turn is reported by name", () => {
  // The person's personal sign-in was not usable in this workspace when the
  // message was accepted (for example right after a membership change), so the
  // turn froze no account for it. Its tools are dropped, and the gap says why.
  const named = settings();
  named.mcpServers[0]!.name = "Mail";
  const result = expandMcpAccountRoutes({
    settings: named,
    tools: [{ kind: "mcp", id: "mail", optional: true }],
    bindings: [],
  });
  expect(result.tools).toEqual([]);
  expect(result.unavailable).toEqual([{ id: "mail", name: "Mail", reason: "no_account" }]);

  const host = settings();
  host.mcpServers[0]!.connectionRef!.authoritySource = "host";
  expect(
    expandMcpAccountRoutes({ settings: host, tools: [{ kind: "mcp", id: "mail" }], bindings: [] })
      .unavailable,
  ).toEqual([{ id: "mail", name: "mail", reason: "unsupported_sign_in" }]);

  // A connector that is not selected is not a gap.
  expect(expandMcpAccountRoutes({ settings: named, tools: [], bindings: [] }).unavailable).toEqual(
    [],
  );
});

test("product credential targets follow account narrowing and never translate onto aliases", () => {
  const original = settings();
  const publicServer = { id: "public", url: "https://public.test/mcp" };
  original.mcpServers.push(publicServer);
  const attachments = original.mcpServers.map(({ id, url }) => ({ id, url }));
  for (const bindings of [[], [personal], [personal, workspace]]) {
    const routes = expandMcpAccountRoutes({
      settings: original,
      tools: attachments.map(({ id }) => ({ kind: "mcp", id, optional: true, eager: true })),
      bindings,
    });
    expect(selectedSessionRemoteMcpTargets(routes.settings, attachments, routes.tools)).toEqual([
      publicServer,
    ]);
  }
});

test("bindings cannot grant a connector excluded by canonical policy", () => {
  const result = expandMcpAccountRoutes({ settings: settings(), tools: [], bindings: [personal] });
  expect(result.tools).toEqual([]);
  expect(result.settings.mcpServers).toEqual([]);
});

test("duplicate aliases, canonical collisions and fabricated workspace owners fail closed", () => {
  for (const bindings of [
    [personal, { ...workspace, serverId: personal.serverId }],
    [{ ...personal, serverId: "mail" }],
    [{ ...workspace, ownerSubjectId: "human:alice" }],
    [personal, { ...personal, serverId: "another-alias" }],
  ]) {
    expect(() =>
      expandMcpAccountRoutes({
        settings: settings(),
        tools: [{ kind: "mcp", id: "mail" }],
        bindings,
      }),
    ).toThrow("Invalid accepted MCP account route");
  }
});

test("provider changes never rebind an accepted route; the stale route is dropped", () => {
  const moved = {
    ...personal,
    providerDomain: "other.test",
    connectionRef: { ...personal.connectionRef, providerDomain: "other.test" },
  };
  const onlyStale = expandMcpAccountRoutes({
    settings: settings(),
    tools: [{ kind: "mcp", id: "mail" }],
    bindings: [moved],
  });
  expect(onlyStale.tools).toEqual([]);
  expect(onlyStale.settings.mcpServers).toEqual([]);
  expect(onlyStale.unavailable).toEqual([
    { id: "mail", name: "mail", reason: "account_setup_changed" },
  ]);

  const mixed = expandMcpAccountRoutes({
    settings: settings(),
    tools: [{ kind: "mcp", id: "mail" }],
    bindings: [moved, workspace],
  });
  expect(mixed.tools.map((tool) => tool.id)).toEqual([workspace.serverId]);
  expect(mixed.unavailable).toEqual([]);
  expect(mixed.settings.mcpServers.map((server) => server.connectionRef)).toEqual([
    workspace.connectionRef,
  ]);

  const kindChanged = expandMcpAccountRoutes({
    settings: settings(),
    tools: [{ kind: "mcp", id: "mail" }],
    bindings: [
      {
        ...personal,
        kind: "api_key",
        connectionRef: { ...personal.connectionRef, kind: "api_key" },
      },
    ],
  });
  expect(kindChanged.tools).toEqual([]);
});

test("a connector removed or made public after acceptance drops its account routes", () => {
  const removed = settings();
  removed.mcpServers = [];
  expect(
    expandMcpAccountRoutes({
      settings: removed,
      tools: [{ kind: "mcp", id: "mail" }],
      bindings: [personal],
    }).settings.mcpServers,
  ).toEqual([]);

  const madePublic = settings();
  delete madePublic.mcpServers[0]!.connectionRef;
  const result = expandMcpAccountRoutes({
    settings: madePublic,
    tools: [{ kind: "mcp", id: "mail" }],
    bindings: [personal],
  });
  expect(result.tools.map((tool) => tool.id)).toEqual(["mail"]);
  expect(result.settings.mcpServers.every((server) => server.connectionRef === undefined)).toBe(
    true,
  );
});

test("account refs retain frozen resource restrictions without copying another account config", () => {
  const source = settings();
  source.mcpServers[0]!.connectionRef!.resource = "https://changed.example.test";
  source.mcpServers[0]!.connectionRef!.scopes = ["new.admin"];
  const frozen = {
    ...personal,
    connectionRef: {
      ...personal.connectionRef,
      scopes: ["read"],
      resource: "https://accepted.example.test",
    },
  };
  const result = expandMcpAccountRoutes({
    settings: source,
    tools: [{ kind: "mcp", id: "mail" }],
    bindings: [frozen, workspace],
  });
  expect(result.settings.mcpServers[0]?.connectionRef).toEqual(frozen.connectionRef);
  expect(result.settings.mcpServers[1]?.connectionRef).toEqual(workspace.connectionRef);
  result.settings.mcpServers[0]!.connectionRef!.scopes!.push("mutated");
  expect(frozen.connectionRef.scopes).toEqual(["read"]);
});
