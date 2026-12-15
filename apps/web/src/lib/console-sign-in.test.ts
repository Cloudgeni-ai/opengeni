import { describe, expect, test } from "bun:test";

import { CARD_VERIFICATION_RETURN_QUERY } from "@opengeni/contracts";
import { consoleSignInReturnPath } from "@opengeni/contracts/console-sign-in";
import { readCardVerificationReturn } from "@opengeni/react/app/lib/card-verification";

import {
  CONSOLE_AUTO_START_COOLDOWN_MS,
  consoleSignedOutStep,
  consoleSignInOutcome,
  consoleSignInReturnFor,
  consoleSignInStartUrl,
  parseConsoleSignInSearch,
} from "./console-sign-in";

const NOW = 1_800_000_000_000;
const step = (search: string, signedOut = false, lastAutoStartedAt: number | null = null) =>
  consoleSignedOutStep({ search, signedOut, lastAutoStartedAt, now: NOW });

describe("Console's signed-out page", () => {
  test("signs in with the app's account right away when nothing says otherwise", () => {
    expect(step("")).toBe("continue");
    expect(step("?org=4f9c2a51-7d3e-4b8a-9c61-2e5f8a7b9d10")).toBe("continue");
    expect(step("", false, NOW - CONSOLE_AUTO_START_COOLDOWN_MS)).toBe("continue");
  });

  test("never signs straight back in: after Sign out, a failed handoff, or one that just ran", () => {
    expect(step("", true)).toBe("choose");
    expect(step("?console_sign_in=failed")).toBe("choose");
    expect(step("", false, NOW - 5_000)).toBe("choose");
  });

  test("shows Console's own sign-in when handoff is unavailable or that sign-in is underway", () => {
    expect(step("?console_sign_in=unavailable")).toBe("fallback");
    expect(step("?error=signup_disabled")).toBe("fallback");
    expect(step("?error=INVALID_TOKEN", true)).toBe("fallback");
    expect(step("?mode=signup")).toBe("fallback");
  });

  test("reads the outcome Console was sent back with", () => {
    expect(consoleSignInOutcome("?console_sign_in=failed")).toBe("failed");
    expect(consoleSignInOutcome("?console_sign_in=unavailable")).toBe("unavailable");
    expect(consoleSignInOutcome("?console_sign_in=other")).toBeNull();
  });

  test("returns to the Console page it was on, with its organization", () => {
    expect(consoleSignInReturnFor("/console/sessions", "?org=abc&console_sign_in=failed")).toBe(
      "/console/sessions?org=abc",
    );
    expect(consoleSignInReturnFor("/", "")).toBe("/console");
    expect(consoleSignInReturnFor("/share/x", "?a=1")).toBe("/console");
    expect(consoleSignInStartUrl("", "/console?org=a b")).toBe(
      "/v1/console-sign-in/start?return=%2Fconsole%3Forg%3Da+b",
    );
  });

  test("a signed-out card verification return keeps its checkout and organization through sign-in", () => {
    // Stripe's default return for a card checkout, for an organization that
    // is not the person's default one.
    const organization = "4f9c2a51-7d3e-4b8a-9c61-2e5f8a7b9d10";
    const keys = CARD_VERIFICATION_RETURN_QUERY;
    const returned = consoleSignInReturnFor(
      "/billing",
      `?${keys.outcome}=success&${keys.account}=${organization}&${keys.session}=cs_test_a1B2`,
    );
    const url = new URL(returned, "https://console.opengeni.test");
    // Its organization's Usage page, which the sign-in handoff accepts as is.
    expect(url.pathname).toBe("/console/usage");
    expect(url.searchParams.get("org")).toBe(organization);
    expect(consoleSignInReturnPath(returned)).toBe(returned);
    // The page it lands on after sign-in confirms that very checkout.
    expect(readCardVerificationReturn(url.searchParams)).toEqual({
      outcome: "success",
      accountId: organization,
      checkoutSessionId: "cs_test_a1B2",
      attempt: null,
    });
    // A cancelled checkout is reported too, and nothing else rides along.
    expect(
      readCardVerificationReturn(
        new URL(
          consoleSignInReturnFor("/billing/", `?${keys.outcome}=cancelled`),
          "https://console.opengeni.test",
        ).searchParams,
      ),
    ).toEqual({ outcome: "cancelled", attempt: null });
    expect(consoleSignInReturnFor("/billing", "?checkout=success")).toBe("/console");
    expect(consoleSignInReturnFor("/billing/x", `?${keys.outcome}=success`)).toBe("/console");
  });

  test("the app page takes only text search values", () => {
    expect(
      parseConsoleSignInSearch({ console: "https://c", challenge: "x", return: "/console", y: 1 }),
    ).toEqual({ console: "https://c", challenge: "x", return: "/console" });
    expect(parseConsoleSignInSearch({ console: 5, challenge: "" })).toEqual({});
  });
});
