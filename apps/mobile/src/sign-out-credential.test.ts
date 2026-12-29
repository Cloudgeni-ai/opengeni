import { beforeEach, describe, expect, test } from "bun:test";
import { revokeSignIn } from "./sign-out-credential";

const kept: string[] = [];
const keep = async (token: string) => kept.push(token);
beforeEach(() => void (kept.length = 0));

describe("revokeSignIn", () => {
  test("revokes the stored credential", async () => {
    const revoked: string[] = [];
    const problems: unknown[] = [];
    await revokeSignIn({
      read: async () => "token",
      revoke: async (token) => revoked.push(token),
      keep,
      onProblem: (problem) => problems.push(problem),
    });
    expect(revoked).toEqual(["token"]);
    expect(problems).toEqual([]);
    expect(kept).toEqual([]);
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
      keep,
      onProblem: (problem) => problems.push(problem),
    });
    expect(asked).toBe(false);
    expect(kept).toEqual([]);
    expect(problems).toHaveLength(1);
  });

  test("a server that never answers doesn't hold the sign-out", async () => {
    const problems: unknown[] = [];
    await revokeSignIn({
      read: async () => "token",
      revoke: () => new Promise(() => {}),
      keep,
      onProblem: (problem) => problems.push(problem),
      waitMs: 5,
    });
    expect(problems).toHaveLength(1);
    expect(kept).toEqual(["token"]);
  });

  test("a refusal doesn't stop the sign-out", async () => {
    const problems: unknown[] = [];
    await revokeSignIn({
      read: async () => "token",
      revoke: async () => {
        throw new Error("offline");
      },
      keep,
      onProblem: (problem) => problems.push(problem),
    });
    expect(problems).toHaveLength(1);
    expect(kept).toEqual(["token"]);
  });

  test("a credential that can't be kept for later doesn't stop the sign-out", async () => {
    const problems: unknown[] = [];
    await revokeSignIn({
      read: async () => "token",
      revoke: async () => {
        throw new Error("offline");
      },
      keep: async () => {
        throw new Error("no secure storage");
      },
      onProblem: (problem) => problems.push(problem),
    });
    expect(problems).toHaveLength(2);
  });
});
