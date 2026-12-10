// Unit tests for the NATS JWT v2 signing lib (the auth-callout cryptographic core).
// These assert the WIRE FORMAT correctness in isolation (no broker); the
// end-to-end "a real nats-server accepts these JWTs" proof is the
// selfhosted-auth-callout.integration.ts smoke. Together they cover both the
// encoding contract and the server-acceptance contract.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  AGENT_RESPONSE_TTL_MS,
  agentResponseTtlMs,
  decodeAuthRequest,
  mintAuthResponse,
  mintUserJwt,
  nkeys,
  parseAgentConnectionName,
  workspaceAgentPermissions,
} from "../src/index";

const WS = "11111111-1111-4111-8111-111111111111";

function freshAccountSeed(): string {
  return new TextDecoder().decode(nkeys.createAccount().getSeed());
}
function freshUserPublicKey(): string {
  return nkeys.createUser().getPublicKey();
}

/** Decode the base64url payload of a JWT segment. */
function payloadOf(jwt: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8"));
}
function headerOf(jwt: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(jwt.split(".")[0]!, "base64url").toString("utf8"));
}

function expectLegacySignature(jwt: string, seed: string): void {
  const [header, payload] = jwt.split(".");
  const input = `${header}.${payload}`;
  const signature = nkeys.fromSeed(Buffer.from(seed)).sign(Buffer.from(input));
  // Ed25519 is deterministic: the entire JWT, not just successful verification,
  // must equal the old pure-JS signer's output for the unchanged signing input.
  expect(jwt).toBe(`${input}.${Buffer.from(signature).toString("base64url")}`);
}

describe("native Ed25519 signing", () => {
  test("user, grant and denial signatures are byte-identical to nkeys across seeds and payloads", () => {
    for (let index = 0; index < 4; index++) {
      const accountSeed = freshAccountSeed();
      const userPublicKey = freshUserPublicKey();
      for (const name of ["agent", "æøå 日本語 👋", "a".repeat(2048)]) {
        const userJwt = mintUserJwt({
          accountSeed,
          userPublicKey,
          name,
          permissions: workspaceAgentPermissions(WS),
          audienceAccount: "APP",
          expiresAtSeconds: 2_000_000_000,
        });
        expectLegacySignature(userJwt, accountSeed);
        expectLegacySignature(
          mintAuthResponse({ accountSeed, userPublicKey, serverId: "server", userJwt }),
          accountSeed,
        );
        expectLegacySignature(
          mintAuthResponse({ accountSeed, userPublicKey, serverId: "server", error: "denied" }),
          accountSeed,
        );
      }
    }
  });

  test("repeated and rotated seeds always use the correct signer, including after a failed import", () => {
    const first = freshAccountSeed(),
      second = freshAccountSeed();
    const input = { userPublicKey: freshUserPublicKey(), serverId: "server", error: "denied" };
    const a = mintAuthResponse({ ...input, accountSeed: first });
    expectLegacySignature(mintAuthResponse({ ...input, accountSeed: first }), first);
    const b = mintAuthResponse({ ...input, accountSeed: second });
    expect(() => mintAuthResponse({ ...input, accountSeed: "invalid" })).toThrow();
    expectLegacySignature(mintAuthResponse({ ...input, accountSeed: second }), second);
    const aAgain = mintAuthResponse({ ...input, accountSeed: first });
    expectLegacySignature(a, first);
    expectLegacySignature(b, second);
    expectLegacySignature(aAgain, first);
    expect(payloadOf(a).iss).not.toBe(payloadOf(b).iss);
  });

  test("preserves malformed/checksum/curve-seed rejection", () => {
    const seed = freshAccountSeed();
    const corrupted = `${seed.slice(0, 10)}${seed[10] === "A" ? "B" : "A"}${seed.slice(11)}`;
    for (const accountSeed of [
      "invalid",
      corrupted,
      freshUserPublicKey(),
      new TextDecoder().decode(nkeys.createCurve().getSeed()),
    ]) {
      expect(() =>
        mintAuthResponse({
          accountSeed,
          userPublicKey: "user",
          serverId: "server",
          error: "denied",
        }),
      ).toThrow();
    }
  });
});

describe("nats-jwt encoding", () => {
  test("a user JWT has the canonical NATS v2 header + claims shape", () => {
    const accountSeed = freshAccountSeed();
    const accountPublic = nkeys.fromSeed(Buffer.from(accountSeed)).getPublicKey();
    const userPublic = freshUserPublicKey();
    const jwt = mintUserJwt({
      userPublicKey: userPublic,
      accountSeed,
      name: "agent-x",
      permissions: workspaceAgentPermissions(WS),
      audienceAccount: "APP",
      expiresAtSeconds: 2_000_000_000,
    });

    expect(headerOf(jwt)).toEqual({ typ: "JWT", alg: "ed25519-nkey" });
    const claims = payloadOf(jwt);
    expect(claims.iss).toBe(accountPublic); // signed by the account key
    expect(claims.sub).toBe(userPublic); // scoped to the requested user nkey
    expect(claims.aud).toBe("APP"); // server-config-mode placement account
    expect(claims.exp).toBe(2_000_000_000);
    const nats = claims.nats as Record<string, unknown>;
    expect(nats.type).toBe("user");
    expect(nats.version).toBe(2);
    expect(nats.pub).toEqual({ allow: [`agent.${WS}.>`] });
    expect(nats.sub).toEqual({ allow: [`agent.${WS}.>`] });
    expect(nats.resp).toEqual({ max: 1, ttl: AGENT_RESPONSE_TTL_MS * 1_000_000 });
  });

  test("the jti is the base32(SHA-512/256(claims-with-blank-jti)) NATS hash", () => {
    const accountSeed = freshAccountSeed();
    const userPublic = freshUserPublicKey();
    const jwt = mintUserJwt({
      userPublicKey: userPublic,
      accountSeed,
      name: "agent-x",
      permissions: workspaceAgentPermissions(WS),
      audienceAccount: "APP",
    });
    const claims = payloadOf(jwt);
    const jti = claims.jti as string;
    // Recompute: blank the jti, serialize, SHA-512/256, base32 (no padding).
    const withBlank = JSON.stringify({ ...claims, jti: "" });
    const digest = createHash("sha512-256").update(withBlank, "utf8").digest();
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = 0;
    let value = 0;
    let expected = "";
    for (const byte of digest) {
      value = (value << 8) | byte;
      bits += 8;
      while (bits >= 5) {
        bits -= 5;
        expected += alphabet[(value >>> bits) & 31];
      }
    }
    if (bits > 0) {
      expected += alphabet[(value << (5 - bits)) & 31];
    }
    expect(jti).toBe(expected);
    expect(jti.length).toBeGreaterThan(0);
  });

  test("the user JWT signature verifies under the account key", () => {
    const account = nkeys.createAccount();
    const accountSeed = new TextDecoder().decode(account.getSeed());
    const jwt = mintUserJwt({
      userPublicKey: freshUserPublicKey(),
      accountSeed,
      name: "agent-x",
      permissions: workspaceAgentPermissions(WS),
      audienceAccount: "APP",
    });
    const [header, payload, signature] = jwt.split(".");
    const signingInput = Buffer.from(`${header}.${payload}`, "utf8");
    const sig = Buffer.from(signature!, "base64url");
    expect(account.verify(signingInput, sig)).toBe(true);
    // A tampered payload must NOT verify.
    const tampered = Buffer.from(`${header}.${payload}x`, "utf8");
    expect(account.verify(tampered, sig)).toBe(false);
  });

  test("an authorization response carries aud=serverId and embeds the user JWT", () => {
    const accountSeed = freshAccountSeed();
    const userPublic = freshUserPublicKey();
    const userJwt = mintUserJwt({
      userPublicKey: userPublic,
      accountSeed,
      name: "agent-x",
      permissions: workspaceAgentPermissions(WS),
      audienceAccount: "APP",
    });
    const response = mintAuthResponse({
      userPublicKey: userPublic,
      serverId: "NSERVERID",
      accountSeed,
      userJwt,
    });
    const claims = payloadOf(response);
    expect(claims.aud).toBe("NSERVERID"); // the response audience is the server id
    expect(claims.sub).toBe(userPublic);
    const nats = claims.nats as Record<string, unknown>;
    expect(nats.type).toBe("authorization_response");
    expect(nats.jwt).toBe(userJwt);
    expect(nats.error).toBeUndefined();
  });

  test("a denial response carries nats.error and NO user JWT", () => {
    const accountSeed = freshAccountSeed();
    const userPublic = freshUserPublicKey();
    const response = mintAuthResponse({
      userPublicKey: userPublic,
      serverId: "NSERVERID",
      accountSeed,
      error: "invalid or expired enrollment bearer",
    });
    const nats = payloadOf(response).nats as Record<string, unknown>;
    expect(nats.error).toBe("invalid or expired enrollment bearer");
    expect(nats.jwt).toBeUndefined();
  });
});

describe("decodeAuthRequest", () => {
  test("extracts the user_nkey, server_id, and connect identity", () => {
    // Build a request-shaped JWT payload (only the payload matters to decode).
    const reqPayload = {
      nats: {
        user_nkey: "UABCDEF",
        server_id: { id: "NSERVER" },
        connect_opts: {
          auth_token: "oge_thebearer",
          user: "agentuser",
          name: "opengeni-agent/connection/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        },
      },
    };
    const fakeJwt = `h.${Buffer.from(JSON.stringify(reqPayload)).toString("base64url")}.s`;
    const decoded = decodeAuthRequest(fakeJwt);
    expect(decoded).not.toBeNull();
    expect(decoded!.userNkey).toBe("UABCDEF");
    expect(decoded!.serverId).toBe("NSERVER");
    expect(decoded!.authToken).toBe("oge_thebearer");
    expect(decoded!.user).toBe("agentuser");
    expect(decoded!.name).toBe("opengeni-agent/connection/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
  });

  test("returns null for a malformed token (no nats block / wrong segment count)", () => {
    expect(decodeAuthRequest("not-a-jwt")).toBeNull();
    const noNats = `h.${Buffer.from(JSON.stringify({ foo: 1 })).toString("base64url")}.s`;
    expect(decodeAuthRequest(noNats)).toBeNull();
  });
});

describe("workspaceAgentPermissions", () => {
  test("legacy scope answers through a response permission, never a reply-inbox grant", () => {
    const perms = workspaceAgentPermissions(WS);
    expect(perms.pub.allow).toEqual([`agent.${WS}.>`]);
    expect(perms.resp).toEqual({ max: 1, ttl: AGENT_RESPONSE_TTL_MS * 1_000_000 });
    expect(perms.sub.allow).toEqual([`agent.${WS}.>`]);
    // No deny entries needed: an allow-list IS deny-all-else. Crucially, a DIFFERENT
    // workspace's subtree is NOT in the allow list.
    const other = "22222222-2222-4222-8222-222222222222";
    expect(perms.pub.allow).not.toContain(`agent.${other}.>`);
  });

  test("scopes an authenticated runner to its exact process subtree", () => {
    const agentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const instanceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const exact = `agent.${WS}.${agentId}.connection.${instanceId}.>`;
    const perms = workspaceAgentPermissions(WS, agentId, instanceId);
    expect(perms.pub.allow).toEqual([exact]);
    expect(perms.sub.allow).toEqual([exact]);
    expect(perms.pub.allow).not.toContain(`agent.${WS}.>`);
    expect([...perms.pub.allow, ...perms.sub.allow].some((s) => s.startsWith("_INBOX"))).toBe(
      false,
    );
  });

  test("the response window outlasts every control request", () => {
    expect(agentResponseTtlMs(1_000)).toBe(AGENT_RESPONSE_TTL_MS);
    expect(agentResponseTtlMs(30 * 60_000)).toBe(35 * 60_000);
    const perms = workspaceAgentPermissions(WS, "a", "b", agentResponseTtlMs(30 * 60_000));
    expect(perms.resp).toEqual({ max: 1, ttl: 35 * 60_000 * 1_000_000 });
  });
});

describe("parseAgentConnectionName", () => {
  test("accepts only the exact Opengeni process-name shape", () => {
    const instanceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    expect(parseAgentConnectionName(`opengeni-agent/connection/${instanceId}`)).toBe(instanceId);
    expect(parseAgentConnectionName(instanceId)).toBeNull();
    expect(parseAgentConnectionName("opengeni-agent/connection/not-a-uuid")).toBeNull();
    expect(parseAgentConnectionName(`opengeni-agent/connection/${instanceId}.rpc`)).toBeNull();
  });
});
