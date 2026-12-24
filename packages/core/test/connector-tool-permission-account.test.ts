import { expect, test } from "bun:test";
import { type ConnectionMetadata, McpServerConnectionRef } from "@opengeni/contracts";
import { connectorToolPermissionReference } from "../src/domain/connector-tool-permissions";

const ref: McpServerConnectionRef = {
  providerDomain: "service.example.test",
  kind: "oauth2",
  accountSelection: "all_eligible",
};
function connection(subjectId: string | null = null): ConnectionMetadata {
  return {
    id: crypto.randomUUID(),
    accountId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    providerDomain: ref.providerDomain,
    kind: "oauth2",
    status: "active",
    subjectId,
    grantedScopes: [],
    expiresAt: null,
    lastRefreshAt: null,
    lastUsedAt: null,
    lastError: null,
    version: 1,
    metadata: {},
    createdBySubjectId: null,
    updatedBySubjectId: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

test("discovery pins the selected account with a valid exact credential reference", () => {
  const selected = connection();
  const pinned = connectorToolPermissionReference(ref, selected.id);
  expect(McpServerConnectionRef.parse(pinned)).toMatchObject({
    connectionId: selected.id,
    providerDomain: ref.providerDomain,
    kind: "oauth2",
  });
  expect(pinned.accountSelection).toBeUndefined();
  expect(ref.accountSelection).toBe("all_eligible");
});
