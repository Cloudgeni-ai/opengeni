import { describe, expect, test } from "bun:test";
import type { ConnectionMetadata } from "@opengeni/sdk";
import {
  attemptSignInHost,
  ownLoginToUseHere,
  personalReconnectTarget,
} from "../src/components/mcp-capability-connect-flow";

const GMAIL = "https://gmailmcp.googleapis.com/mcp/v1";

function login(
  id: string,
  status: ConnectionMetadata["status"],
  overrides: Partial<ConnectionMetadata> = {},
): ConnectionMetadata {
  return {
    id,
    accountId: "account",
    workspaceId: "workspace",
    subjectId: "user:me",
    authorityId: `authority-${id}`,
    providerDomain: "gmailmcp.googleapis.com",
    kind: "oauth2",
    status,
    grantedScopes: [],
    expiresAt: null,
    lastRefreshAt: null,
    lastUsedAt: null,
    lastError: null,
    version: 1,
    metadata: { mcpUrl: GMAIL, gmailEmail: "me@example.test" },
    createdBySubjectId: "user:me",
    updatedBySubjectId: "user:me",
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  } as ConnectionMetadata;
}

describe("which own login a connector card reconnects", () => {
  test("removed duplicates never make the one remaining login ambiguous", () => {
    // Two removed duplicates and the login that needs signing in again, as
    // the connections list returns them: the card repairs that login.
    expect(
      personalReconnectTarget(
        [
          login("removed-1", "revoked"),
          login("removed-2", "revoked"),
          login("lapsed", "needs_reauth"),
        ],
        GMAIL,
      ),
    ).toEqual({ ambiguous: false, connectionId: "lapsed" });
  });

  test("with only removed logins left, the card connects a new account", () => {
    expect(personalReconnectTarget([login("removed", "revoked")], GMAIL)).toEqual({
      ambiguous: false,
      connectionId: undefined,
    });
  });

  test("two logins that still exist stay a choice for the person", () => {
    expect(
      personalReconnectTarget([login("one", "active"), login("two", "needs_reauth")], GMAIL),
    ).toEqual({ ambiguous: true });
  });

  test("workspace connections and other endpoints are not the person's login here", () => {
    expect(
      personalReconnectTarget(
        [
          login("shared", "active", { subjectId: null }),
          login("calendar", "active", {
            metadata: { mcpUrl: "https://calendarmcp.googleapis.com/mcp/v1" },
          }),
          login("mine", "error"),
        ],
        GMAIL,
      ),
    ).toEqual({ ambiguous: false, connectionId: "mine" });
  });
});

describe("which own login a card offers to use for a capability not set up here", () => {
  const elsewhere = (id: string, overrides: Partial<ConnectionMetadata> = {}) =>
    login(id, "active", { workspaceId: "elsewhere", turnedOnHere: false, ...overrides });

  test("your one working login for this endpoint, off here", () => {
    expect(ownLoginToUseHere([elsewhere("mine")], GMAIL)?.id).toBe("mine");
  });

  test("also when it is already on here: the capability still has to be set up", () => {
    expect(ownLoginToUseHere([elsewhere("on", { turnedOnHere: true })], GMAIL)?.id).toBe("on");
    expect(
      ownLoginToUseHere([login("added-here", "active", { turnedOnHere: true })], GMAIL)?.id,
    ).toBe("added-here");
  });

  test("nothing when ambiguous, lapsed, shared or another endpoint", () => {
    expect(
      ownLoginToUseHere([elsewhere("on", { turnedOnHere: true }), elsewhere("off")], GMAIL),
    ).toBeNull();
    expect(ownLoginToUseHere([elsewhere("one"), elsewhere("two")], GMAIL)).toBeNull();
    expect(ownLoginToUseHere([elsewhere("lapsed", { status: "needs_reauth" })], GMAIL)).toBeNull();
    expect(ownLoginToUseHere([elsewhere("shared", { subjectId: null })], GMAIL)).toBeNull();
    expect(
      ownLoginToUseHere([elsewhere("drive", { metadata: { mcpUrl: "https://other/mcp" } })], GMAIL),
    ).toBeNull();
    expect(ownLoginToUseHere([elsewhere("mine")], undefined)).toBeNull();
  });
});

describe("where a new connection signs in", () => {
  const SERVER = "https://mcp.example.com/mcp";
  const attempt = (url: string, fields: object = {}) =>
    ({ nextAction: { type: "authorize", url }, ...fields }) as never;

  test("names the site only when it isn't the server's own", () => {
    expect(attemptSignInHost(attempt("https://login.other.test/authorize"), SERVER)).toBe(
      "login.other.test",
    );
    expect(attemptSignInHost(attempt("https://login.example.com/authorize"), SERVER)).toBeNull();
  });

  test("an attempt for an account that exists, or without a sign-in page, names nothing", () => {
    expect(
      attemptSignInHost(attempt("https://login.other.test/a", { account: { id: "one" } }), SERVER),
    ).toBeNull();
    expect(attemptSignInHost({ nextAction: { type: "none" } } as never, SERVER)).toBeNull();
    expect(attemptSignInHost(null, SERVER)).toBeNull();
    expect(attemptSignInHost(attempt("https://login.other.test/a"), null)).toBeNull();
  });
});
