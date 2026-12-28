import { describe, expect, test } from "bun:test";
import { revokeSignIn } from "./sign-out-credential";

describe("revokeSignIn", () => {
  test("revokes the stored credential", async () => {
    const revoked: string[] = [];
    const problems: unknown[] = [];
    await revokeSignIn({
      read: async () => "token",
      revoke: async (token) => revoked.push(token),
      onProblem: (problem) => problems.push(problem),
    });
    expect(revoked).toEqual(["token"]);
    expect(problems).toEqual([]);
  });

  test("a credential that can't be read doesn't stop the sign-out", async () => {
    const problems: unknown[] = [];
    let asked = false;
    await revokeSignIn({
      read: async () => {
        throw new Error("keychain locked");
      },
      revoke: async () => {
        asked = true;
      },
      onProblem: (problem) => problems.push(problem),
    });
    expect(asked).toBe(false);
    expect(problems).toHaveLength(1);
  });

  test("a server that never answers doesn't hold the sign-out", async () => {
    const problems: unknown[] = [];
    await revokeSignIn({
      read: async () => "token",
      revoke: () => new Promise(() => {}),
      onProblem: (problem) => problems.push(problem),
      waitMs: 5,
    });
    expect(problems).toHaveLength(1);
  });

  test("a refusal doesn't stop the sign-out", async () => {
    const problems: unknown[] = [];
    await revokeSignIn({
      read: async () => "token",
      revoke: async () => {
        throw new Error("offline");
      },
      onProblem: (problem) => problems.push(problem),
    });
    expect(problems).toHaveLength(1);
  });
});
