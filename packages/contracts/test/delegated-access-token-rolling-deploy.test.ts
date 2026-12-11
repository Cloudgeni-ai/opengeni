import { describe, expect, test } from "bun:test";

import {
  signDelegatedAccessToken,
  signedDelegatedAccessTokenClaims,
  verifyDelegatedAccessToken,
  DelegatedAccessTokenPayload,
} from "../src/index";

// Rolling deploys run a newer turn worker (the token minter) beside older API
// pods (the verifier). Production, 2026-11-21/23/30: every release that added
// a first-party MCP tool name made the older API answer the newer worker's
// first-party MCP connect with 401 credential_invalid until the API rollout
// finished, and the turn failed. These tests mint tokens exactly as a newer
// release would: same envelope and HMAC, claim values this build lacks.

const SECRET = crypto.randomUUID();
const NOW = 1_900_000_000;

async function hmac(value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return Buffer.from(signature).toString("base64url");
}

/** A token signed by a release whose vocabulary is a superset of this one. */
async function signAsNewerRelease(
  payload: Record<string, unknown>,
  prefix: "ogd_" | "ogd2_" | "ogd3_" = "ogd_",
): Promise<string> {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = await hmac(prefix === "ogd_" ? encoded : `${prefix}${encoded}`);
  return `${prefix}${encoded}.${signature}`;
}

function attemptPayload(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    accountId: "00000000-0000-4000-8000-000000000001",
    workspaceId: "00000000-0000-4000-8000-000000000002",
    subjectId: "service:agent-turn",
    permissions: ["sessions:read", "sessions:create"],
    principalKind: "agent_attempt",
    sessionId: "00000000-0000-4000-8000-000000000003",
    turnId: "00000000-0000-4000-8000-000000000004",
    attemptId: "00000000-0000-4000-8000-000000000005",
    executionGeneration: 1,
    firstPartyMcpTools: ["session_get", "future_release_tool"],
    exp: NOW + 600,
    ...extra,
  };
}

describe("delegated access token across a rolling deploy", () => {
  test("an older verifier accepts a newer minter's token and drops tool names it does not serve", async () => {
    const token = await signAsNewerRelease(attemptPayload());
    const verified = await verifyDelegatedAccessToken(SECRET, token, NOW);
    expect(verified).not.toBeNull();
    expect(verified?.firstPartyMcpTools).toEqual(["session_get"]);
    expect(verified?.attemptId).toBe("00000000-0000-4000-8000-000000000005");
    expect(await signedDelegatedAccessTokenClaims(SECRET, token)).toEqual(verified);
  });

  test("a selection of only unknown tools stays an empty selection, never the default catalog", async () => {
    const token = await signAsNewerRelease(
      attemptPayload({ firstPartyMcpTools: ["future_release_tool"] }),
    );
    const verified = await verifyDelegatedAccessToken(SECRET, token, NOW);
    expect(verified?.firstPartyMcpTools).toEqual([]);
  });

  test("unknown permissions are dropped, never widened", async () => {
    const token = await signAsNewerRelease(
      attemptPayload({ permissions: ["sessions:read", "future:permission"] }),
    );
    const verified = await verifyDelegatedAccessToken(SECRET, token, NOW);
    expect(verified?.permissions).toEqual(["sessions:read"]);
  });

  test("a token with no permission this build knows is still refused", async () => {
    const token = await signAsNewerRelease(attemptPayload({ permissions: ["future:permission"] }));
    expect(await verifyDelegatedAccessToken(SECRET, token, NOW)).toBeNull();
  });

  test("an older worker's token naming a tool this release removed still verifies", async () => {
    const token = await signAsNewerRelease(
      attemptPayload({ firstPartyMcpTools: ["retired_tool", "session_get"] }),
    );
    expect((await verifyDelegatedAccessToken(SECRET, token, NOW))?.firstPartyMcpTools).toEqual([
      "session_get",
    ]);
  });

  test("a developer-setup token keeps its ceiling when an unknown permission is dropped", async () => {
    const token = await signAsNewerRelease(
      {
        accountId: "00000000-0000-4000-8000-000000000001",
        workspaceId: "00000000-0000-4000-8000-000000000002",
        subjectId: "user:setup",
        permissions: ["workspace:read", "future:permission"],
        principalKind: "human_session",
        credentialRestriction: "developer_setup",
        exp: NOW + 600,
      },
      "ogd3_",
    );
    expect(await verifyDelegatedAccessToken(SECRET, token, NOW)).toMatchObject({
      permissions: ["workspace:read"],
      credentialRestriction: "developer_setup",
    });
  });

  test("tolerance never bypasses the signature, expiry, or other strict claims", async () => {
    const token = await signAsNewerRelease(attemptPayload());
    const [body, signature] = token.slice("ogd_".length).split(".");
    expect(await verifyDelegatedAccessToken(SECRET, `ogd_${body}.${signature}x`, NOW)).toBeNull();
    expect(await verifyDelegatedAccessToken(crypto.randomUUID(), token, NOW)).toBeNull();
    expect(await verifyDelegatedAccessToken(SECRET, token, NOW + 601)).toBeNull();
    for (const extra of [
      { principalKind: "future_principal" },
      { firstPartyMcpTools: "session_get" },
      { firstPartyMcpTools: ["session_get", 7] },
      { permissions: ["sessions:read", 7] },
      { executionGeneration: 0 },
    ]) {
      expect(
        await verifyDelegatedAccessToken(
          SECRET,
          await signAsNewerRelease(attemptPayload(extra)),
          NOW,
        ),
      ).toBeNull();
    }
    // An unknown credential restriction must fail closed under every prefix.
    for (const prefix of ["ogd_", "ogd3_"] as const) {
      expect(
        await verifyDelegatedAccessToken(
          SECRET,
          await signAsNewerRelease(
            attemptPayload({ credentialRestriction: "future_ceiling" }),
            prefix,
          ),
          NOW,
        ),
      ).toBeNull();
    }
  });

  test("minting and the shared schema stay strict about unknown values", async () => {
    const payload = attemptPayload() as unknown as DelegatedAccessTokenPayload;
    expect(DelegatedAccessTokenPayload.safeParse(payload).success).toBe(false);
    await expect(signDelegatedAccessToken(SECRET, payload)).rejects.toThrow();
  });

  test("a current token round-trips unchanged", async () => {
    const payload = attemptPayload({
      firstPartyMcpTools: ["session_get"],
    }) as unknown as DelegatedAccessTokenPayload;
    const token = await signDelegatedAccessToken(SECRET, payload);
    expect(await verifyDelegatedAccessToken(SECRET, token, NOW)).toEqual(
      DelegatedAccessTokenPayload.parse(payload),
    );
  });
});
