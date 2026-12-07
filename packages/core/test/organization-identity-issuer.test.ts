import { describe, expect, test } from "bun:test";
import type { Settings } from "@opengeni/config";
import type { OrganizationIdentityIssuerKey } from "@opengeni/db";
import { publishOrganizationIdentityIssuer } from "../src/domain/organization-identity-issuer";

const accountId = "0b6f6a4e-8f1c-4a5e-9c1e-2f3a4b5c6d7e";
const key: OrganizationIdentityIssuerKey = {
  accountId,
  keyId: "current",
  algorithm: "RS256",
  publicJwk: { kty: "RSA", n: "abc", e: "AQAB" },
  privateKeyEncrypted: "never-published",
  createdAt: new Date(0),
  publishedJwks: [
    { kty: "RSA", n: "abc", e: "AQAB", kid: "current" },
    { kty: "RSA", n: "def", e: "AQAB", kid: "next" },
  ],
  nextKeyId: "next",
  previousKeyId: null,
  rotatedAt: null,
};
const settings = (extra: Partial<Settings>) =>
  ({ publicBaseUrl: "https://opengeni.internal", ...extra }) as Settings;

describe("publishing the issuer documents to a static location", () => {
  test("writes the keys, then both discovery documents, naming the static issuer", async () => {
    const written: { key: string; contentType: string; body: unknown }[] = [];
    const result = await publishOrganizationIdentityIssuer(
      settings({
        identityIssuerUrl: "https://storage.googleapis.com/acme-issuer/",
        identityIssuerBucket: "acme-issuer",
      }),
      key,
      {
        putObject: async (object) => {
          written.push({
            key: object.key,
            contentType: object.contentType,
            body: JSON.parse(new TextDecoder().decode(object.body)),
          });
        },
      },
    );
    expect(result).toEqual({ published: true, message: null });
    const issuer = `https://storage.googleapis.com/acme-issuer/v1/organizations/${accountId}/identity`;
    const prefix = `v1/organizations/${accountId}/identity`;
    expect(written.map((object) => object.key)).toEqual([
      `${prefix}/jwks.json`,
      `${prefix}/.well-known/openid-configuration`,
      `${prefix}/.well-known/oauth-authorization-server`,
    ]);
    expect(written.every((object) => object.contentType === "application/json")).toBe(true);
    expect(written[0]!.body).toEqual({
      keys: [
        { kty: "RSA", n: "abc", e: "AQAB", kid: "current", alg: "RS256", use: "sig" },
        { kty: "RSA", n: "def", e: "AQAB", kid: "next", alg: "RS256", use: "sig" },
      ],
    });
    expect(written[1]!.body).toMatchObject({ issuer, jwks_uri: `${issuer}/jwks.json` });
    // The private key never leaves Opengeni.
    expect(JSON.stringify(written)).not.toContain("never-published");
  });

  test("says what to fix when it cannot publish", async () => {
    expect(await publishOrganizationIdentityIssuer(settings({}), key, null)).toEqual({
      published: false,
      message: null,
    });
    expect(
      (await publishOrganizationIdentityIssuer(settings({ identityIssuerBucket: "b" }), key, null))
        .message,
    ).toContain("without OPENGENI_IDENTITY_ISSUER_URL");
    const configured = settings({
      identityIssuerUrl: "https://acme.blob.core.windows.net/issuer",
      identityIssuerBucket: "issuer",
    });
    expect((await publishOrganizationIdentityIssuer(configured, key, null)).message).toContain(
      "file storage is not configured",
    );
    const denied = await publishOrganizationIdentityIssuer(configured, key, {
      putObject: async () => {
        throw Object.assign(new Error("This request is not authorized"), {
          name: "AuthorizationFailure",
        });
      },
    });
    expect(denied.published).toBe(false);
    expect(denied.message).toContain("AuthorizationFailure: This request is not authorized");
    expect(denied.message).toContain("write access to that bucket");
  });
});
