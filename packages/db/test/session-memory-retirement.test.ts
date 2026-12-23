import { expect, test } from "bun:test";
import { CreateSessionRequest, SessionMemoryScope } from "@opengeni/contracts";

test("new session-memory selection is rejected", () => {
  expect(SessionMemoryScope.safeParse("session").success).toBe(false);
});

test("public session creation cannot assert a canonical user or legacy label", () => {
  const request = { initialMessage: "hello" };
  expect(CreateSessionRequest.safeParse(request).success).toBe(true);
  expect(CreateSessionRequest.safeParse({ ...request, scopeSubjectId: "user:other" }).success).toBe(
    false,
  );
  expect(
    CreateSessionRequest.safeParse({ ...request, endUser: { source: "app", id: "other" } }).success,
  ).toBe(false);
  expect(CreateSessionRequest.safeParse({ ...request, memoryScope: "session" }).success).toBe(
    false,
  );
  expect(CreateSessionRequest.safeParse({ ...request, memoryScope: "user" }).success).toBe(true);
});
