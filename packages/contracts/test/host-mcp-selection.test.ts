import { expect, test } from "bun:test";
import { McpServerConnectionRef, SubmitComposerDraftRequest } from "../src";
import { HostMcpBindingDefinition } from "../src/host-mcp-bindings";

const ceiling = {
  serverId: "host-tools",
  destinationUrl: "https://tools.example/mcp",
  connectionRef: {
    authoritySource: "host" as const,
    providerDomain: "tools.example",
    provider: "example",
    kind: "delegated" as const,
    subjectScope: "subject" as const,
    scopes: ["read"],
    selectedResources: [{ kind: "repository" as const, id: "repo" }],
    hostBinding: { selection: "accepted_turn" as const },
  },
};
test("durable composer submission rejects retired host selections", () => {
  const request = {
    text: "Use my selected account",
    annotations: [],
    resources: [],
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    expectedDraftRevision: 1,
    clientEventId: crypto.randomUUID(),
    delivery: "send",
  };
  const selectedHostMcpDelegations = [
    { serverId: "host-tools", delegationId: crypto.randomUUID(), generation: 1 },
  ];
  expect(
    SubmitComposerDraftRequest.safeParse({ ...request, selectedHostMcpDelegations }).success,
  ).toBe(false);
  expect(
    SubmitComposerDraftRequest.safeParse({
      ...request,
      selectedHostMcpDelegations: [{ ...selectedHostMcpDelegations[0], generation: 0 }],
    }).success,
  ).toBe(false);
  expect(SubmitComposerDraftRequest.parse(request)).not.toHaveProperty(
    "selectedHostMcpDelegations",
  );
});

test("accepted-turn configuration cannot carry a creator account", () => {
  expect(McpServerConnectionRef.safeParse(ceiling.connectionRef).success).toBe(true);
  expect(HostMcpBindingDefinition.safeParse(ceiling).success).toBe(false);
  for (const delta of [
    { connectionId: "creator" },
    { subjectScope: "workspace" },
    { authoritySource: undefined },
  ])
    expect(McpServerConnectionRef.safeParse({ ...ceiling.connectionRef, ...delta }).success).toBe(
      false,
    );
});

test("a malformed destination is a validation failure, never a throw", () => {
  const parsed = HostMcpBindingDefinition.safeParse({
    serverId: "docs",
    destinationUrl: "not an absolute URL",
    connectionRef: {},
  });
  expect(parsed.success).toBe(false);
});
