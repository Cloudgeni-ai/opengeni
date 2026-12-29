import { expect, test } from "bun:test";
import { type ApiRouteDeps, PersonalWorkspacesOffError } from "@opengeni/core";
import { SessionApprovalForbiddenError } from "@opengeni/db";
import { ACCOUNT_DENIED_CODE, ACCOUNT_DENIED_MESSAGE } from "@opengeni/db/account-denial";
import { formatErrorMessage, OpenGeniApiError } from "@opengeni/sdk";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { approvalForbiddenHttpError } from "../src/http/api-error";
import { installFallbackHandlers } from "../src/http/fallback-handlers";

/**
 * A 403 where a rule stopped the request, not a missing permission. The server
 * says which rule, and the SDK's own copy must say the same.
 */
async function refusal(error: Error): Promise<OpenGeniApiError> {
  const app = new Hono();
  app.post("/x", () => {
    throw error;
  });
  installFallbackHandlers(app, {} as ApiRouteDeps, new WeakMap(), () => undefined);
  const response = await app.request("/x", { method: "POST" });
  return new OpenGeniApiError(response.status, await response.text(), { mutation: true });
}

function serverSentence(error: OpenGeniApiError): string {
  return (JSON.parse(error.body) as { error: { message: string } }).error.message;
}

test("the SDK shows the server's sentence for each rule that refuses a request", async () => {
  const approval = approvalForbiddenHttpError(
    new SessionApprovalForbiddenError({ subjectId: "user:alice", label: null }),
  );
  const denied = new HTTPException(403, {
    message: ACCOUNT_DENIED_MESSAGE,
    cause: { allowed: false, code: ACCOUNT_DENIED_CODE },
  });
  for (const error of [new PersonalWorkspacesOffError(), approval!, denied]) {
    const refused = await refusal(error);
    expect(refused.status).toBe(403);
    expect(formatErrorMessage(refused)).toBe(serverSentence(refused));
  }
});

test("any other 403 stays neutral", async () => {
  const refused = await refusal(new HTTPException(403, { message: "rigs:manage is required" }));
  expect(formatErrorMessage(refused)).toBe("You don’t have permission to do that.");
});
