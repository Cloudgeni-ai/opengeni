/**
 * During a delegation-secret rotation, verifiers accept a ring (current first,
 * then the secret being retired) while signers keep one secret. Values signed
 * under the retired secret must keep their exact meaning; anything signed
 * under neither stays refused.
 */
import { describe, expect, test } from "bun:test";
import {
  openCallingWorkspaceProof,
  signCallingWorkspaceProof,
  signDelegatedAccessToken,
  signedDelegatedAccessTokenClaims,
  verifyCallingWorkspaceProof,
  verifyDelegatedAccessToken,
} from "../src/index";

const CURRENT = "current-delegation-secret-0123456789";
const RETIRED = "retired-delegation-secret-0123456789";
const FOREIGN = "foreign-delegation-secret-0123456789";
const RING = [CURRENT, RETIRED] as const;
const NOW = 1_800_000_000;
const WORKSPACE = {
  accountId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
};

function payload(exp = NOW + 600) {
  return {
    ...WORKSPACE,
    subjectId: "service:rotation-test",
    permissions: ["codemode:call" as const],
    principalKind: "service" as const,
    exp,
  };
}

describe("delegated access tokens", () => {
  test("a token signed under the retired secret verifies against the ring", async () => {
    const token = await signDelegatedAccessToken(RETIRED, payload());
    expect(await verifyDelegatedAccessToken(CURRENT, token, NOW)).toBeNull();
    expect(await verifyDelegatedAccessToken(RING, token, NOW)).toMatchObject(payload());
    expect(await signedDelegatedAccessTokenClaims(RING, token)).toMatchObject(payload());
  });

  test("a token signed under the current secret verifies with or without the ring", async () => {
    const token = await signDelegatedAccessToken(CURRENT, payload());
    expect(await verifyDelegatedAccessToken(CURRENT, token, NOW)).toMatchObject(payload());
    expect(await verifyDelegatedAccessToken(RING, token, NOW)).toMatchObject(payload());
  });

  test("foreign and expired tokens stay refused under the ring", async () => {
    const foreign = await signDelegatedAccessToken(FOREIGN, payload());
    expect(await verifyDelegatedAccessToken(RING, foreign, NOW)).toBeNull();
    expect(await signedDelegatedAccessTokenClaims(RING, foreign)).toBeNull();
    const expired = await signDelegatedAccessToken(RETIRED, payload(NOW - 1));
    expect(await verifyDelegatedAccessToken(RING, expired, NOW)).toBeNull();
  });
});

describe("calling-workspace proofs", () => {
  test("a proof sealed under the retired secret opens as valid, not foreign", async () => {
    const proof = await signCallingWorkspaceProof(RETIRED, WORKSPACE, NOW);
    expect(await openCallingWorkspaceProof(CURRENT, proof, NOW)).toEqual({ status: "foreign" });
    expect(await openCallingWorkspaceProof(RING, proof, NOW)).toEqual({
      status: "valid",
      proof: WORKSPACE,
    });
    expect(await verifyCallingWorkspaceProof(RING, proof, NOW)).toEqual(WORKSPACE);
  });

  test("an expired proof under the retired secret is expired, so this deployment signed it", async () => {
    const proof = await signCallingWorkspaceProof(
      RETIRED,
      { ...WORKSPACE, expiresInSeconds: 60 },
      NOW,
    );
    expect(await openCallingWorkspaceProof(RING, proof, NOW + 3_600)).toEqual({
      status: "expired",
    });
    expect(await verifyCallingWorkspaceProof(RING, proof, NOW + 3_600)).toBeNull();
  });

  test("a proof under neither secret stays foreign", async () => {
    const proof = await signCallingWorkspaceProof(FOREIGN, WORKSPACE, NOW);
    expect(await openCallingWorkspaceProof(RING, proof, NOW)).toEqual({ status: "foreign" });
  });
});
