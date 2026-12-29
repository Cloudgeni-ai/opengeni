import { AsyncLocalStorage } from "node:async_hooks";

import { nestedPostgresSqlState } from "@opengeni/db";
import type { BetterAuthPlugin } from "better-auth";
import { APIError } from "better-auth/api";
import { getAdapter } from "better-auth/db/adapter";
import { PostgresDialect } from "kysely";
import type { Pool } from "pg";

/**
 * A password reset is the one Better Auth write that must be a transaction:
 * its link may only be used up together with the password change. Other writes
 * stay non-transactional (see `database` in managed-auth.ts). A reset runs no
 * hook that reads its uncommitted rows through another connection.
 */
const resetting = new AsyncLocalStorage<true>();

const ATTEMPTS = 5;
/** Another request is using the person's session, a deadlock, a serialization failure. */
const BUSY_STATES = new Set(["55P03", "40P01", "40001"]);

function busy(error: unknown): boolean {
  return BUSY_STATES.has(nestedPostgresSqlState(error) ?? "");
}

async function retryWhileBusy<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (attempt === ATTEMPTS || !busy(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
    }
  }
}

export async function runManagedPasswordReset<T>(
  request: Request,
  work: () => Promise<T>,
): Promise<T> {
  const reset =
    request.method === "POST" &&
    /\/reset-password\/*$/u.test(new URL(request.url, "http://localhost").pathname);
  return await (reset ? resetting.run(true, work) : work());
}

export function managedPasswordResetPlugin(pool: Pool): BetterAuthPlugin {
  return {
    id: "opengeni-password-reset",
    init: async (context) => {
      const { adapter } = context;
      const transactional = await getAdapter({
        ...context.options,
        database: { dialect: new PostgresDialect({ pool }), type: "postgres", transaction: true },
      });
      const plain = adapter.transaction.bind(adapter);
      adapter.transaction = async (work) => {
        if (!resetting.getStore()) return await plain(work);
        try {
          return await retryWhileBusy(() =>
            transactional.transaction((transaction) =>
              work({
                ...transaction,
                deleteMany: async (input) => {
                  // The other sign-in method changes lock the password's row
                  // before the sessions; take them in the same order.
                  const owner =
                    input.model === "session"
                      ? input.where.find((where) => where.field === "userId")
                      : undefined;
                  if (owner) {
                    await transaction.update({
                      model: "account",
                      where: [
                        { field: "userId", value: owner.value },
                        { field: "providerId", value: "credential" },
                      ],
                      update: { updatedAt: new Date() },
                    });
                  }
                  return await transaction.deleteMany(input);
                },
              }),
            ),
          );
        } catch (error) {
          if (!busy(error)) throw error;
          // Nothing was stored, so the same link still works.
          throw new APIError("CONFLICT", {
            code: "PASSWORD_RESET_BUSY",
            message: "Your account is busy. Wait a moment and try again.",
          });
        }
      };
    },
  };
}

/**
 * End every session once the new password is stored. A session added while one
 * delete waits for a lock is invisible to it, so repeat until none is left.
 */
export async function endSessionsAfterPasswordReset(
  pool: Pick<Pool, "query">,
  userId: string,
  warn: (message: string, attributes: Record<string, string>) => void = () => {},
): Promise<void> {
  try {
    for (let round = 0; round < 10; round += 1) {
      const { rowCount } = await retryWhileBusy(() =>
        pool.query("delete from auth_sessions where user_id = $1", [userId]),
      );
      if (!rowCount) return;
    }
  } catch (error) {
    warn("Ending sessions after a password reset failed", {
      sqlState: nestedPostgresSqlState(error) ?? "unknown",
    });
  }
  // The password did change, so the answer may not suggest the link still works.
  throw new APIError("CONFLICT", {
    code: "PASSWORD_RESET_SESSIONS_REMAIN",
    message:
      "Your password was changed, but a device may still be signed in. Reset it again to sign out every device.",
  });
}
