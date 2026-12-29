import { describe, expect, test } from "bun:test";
import { toolServerAccountDigest } from "../src/workspace-tool-gateway/account-digests";
import type { PreparedWorkspaceToolGateway } from "../src/workspace-tool-gateway/types";

type Account = ReturnType<NonNullable<PreparedWorkspaceToolGateway["connectedAccount"]>>;

const digest = (account: Account) =>
  toolServerAccountDigest({ connectedAccount: () => account }, "mail");

const first = "11111111-1111-4111-8111-111111111111";
const second = "22222222-2222-4222-8222-222222222222";

describe("the value for a server's connected account", () => {
  // A connection that was removed and added again can start at the same generation.
  test.each([1, null])("differs between connections at generation %p", (generation) => {
    const account = (connectionId: string): Account => ({
      connectionId,
      connectionAuthorityGeneration: generation,
    });
    expect(digest(account(first))).not.toBe(digest(account(second)));
    expect(digest(account(first))).toBe(digest(account(first)));
    expect(digest(account(first))).not.toBe(digest(null));
  });

  test("differs between generations of one connection", () => {
    expect(digest({ connectionId: first, connectionAuthorityGeneration: 1 })).not.toBe(
      digest({ connectionId: first, connectionAuthorityGeneration: 2 }),
    );
  });
});
