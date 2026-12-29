import { describe, expect, test } from "bun:test";
import * as Errors from "../src/errors";
import {
  describeErrorMessage,
  englishErrorMessages,
  formatErrorMessage,
  type ErrorMessageId,
} from "../src/index";
import { errorMessageFixtures } from "./error-message-fixtures";

/**
 * What `formatErrorMessage` said for each case before it was split into
 * `describeErrorMessage` and `englishErrorMessages`: [default, custom fallback].
 * Hosts compare against this copy, so it must stay byte-identical.
 */
const EXPECTED: Record<string, [string, string]> = {
  "outcome unknown": [
    "The request could not be confirmed. Check its status before retrying. Reference: req_unknown.",
    "The request could not be confirmed. Check its status before retrying. Reference: req_unknown.",
  ],
  maintenance: [
    "The service is updating. Try again in a moment.",
    "The service is updating. Try again in a moment.",
  ],
  "setup required": [
    "Private conversations are unavailable. Ask an administrator to enable them.",
    "Private conversations are unavailable. Ask an administrator to enable them.",
  ],
  "setup error": [
    "Private conversations are unavailable. Ask an administrator to enable them.",
    "Private conversations are unavailable. Ask an administrator to enable them.",
  ],
  tenancy: [
    "Private conversations are unavailable. Ask an administrator to enable them.",
    "Private conversations are unavailable. Ask an administrator to enable them.",
  ],
  "site viewer": [
    "This app's assistant is not available for this viewer.",
    "This app's assistant is not available for this viewer.",
  ],
  "site budget": [
    "This app's assistant has reached its usage limit for now.",
    "This app's assistant has reached its usage limit for now.",
  ],
  "site busy": [
    "This app's assistant is busy. Try again in a moment.",
    "This app's assistant is busy. Try again in a moment.",
  ],
  "site brake": [
    "This app's assistant is paused for visitors right now.",
    "This app's assistant is paused for visitors right now.",
  ],
  allowance: [
    "Usage limit reached. Wait for the reset or ask an administrator for more usage.",
    "Usage limit reached. Wait for the reset or ask an administrator for more usage.",
  ],
  "seat ask owner": [
    "This organization is full. Ask an organization owner to upgrade.",
    "This organization is full. Ask an organization owner to upgrade.",
  ],
  "seat ask owner enterprise": [
    "Ask an organization owner about Enterprise.",
    "Ask an organization owner about Enterprise.",
  ],
  "seat ask owner plan": [
    "Ask an organization owner to upgrade to Team.",
    "Ask an organization owner to upgrade to Team.",
  ],
  seat: [
    "Your organization has reached its seat limit. Upgrade the plan to add people.",
    "Your organization has reached its seat limit. Upgrade the plan to add people.",
  ],
  "seat enterprise": [
    "Talk to us about Enterprise to add more people.",
    "Talk to us about Enterprise to add more people.",
  ],
  "seat plan": ["Upgrade to Team to add more people.", "Upgrade to Team to add more people."],
  "seat blank label": [
    "Your organization has reached its seat limit. Upgrade the plan to add people.",
    "Your organization has reached its seat limit. Upgrade the plan to add people.",
  ],
  "list cursor": [
    "The conversation list changed. Refresh and try again.",
    "The conversation list changed. Refresh and try again.",
  ],
  unauthenticated: ["Sign in to continue.", "Sign in to continue."],
  "subscription api": [
    "Connected subscriptions are only available in the Opengeni apps. Choose a credit-billed model for API use.",
    "Connected subscriptions are only available in the Opengeni apps. Choose a credit-billed model for API use.",
  ],
  "personal workspaces off": [
    "Personal workspaces are turned off in this organization. Start new chats and schedules in a shared workspace.",
    "Personal workspaces are turned off in this organization. Start new chats and schedules in a shared workspace.",
  ],
  "approval account owner": [
    "Only the person whose own account runs this action can approve it. Ask them to approve it, or decline it.",
    "Only the person whose own account runs this action can approve it. Ask them to approve it, or decline it.",
  ],
  "organization denied": [
    "This organization can't run agents after a review. Request a review if you think this is a mistake.",
    "This organization can't run agents after a review. Request a review if you think this is a mistake.",
  ],
  forbidden: ["You don’t have permission to do that.", "You don’t have permission to do that."],
  "not found": ["The requested item is unavailable.", "The requested item is unavailable."],
  "api credits": [
    "API usage uses credits, not your plan credit. Add credits to continue.",
    "API usage uses credits, not your plan credit. Add credits to continue.",
  ],
  "own key upgrade": ["Upgrade to Pro to use your own key.", "Upgrade to Pro to use your own key."],
  "own key credits": ["Add credits to use your own key.", "Add credits to use your own key."],
  "own subscription": [
    "Upgrade to Pro to use your own subscription.",
    "Upgrade to Pro to use your own subscription.",
  ],
  "payment required": [
    "There are not enough credits to continue.",
    "There are not enough credits to continue.",
  ],
  "payment required code": [
    "There are not enough credits to continue.",
    "There are not enough credits to continue.",
  ],
  "rate limited": [
    "Too many requests. Wait a moment and try again.",
    "Too many requests. Wait a moment and try again.",
  ],
  "rate limited final": [
    "This request is unavailable. Ask an administrator for help.",
    "This request is unavailable. Ask an administrator for help.",
  ],
  "rate limited code": [
    "Too many requests. Wait a moment and try again.",
    "Too many requests. Wait a moment and try again.",
  ],
  conflict: [
    "The request conflicts with the current state. Refresh and try again.",
    "The request conflicts with the current state. Refresh and try again.",
  ],
  "bad request": [
    "The request could not be accepted. Check your input and try again.",
    "The request could not be accepted. Check your input and try again.",
  ],
  "unprocessable with reference": [
    "The request could not be accepted. Check your input and try again.",
    "The request could not be accepted. Check your input and try again.",
  ],
  timeout: [
    "The connection could not be completed. Try again later.",
    "The connection could not be completed. Try again later.",
  ],
  "too early": [
    "The connection could not be completed. Try again later.",
    "The connection could not be completed. Try again later.",
  ],
  "network final": ["The request could not be completed.", "Custom fallback."],
  "network final with reference": [
    "The request could not be completed. Reference: req_0.",
    "Custom fallback. Reference: req_0.",
  ],
  "server retryable": [
    "The service is temporarily unavailable. Try again later. Reference: req_500.",
    "The service is temporarily unavailable. Try again later. Reference: req_500.",
  ],
  "server final": [
    "The service is unavailable. Ask an administrator for help.",
    "The service is unavailable. Ask an administrator for help.",
  ],
  "unusual status": ["The request could not be completed.", "Custom fallback."],
  "insecure context": [
    "Attachments require HTTPS. Open this page over a secure connection.",
    "Attachments require HTTPS. Open this page over a secure connection.",
  ],
  "no web crypto": [
    "Attachments require secure browser cryptography. Use a supported browser over HTTPS.",
    "Attachments require secure browser cryptography. Use a supported browser over HTTPS.",
  ],
  "secure context code": [
    "Attachments require HTTPS. Open this page over a secure connection.",
    "Attachments require HTTPS. Open this page over a secure connection.",
  ],
  "contract mismatch": [
    "This page is out of date. Reload it before trying again.",
    "This page is out of date. Reload it before trying again.",
  ],
  stream: [
    "The live connection could not be restored. Refresh to check the latest state.",
    "The live connection could not be restored. Refresh to check the latest state.",
  ],
  "type error": ["The request could not be completed.", "Custom fallback."],
  string: ["The request could not be completed.", "Custom fallback."],
  null: ["The request could not be completed.", "Custom fallback."],
};

describe("error message description", () => {
  const fixtures = errorMessageFixtures(Errors);

  test("English output is unchanged for every case", () => {
    expect(fixtures.map(([name]) => name)).toEqual(Object.keys(EXPECTED));
    for (const [name, error] of fixtures) {
      expect([formatErrorMessage(error), formatErrorMessage(error, "Custom fallback.")]).toEqual(
        EXPECTED[name]!,
      );
    }
  });

  test("every sentence id is reachable and names its English text", () => {
    const seen = new Set<string>(["requestNotCompleted"] satisfies ErrorMessageId[]);
    for (const [, error] of fixtures) {
      const { id } = describeErrorMessage(error);
      if (id) seen.add(id);
    }
    const ids = Object.keys(englishErrorMessages).filter((id) => id !== "withReference");
    expect([...seen].sort()).toEqual(ids.sort());
  });

  test("a description carries the plan and reference separately from the words", () => {
    const seat = new Errors.OpenGeniApiError(
      402,
      JSON.stringify({
        error: {
          code: "seat_limit_reached",
          message: "diagnostic",
          details: { upgradePlan: "team", upgradePlanLabel: "Team" },
        },
      }),
    );
    expect(describeErrorMessage(seat)).toEqual({
      id: "upgradeToPlanForSeats",
      values: { plan: "Team" },
    });
    const failure = new Errors.OpenGeniApiError(500, "", {
      retryable: true,
      correlationId: "req_1",
    });
    expect(describeErrorMessage(failure)).toEqual({
      id: "serviceTemporarilyUnavailable",
      reference: "req_1",
    });
    expect(describeErrorMessage(new TypeError("diagnostic"))).toEqual({ id: null });
  });

  test("a plan label is inserted literally", () => {
    const seat = new Errors.OpenGeniApiError(
      402,
      JSON.stringify({
        error: {
          code: "seat_limit_reached",
          message: "diagnostic",
          details: { upgradePlan: "team", upgradePlanLabel: "Plan {reference} $&" },
        },
      }),
    );
    expect(formatErrorMessage(seat)).toBe("Upgrade to Plan {reference} $& to add more people.");
  });
});
