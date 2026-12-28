import { expect, test } from "bun:test";
import { entraSsoTesting } from "./entra-sso";

const { mintState, readState, safeReturnPath } = entraSsoTesting;
const secret = "s".repeat(32);
const base = {
  step: "consent" as const,
  organizationId: "6a48fca4-2c53-46c1-992d-156e37f5aeb5",
  subjectId: "user:abc",
  returnPath: "/settings/organization/security",
};

test("connect state is signed, bound to its secret, and expires", () => {
  const token = mintState(secret, base);
  expect(readState(secret, token)).toMatchObject({ ...base, version: 1 });
  expect(readState("t".repeat(32), token)).toBe("invalid");
  const [payload, signature] = token.split(".");
  const tampered = Buffer.from(
    JSON.stringify({
      ...JSON.parse(Buffer.from(payload!, "base64url").toString()),
      subjectId: "user:attacker",
    }),
  ).toString("base64url");
  expect(readState(secret, `${tampered}.${signature}`)).toBe("invalid");
  expect(readState(secret, undefined)).toBe("invalid");
  expect(readState(secret, `${token}.extra`)).toBe("invalid");

  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 16 * 60_000;
    expect(readState(secret, token)).toBe("expired");
  } finally {
    Date.now = realNow;
  }
});

test("return paths stay on this app", () => {
  expect(safeReturnPath("/settings/organization/security?tab=sso&entra_sso=connected")).toBe(
    "/settings/organization/security?tab=sso",
  );
  for (const unsafe of [
    undefined,
    "",
    "https://evil.example/x",
    "//evil.example/x",
    "/\\evil.example",
    "/settings/..//evil.example/x",
    "/.//evil.example/x",
    "settings",
  ]) {
    expect(safeReturnPath(unsafe)).toBe("/");
  }
});
