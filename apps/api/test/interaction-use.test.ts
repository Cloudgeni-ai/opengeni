import { expect, test } from "bun:test";
import type { AccessGrant } from "@opengeni/contracts";
import { interactionUse } from "../src/interaction-use";

const grant = {
  accountId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
  subjectId: "worker:first-party-mcp",
  permissions: [],
} as unknown as AccessGrant;

test("only an agent's own attempt is not a person, and it names its chat", () => {
  const sessionId = "33333333-3333-4333-8333-333333333333";
  expect(
    interactionUse({ ...grant, principalKind: "agent_attempt", metadata: { sessionId } }),
  ).toEqual({ usingChat: { sessionId, actorSubjectId: grant.subjectId } });
  expect(interactionUse({ ...grant, principalKind: "agent_attempt" })).toEqual({});
  for (const principalKind of ["human_session", "service", undefined] as const) {
    expect(
      interactionUse({ ...grant, ...(principalKind ? { principalKind } : {}) } as AccessGrant),
    ).toEqual({ usedByPerson: true });
  }
});
