// M-AUTH — unit tests for the auth-callout DECISION logic (validate → scoped-JWT /
// deny), in isolation from the NATS transport + a real broker. The "a real
// nats-server accepts the grant and enforces the isolation" proof is the
// test/integration/selfhosted-auth-callout.integration.ts smoke; here we assert the
// PURE decision: a valid+active bearer grants a workspace-scoped user JWT, every
// failure mode produces a SIGNED denial (never a throw, never a grant).

import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { signEnrollmentBearer } from "@opengeni/contracts";
import {
  AGENT_RESPONSE_TTL_MS,
  decodeAuthRequest,
  mintAuthResponse,
  nkeys,
} from "@opengeni/events";
import { createLogThrottle } from "@opengeni/observability";

const SECRET = "test-enrollment-signing-secret";
const WS = "11111111-1111-4111-8111-111111111111";
const AGENT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CONNECTION = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

// The active-enrollment registry the mocked getEnrollment resolves against.
const active = new Map<string, number>([[`${WS}:${AGENT}`, 1]]);
const connectionOwners = new Map<string, string>();

// `bun test` runs EVERY test file in ONE shared process, and a top-level
// `mock.module` replaces a module process-globally for the WHOLE run — it is
// installed during the collection phase, so it is live even while OTHER files'
// tests execute (regardless of file order), and `mock.restore()` in afterAll
// only helps files that run strictly after this one finishes. `@opengeni/db` is
// imported by nearly every test file (the BYO sandbox tests read enrollments
// through the real DAOs), so a naive whole-module replacement poisons them.
//
// To stay a good citizen this mock therefore: (a) spreads every real export so
// nothing becomes `undefined`, and (b) makes `getEnrollment` override ONLY this
// file's synthetic test workspace (`WS`) — any other workspace falls through to
// the REAL getEnrollment against that caller's real DB. That keeps the BYO
// tests correct even while this mock is installed. afterAll still restores the
// module for cleanliness.
const realDb = await import("@opengeni/db");
// Capture the REAL getEnrollment into a stable local BEFORE installing the mock.
// The `realDb` namespace is a live binding, so after mock.module replaces the
// module `realDb.getEnrollment` would resolve back to the stub — capturing it
// here avoids infinite self-delegation.
const realGetEnrollment = realDb.getEnrollment;
const realClaimEnrollmentConnection = realDb.claimEnrollmentConnection;
const realRecordExpired = realDb.recordEnrollmentExpiredCredentials;
const expiredDiagnostics: string[] = [];
mock.module("@opengeni/db", () => ({
  ...realDb,
  recordEnrollmentExpiredCredentials: async (
    db: never,
    input: Parameters<typeof realRecordExpired>[1],
  ) => {
    if (input.workspaceId !== WS) return realRecordExpired(db, input);
    expiredDiagnostics.push(input.enrollmentId);
  },
  getEnrollment: async (db: never, workspaceId: string, enrollmentId: string) => {
    // Only intercept this test's synthetic workspace; everyone else gets the
    // real DAO so unrelated, process-shared test files are unaffected.
    if (workspaceId !== WS) {
      return realGetEnrollment(db, workspaceId, enrollmentId);
    }
    const credentialGeneration = active.get(`${workspaceId}:${enrollmentId}`);
    return credentialGeneration === undefined
      ? null
      : ({
          id: enrollmentId,
          workspaceId,
          status: "active",
          credentialGeneration,
        } as never);
  },
  claimEnrollmentConnection: async (
    db: never,
    input: {
      workspaceId: string;
      enrollmentId: string;
      credentialGeneration: number;
      connectionInstanceId: string;
    },
  ) => {
    if (input.workspaceId !== WS) {
      return realClaimEnrollmentConnection(db, input as never);
    }
    const key = `${input.workspaceId}:${input.enrollmentId}`;
    const currentGeneration = active.get(key);
    const currentOwner = connectionOwners.get(key);
    const claimed =
      currentGeneration === input.credentialGeneration &&
      (currentOwner === undefined || currentOwner === input.connectionInstanceId);
    if (claimed) connectionOwners.set(key, input.connectionInstanceId);
    return {
      claimed,
      connectionInstanceId: claimed ? input.connectionInstanceId : (currentOwner ?? null),
      connectionGeneration: claimed ? 1 : 0,
      connectionLeaseExpiresAt: null,
    };
  },
}));

// Imported AFTER the db mock so the responder binds the mocked getEnrollment.
const {
  AUTH_CALLOUT_DENIAL_WARNING_INTERVAL_MS,
  AUTH_CALLOUT_SERVER_XKEY_HEADER,
  handleAuthorizationMessage,
  handleAuthorizationRequest,
  NATS_USER_JWT_TTL_SECONDS,
} = await import("../src/sandbox/auth-callout");

const account = nkeys.createAccount();
const ACCOUNT_SEED = new TextDecoder().decode(account.getSeed());

function deps() {
  return {
    db: {} as never,
    settings: { enrollmentSigningSecret: SECRET } as never,
    callout: { accountSeed: ACCOUNT_SEED, accountName: "APP", user: "auth", password: "p" },
  };
}

/** Build a synthetic authorization-REQUEST JWT (only the payload is decoded). */
function authRequest(authToken: string | undefined, connectionInstanceId = CONNECTION): Uint8Array {
  const userNkey = nkeys.createUser().getPublicKey();
  const payload = {
    nats: {
      user_nkey: userNkey,
      server_id: { id: "NSERVERID" },
      connect_opts: {
        ...(authToken ? { auth_token: authToken } : {}),
        name: `opengeni-agent/connection/${connectionInstanceId}`,
      },
    },
  };
  const jwt = `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;
  return Buffer.from(jwt, "utf8");
}

/** Decode the response the responder returned + report grant/deny + the user JWT. */
function readResponse(bytes: Uint8Array): { granted: boolean; error?: string; userJwt?: string } {
  const jwt = Buffer.from(bytes).toString("utf8");
  const claims = JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8"));
  const nats = claims.nats as { jwt?: string; error?: string };
  return { granted: Boolean(nats.jwt), error: nats.error, userJwt: nats.jwt };
}

afterEach(() => {
  active.clear();
  active.set(`${WS}:${AGENT}`, 1);
  connectionOwners.clear();
});

// Restore the REAL @opengeni/db so other files in this shared `bun test` process
// (notably the BYO sandbox tests that read enrollments through the real DAOs)
// are not poisoned by the getEnrollment stub above.
afterAll(() => {
  mock.restore();
});

describe("handleAuthorizationRequest", () => {
  test("a valid + active bearer GRANTS a workspace-scoped user JWT", async () => {
    const bearer = await signEnrollmentBearer(SECRET, {
      workspaceId: WS,
      agentId: AGENT,
      enrollmentId: AGENT,
      credentialGeneration: 1,
      subjectPrefix: `agent.${WS}.${AGENT}`,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const out = await handleAuthorizationRequest(deps(), authRequest(bearer));
    const res = readResponse(out);
    expect(res.granted).toBe(true);
    // The minted user JWT scopes pub/sub to ONLY this exact live process.
    const userClaims = JSON.parse(
      Buffer.from(res.userJwt!.split(".")[1]!, "base64url").toString("utf8"),
    );
    const scope = `agent.${WS}.${AGENT}.connection.${CONNECTION}.>`;
    expect(userClaims.nats.pub.allow).toEqual([scope, "$SYS.REQ.USER.INFO"]);
    expect(userClaims.nats.sub.allow).toEqual([scope]);
    // Replies go through a one-shot response permission, never an inbox grant.
    expect(userClaims.nats.resp).toEqual({ max: 1, ttl: AGENT_RESPONSE_TTL_MS * 1_000_000 });
    expect(userClaims.aud).toBe("APP");
    const now = Math.floor(Date.now() / 1000);
    expect(userClaims.exp).toBeGreaterThan(now);
    expect(userClaims.exp).toBeLessThanOrEqual(now + NATS_USER_JWT_TTL_SECONDS);
  });

  test("a MISSING bearer is denied", async () => {
    const out = await handleAuthorizationRequest(deps(), authRequest(undefined));
    const res = readResponse(out);
    expect(res.granted).toBe(false);
    expect(res.error).toMatch(/missing/i);
  });

  test("every connect decision is counted by outcome and closed reason", async () => {
    const counted: Array<Record<string, string>> = [];
    const observed = {
      ...deps(),
      observability: {
        warn: () => undefined,
        incrementCounter: (input: { name: string; labels: Record<string, string> }) => {
          if (input.name === "opengeni_machine_connect_total") counted.push(input.labels);
        },
      } as never,
    };
    await handleAuthorizationRequest(observed, authRequest(undefined));
    await handleAuthorizationRequest(observed, authRequest("oge_garbage.sig"));
    expect(counted).toEqual([
      { outcome: "denied", reason: "missing_bearer" },
      { outcome: "denied", reason: "invalid_bearer" },
    ]);
  });

  test("an INVALID bearer (bad signature) is denied", async () => {
    const out = await handleAuthorizationRequest(deps(), authRequest("oge_garbage.sig"));
    const res = readResponse(out);
    expect(res.granted).toBe(false);
    expect(res.error).toMatch(/invalid|expired/i);
  });

  test("repeated rejections of one stale bearer log once per interval with a count", async () => {
    let now = 0;
    const warnings: Array<{ message: string; attributes: Record<string, unknown> }> = [];
    const throttled = {
      ...deps(),
      observability: {
        warn: (message: string, attributes: Record<string, unknown>) =>
          warnings.push({ message, attributes }),
      } as never,
      denialWarningThrottle: createLogThrottle({
        intervalMs: AUTH_CALLOUT_DENIAL_WARNING_INTERVAL_MS,
        now: () => now,
      }),
    };
    const staleBearer = "oge_stale-machine.sig";
    // A stale machine re-dialing about once a second for a minute.
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const res = readResponse(
        await handleAuthorizationRequest(throttled, authRequest(staleBearer)),
      );
      // Throttling bounds the log only; every request is still denied.
      expect(res.granted).toBe(false);
      now += 1_000;
    }
    // A different stale machine is its own first occurrence.
    await handleAuthorizationRequest(throttled, authRequest("oge_other-machine.sig"));
    now += 1_000;
    await handleAuthorizationRequest(throttled, authRequest(staleBearer));
    expect(warnings).toEqual([
      {
        message: "auth-callout: rejected an invalid enrollment bearer",
        attributes: { reason: "invalid_bearer" },
      },
      {
        message: "auth-callout: rejected an invalid enrollment bearer",
        attributes: { reason: "invalid_bearer" },
      },
      {
        message: "auth-callout: rejected an invalid enrollment bearer",
        attributes: { reason: "invalid_bearer", suppressedCount: 59 },
      },
    ]);
    expect(JSON.stringify(warnings)).not.toContain("stale-machine");
  });

  test("an EXPIRED bearer is denied", async () => {
    expiredDiagnostics.length = 0;
    const expired = await signEnrollmentBearer(SECRET, {
      workspaceId: WS,
      agentId: AGENT,
      enrollmentId: AGENT,
      credentialGeneration: 1,
      subjectPrefix: `agent.${WS}.${AGENT}`,
      exp: Math.floor(Date.now() / 1000) - 10, // already past
    });
    const out = await handleAuthorizationRequest(deps(), authRequest(expired));
    const res = readResponse(out);
    expect(res.granted).toBe(false);
    expect(res.error).toMatch(/invalid|expired/i);
    expect(expiredDiagnostics).toEqual([AGENT]);
    expiredDiagnostics.length = 0;
    await handleAuthorizationRequest(deps(), authRequest("oge_forged.invalid"));
    expect(expiredDiagnostics).toEqual([]);
  });

  test("a REVOKED enrollment (not active) is denied even with a valid bearer", async () => {
    active.delete(`${WS}:${AGENT}`); // revoke
    const bearer = await signEnrollmentBearer(SECRET, {
      workspaceId: WS,
      agentId: AGENT,
      enrollmentId: AGENT,
      credentialGeneration: 1,
      subjectPrefix: `agent.${WS}.${AGENT}`,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const out = await handleAuthorizationRequest(deps(), authRequest(bearer));
    const res = readResponse(out);
    expect(res.granted).toBe(false);
    expect(res.error).toMatch(/not active/i);
  });

  test("an old bearer is denied after the enrollment generation advances", async () => {
    active.set(`${WS}:${AGENT}`, 2);
    const oldBearer = await signEnrollmentBearer(SECRET, {
      workspaceId: WS,
      agentId: AGENT,
      enrollmentId: AGENT,
      credentialGeneration: 1,
      subjectPrefix: `agent.${WS}.${AGENT}`,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const res = readResponse(await handleAuthorizationRequest(deps(), authRequest(oldBearer)));
    expect(res.granted).toBe(false);
    expect(res.error).toMatch(/generation/i);
  });

  test("a malformed connection name is denied before authority can be claimed", async () => {
    const bearer = await signEnrollmentBearer(SECRET, {
      workspaceId: WS,
      agentId: AGENT,
      enrollmentId: AGENT,
      credentialGeneration: 1,
      subjectPrefix: `agent.${WS}.${AGENT}`,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const res = readResponse(
      await handleAuthorizationRequest(deps(), authRequest(bearer, "not-a-valid-uuid")),
    );
    expect(res.granted).toBe(false);
    expect(res.error).toMatch(/connection instance/i);
  });

  test("a second live process cannot share one enrollment credential", async () => {
    const bearer = await signEnrollmentBearer(SECRET, {
      workspaceId: WS,
      agentId: AGENT,
      enrollmentId: AGENT,
      credentialGeneration: 1,
      subjectPrefix: `agent.${WS}.${AGENT}`,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    expect(
      readResponse(await handleAuthorizationRequest(deps(), authRequest(bearer))).granted,
    ).toBe(true);
    const successor = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const denied = readResponse(
      await handleAuthorizationRequest(deps(), authRequest(bearer, successor)),
    );
    expect(denied.granted).toBe(false);
    expect(denied.error).toMatch(/another runner/i);
  });

  test("the user JWT never outlives a sooner bearer expiration", async () => {
    const bearerExp = Math.floor(Date.now() / 1000) + 30;
    const bearer = await signEnrollmentBearer(SECRET, {
      workspaceId: WS,
      agentId: AGENT,
      enrollmentId: AGENT,
      credentialGeneration: 1,
      subjectPrefix: `agent.${WS}.${AGENT}`,
      exp: bearerExp,
    });
    const res = readResponse(await handleAuthorizationRequest(deps(), authRequest(bearer)));
    const userClaims = JSON.parse(
      Buffer.from(res.userJwt!.split(".")[1]!, "base64url").toString("utf8"),
    );
    expect(userClaims.exp).toBe(bearerExp);
  });

  test("a denial response is still a SIGNED, server-addressed auth response", async () => {
    const out = await handleAuthorizationRequest(deps(), authRequest(undefined));
    const claims = JSON.parse(
      Buffer.from(Buffer.from(out).toString("utf8").split(".")[1]!, "base64url").toString(),
    );
    expect(claims.aud).toBe("NSERVERID"); // addressed to the requesting server
    expect(claims.iss).toBe(account.getPublicKey()); // signed by the callout account
  });

  test("an undecodable request throws (left unanswered → server denies on timeout)", async () => {
    await expect(handleAuthorizationRequest(deps(), Buffer.from("not-a-jwt"))).rejects.toThrow();
  });

  // Sanity: the helpers used above behave (guards the test's own assumptions).
  test("the test's request encoder round-trips through decodeAuthRequest", () => {
    const decoded = decodeAuthRequest(Buffer.from(authRequest("oge_x")).toString("utf8"));
    expect(decoded?.authToken).toBe("oge_x");
    expect(decoded?.serverId).toBe("NSERVERID");
    expect(decoded?.name).toBe(`opengeni-agent/connection/${CONNECTION}`);
    // And mintAuthResponse is importable (the responder's dependency).
    expect(typeof mintAuthResponse).toBe("function");
  });
});

describe("handleAuthorizationMessage (xkey)", () => {
  const responderCurve = nkeys.createCurve();
  const xkeySeed = new TextDecoder().decode(responderCurve.getSeed());
  const sealedDeps = () => ({ ...deps(), callout: { ...deps().callout, xkeySeed } });
  const headersOf = (serverPublic: string) => ({
    get: (name: string) => (name === AUTH_CALLOUT_SERVER_XKEY_HEADER ? serverPublic : ""),
  });

  async function bearer() {
    return signEnrollmentBearer(SECRET, {
      workspaceId: WS,
      agentId: AGENT,
      enrollmentId: AGENT,
      credentialGeneration: 1,
      subjectPrefix: `agent.${WS}.${AGENT}`,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
  }

  test("opens a sealed request and seals the answer back to the server", async () => {
    const server = nkeys.createCurve();
    const sealed = server.seal(authRequest(await bearer()), responderCurve.getPublicKey());
    const out = await handleAuthorizationMessage(
      sealedDeps(),
      sealed,
      headersOf(server.getPublicKey()),
    );
    // Only the server can read the answer.
    expect(() => readResponse(out)).toThrow();
    const opened = server.open(out, responderCurve.getPublicKey());
    expect(opened).not.toBeNull();
    expect(readResponse(opened!).granted).toBe(true);
  });

  test("leaves a sealed request unanswered without a configured seed", async () => {
    const server = nkeys.createCurve();
    const sealed = server.seal(authRequest(await bearer()), responderCurve.getPublicKey());
    await expect(
      handleAuthorizationMessage(deps(), sealed, headersOf(server.getPublicKey())),
    ).rejects.toThrow("xkey seed");
  });

  test("leaves a request sealed to another key unanswered", async () => {
    const server = nkeys.createCurve();
    const sealed = server.seal(authRequest(await bearer()), nkeys.createCurve().getPublicKey());
    await expect(
      handleAuthorizationMessage(sealedDeps(), sealed, headersOf(server.getPublicKey())),
    ).rejects.toThrow("did not open");
  });

  test("answers an unsealed request in plain text while the server runs without xkey", async () => {
    const out = await handleAuthorizationMessage(sealedDeps(), authRequest(await bearer()));
    expect(readResponse(out).granted).toBe(true);
  });
});
