import { expect, test } from "bun:test";
import type { CapabilityCatalogItem, SessionEvent } from "@opengeni/sdk";
import { CapabilityCatalogItem as CapabilitySchema } from "@opengeni/contracts";
import { buildTimeline } from "../src/timeline/projection";
import { sessionAuthRecommendation } from "../src/session-auth-recommendation";
import { capabilityReconnectConnectionId } from "../src/auth-needed-presentation";
import { createOpenGeniText } from "../src/messages/runtime";

const englishText = createOpenGeniText();

test("a bare notice for a lapsed account resolves to a card that reconnects that account", () => {
  const [item] = buildTimeline(englishText, [
    {
      id: "event",
      workspaceId: "workspace",
      sessionId: "session",
      sequence: 1,
      type: "tool.auth_needed",
      occurredAt: "2026-09-20T00:00:00Z",
      turnId: "turn",
      payload: {
        serverId: "mail",
        toolName: "send",
        providerDomain: "example.test",
        connectionId: "account",
        reason: "expired",
      },
    } as SessionEvent,
  ]);
  if (item?.kind !== "auth-needed") throw new Error("auth event not projected");
  const catalog: CapabilityCatalogItem[] = [
    CapabilitySchema.parse({
      id: "mail-capability",
      name: "Mail",
      kind: "mcp",
      source: "manual",
      runtime: { mcpServerId: "mail", available: true },
      connectionRef: { subjectScope: "subject", providerDomain: "example.test", kind: "oauth2" },
    }),
  ];
  // SessionConnectionRequest settles the resolved card by this account.
  const resolved = sessionAuthRecommendation(englishText, item, catalog);
  expect(resolved?.capability?.id).toBe("mail-capability");
  expect(capabilityReconnectConnectionId(resolved!)).toBe("account");
  expect(resolved?.capability?.rationale).toBe(
    "The sign-in for this account stopped working. Sign in again so the agent can use it.",
  );
});

test("personal alias recovery uses explicit canonical identity with hidden connection ids", () => {
  const [item] = buildTimeline(englishText, [
    {
      id: "event",
      workspaceId: "workspace",
      sessionId: "session",
      sequence: 1,
      type: "tool.auth_needed",
      occurredAt: "2026-09-20T00:00:00Z",
      turnId: "turn",
      payload: {
        serverId: `account-${"a".repeat(64)}`,
        canonicalServerId: "mail",
        connectionSubjectScope: "subject",
        toolName: "send",
        providerDomain: "example.test",
        reason: "personal_authority_unavailable",
      },
    } as SessionEvent,
  ]);
  if (item?.kind !== "auth-needed") throw new Error("auth event not projected");
  const catalog: CapabilityCatalogItem[] = [
    CapabilitySchema.parse({
      id: "mail-capability",
      name: "Mail",
      kind: "mcp",
      source: "manual",
      runtime: { mcpServerId: "mail", available: true },
      connectionRef: { subjectScope: "workspace", providerDomain: "example.test", kind: "oauth2" },
    }),
  ];
  expect(item.serverId).toBe(`account-${"a".repeat(64)}`);
  expect(item.canonicalServerId).toBe("mail");
  expect(item.connectionId).toBeNull();
  expect(item.connectionSubjectScope).toBe("subject");
  expect(sessionAuthRecommendation(englishText, item, catalog)?.capability?.id).toBe(
    "mail-capability",
  );
  expect(
    sessionAuthRecommendation(englishText, { ...item, connectionSubjectScope: null }, catalog),
  ).toBeUndefined();
  expect(
    sessionAuthRecommendation(
      englishText,
      { ...item, connectionSubjectScope: "workspace" },
      catalog,
    ),
  ).toBeUndefined();
  expect(
    sessionAuthRecommendation(
      englishText,
      {
        ...item,
        serverId: `account-${"b".repeat(64)}`,
        connectionSubjectScope: "workspace",
        reason: "expired",
      },
      catalog,
    )?.capability?.id,
  ).toBe("mail-capability");
  expect(
    sessionAuthRecommendation(englishText, { ...item, canonicalServerId: null }, catalog),
  ).toBeUndefined();
  expect(
    sessionAuthRecommendation(englishText, { ...item, canonicalServerId: "other" }, catalog),
  ).toBeUndefined();
  expect(
    sessionAuthRecommendation(englishText, { ...item, authoritySource: "host" }, catalog),
  ).toBeUndefined();
  expect(
    sessionAuthRecommendation(englishText, item, [...catalog, { ...catalog[0]!, id: "ambiguous" }]),
  ).toBeUndefined();
});
