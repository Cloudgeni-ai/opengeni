import { describe, expect, test } from "bun:test";
import { normalizeMemoryScope } from "../src/memory-domain";

const HIGH_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";

describe("hierarchical memory domain primitives", () => {
  test("normalizes typed scopes and fails closed for invalid selectors", () => {
    expect(normalizeMemoryScope({ type: "role", roleKey: " Incident Responder " })).toEqual({
      type: "role",
      roleKey: "incident-responder",
    });
    expect(
      normalizeMemoryScope({
        type: "ephemeral",
        sessionId: HIGH_ID.toUpperCase(),
        validUntil: "2026-08-01T00:00:00-04:00",
      }),
    ).toEqual({
      type: "ephemeral",
      sessionId: HIGH_ID,
      validUntil: "2026-08-01T04:00:00.000Z",
    });
    expect(() => normalizeMemoryScope({ type: "session", sessionId: "not-a-uuid" })).toThrow();
    expect(() => normalizeMemoryScope({ type: "user", subjectId: "   " })).toThrow();
  });

  test("an opaque end-user label round-trips as a user scope", () => {
    const subjectId = `end_user:v1:${"0a".repeat(32)}`;
    expect(normalizeMemoryScope({ type: "user", subjectId })).toEqual({ type: "user", subjectId });
  });
});
