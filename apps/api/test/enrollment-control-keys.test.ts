import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createControlRequestSigner } from "@opengeni/events";
import { enrollmentControlVerificationKeys } from "../src/sandbox/enrollment";

const pem = generateKeyPairSync("ed25519")
  .privateKey.export({ format: "pem", type: "pkcs8" })
  .toString();

describe("enrollment control verification keys", () => {
  test("agents are handed the verification key once signatures are enforced", () => {
    expect(
      enrollmentControlVerificationKeys({
        selfhostedControlSigningKey: pem,
        selfhostedControlSignaturesEnforced: true,
      }),
    ).toEqual({ controlVerificationKeys: [createControlRequestSigner(pem).verificationKey] });
  });

  test("nothing is handed out while older senders may still be unsigned", () => {
    expect(
      enrollmentControlVerificationKeys({
        selfhostedControlSigningKey: pem,
        selfhostedControlSignaturesEnforced: false,
      }),
    ).toEqual({});
    expect(
      enrollmentControlVerificationKeys({
        selfhostedControlSigningKey: undefined,
        selfhostedControlSignaturesEnforced: true,
      }),
    ).toEqual({});
  });
});
