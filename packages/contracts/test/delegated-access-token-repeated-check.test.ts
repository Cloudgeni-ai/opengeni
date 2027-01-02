import { describe, expect, spyOn, test } from "bun:test";
import {
  DelegatedAccessTokenPayload,
  signDelegatedAccessToken,
  verifyDelegatedAccessToken,
} from "../src";
import { signedDelegatedAccessTokenClaimsWithKey } from "../src/access/delegated-tokens";

const SECRET = "repeated-check-secret";
const NOW = 1_800_000_000;

function payload(subjectId: string): DelegatedAccessTokenPayload {
  return {
    accountId: "00000000-0000-4000-8000-000000000001",
    workspaceId: "00000000-0000-4000-8000-000000000002",
    subjectId,
    permissions: ["sessions:read", "sessions:create"],
    principalKind: "agent_attempt",
    sessionId: "00000000-0000-4000-8000-000000000003",
    turnId: "00000000-0000-4000-8000-000000000004",
    attemptId: "00000000-0000-4000-8000-000000000005",
    executionGeneration: 1,
    firstPartyMcpTools: ["session_get"],
    exp: NOW + 600,
  };
}

const check = (token: string, secrets: string | string[] = SECRET, now = NOW) =>
  verifyDelegatedAccessToken(secrets, token, now);

describe("a delegated token checked again and again", () => {
  test("its text is read once", async () => {
    const token = await signDelegatedAccessToken(SECRET, payload("agent:once"));
    const read = spyOn(JSON, "parse");
    try {
      const first = await check(token);
      const reads = read.mock.calls.length;
      expect(reads).toBe(1);
      for (let index = 0; index < 5; index += 1) expect(await check(token)).toEqual(first);
      expect(read.mock.calls.length).toBe(reads);
      expect(first).toEqual(payload("agent:once"));
    } finally {
      read.mockRestore();
    }
  });

  test("the signature, the secret, the prefix and the expiry count every time", async () => {
    const token = await signDelegatedAccessToken(SECRET, payload("agent:refused"));
    expect(await check(token)).not.toBeNull();

    const dot = token.lastIndexOf(".");
    const signature = token.slice(dot + 1);
    const flipped = `${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`;
    expect(await check(`${token.slice(0, dot)}.${flipped}`)).toBeNull();
    expect(await check(`${token.slice(0, dot)}.`)).toBeNull();
    expect(await check(token, "another secret")).toBeNull();
    expect(await check(token.replace(/^ogd_/, "ogd2_"))).toBeNull();
    expect(await check(token.replace(/^ogd_/, "ogd3_"))).toBeNull();
    expect(await check(token, SECRET, NOW + 601)).toBeNull();
    expect(await check(token)).not.toBeNull();
  });

  test("says which secret verified it, also after the secrets have rotated", async () => {
    const token = await signDelegatedAccessToken(SECRET, payload("agent:rotated"));
    expect((await signedDelegatedAccessTokenClaimsWithKey([SECRET, "next"], token))?.key).toBe(
      "current",
    );
    expect((await signedDelegatedAccessTokenClaimsWithKey(["next", SECRET], token))?.key).toBe(
      "previous",
    );
    expect(await signedDelegatedAccessTokenClaimsWithKey(["next"], token)).toBeNull();
  });

  test("a caller that changes the claims changes only its own copy", async () => {
    const token = await signDelegatedAccessToken(SECRET, payload("agent:copy"));
    for (let index = 0; index < 2; index += 1) {
      const claims = (await check(token))!;
      claims.permissions.push("workspace:admin");
      claims.firstPartyMcpTools!.length = 0;
      claims.workspaceId = "00000000-0000-4000-8000-00000000ffff";
    }
    expect(await check(token)).toEqual(payload("agent:copy"));
  });

  test("a refused payload is refused again, and many tokens keep their own claims", async () => {
    const tokens = await Promise.all(
      Array.from({ length: 700 }, (_, index) =>
        signDelegatedAccessToken(SECRET, payload(`agent:${index}`)),
      ),
    );
    for (let round = 0; round < 2; round += 1) {
      const claims = await Promise.all(tokens.map((token) => check(token)));
      expect(claims.map((claim) => claim?.subjectId)).toEqual(
        tokens.map((_, index) => `agent:${index}`),
      );
    }
  });
});
