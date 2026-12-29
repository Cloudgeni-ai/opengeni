import { expect, test } from "bun:test";
import type { Pool } from "pg";
import { endSessionsAfterPasswordReset } from "../src/auth/managed-password-reset";

function pool(query: () => Promise<{ rowCount: number }>) {
  return { query } as unknown as Pick<Pool, "query">;
}

test("sessions are ended until none is left", async () => {
  const left = [2, 1, 0];
  await endSessionsAfterPasswordReset(
    pool(async () => ({ rowCount: left.shift()! })),
    "user",
  );
  expect(left).toEqual([]);
});

test("any failure to end the sessions says that the password did change", async () => {
  for (const [error, sqlState] of [
    [Object.assign(new Error("canceling statement"), { code: "57014" }), "57014"],
    [new Error("Connection terminated unexpectedly"), "unknown"],
  ] as const) {
    const warnings: unknown[] = [];
    const failed = endSessionsAfterPasswordReset(
      pool(async () => {
        throw error;
      }),
      "user",
      (_, attributes) => warnings.push(attributes),
    );
    await expect(failed).rejects.toMatchObject({
      statusCode: 409,
      body: { code: "PASSWORD_RESET_SESSIONS_REMAIN" },
    });
    expect(warnings).toEqual([{ sqlState }]);
  }
});
