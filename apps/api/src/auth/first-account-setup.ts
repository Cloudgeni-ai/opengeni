import { createHash, timingSafeEqual } from "node:crypto";
import type { Settings } from "@opengeni/config";
import { MANAGED_AUTH_SETUP_CODE_REQUIRED_CODE } from "@opengeni/contracts";
import { managedAccountsExist, type Database } from "@opengeni/db";
import { APIError } from "better-auth/api";

/**
 * `OPENGENI_FIRST_ACCOUNT_SETUP_CODE`: while the deployment has no account,
 * email sign-up needs this code, so nobody who learns an allowed address and
 * the URL can create that account before the person who installed it. Once
 * any account exists the code is neither asked for nor accepted. Microsoft,
 * Google, GitHub and Apple sign-up prove the address and need no code.
 */
export type FirstAccountSetupGate = { required(): Promise<boolean> };

export function createFirstAccountSetupGate(input: {
  settings: Pick<Settings, "firstAccountSetupCode">;
  accountsExist: () => Promise<boolean>;
}): FirstAccountSetupGate {
  // Accounts are never all removed in normal use, so once one is seen the
  // code is spent for the life of this process.
  let spent = false;
  return {
    async required() {
      if (!input.settings.firstAccountSetupCode || spent) return false;
      spent = await input.accountsExist();
      return !spent;
    },
  };
}

export function createDatabaseFirstAccountSetupGate(
  db: Database,
  settings: Pick<Settings, "firstAccountSetupCode">,
): FirstAccountSetupGate {
  return createFirstAccountSetupGate({ settings, accountsExist: () => managedAccountsExist(db) });
}

export function firstAccountSetupCodeMatches(
  settings: Pick<Settings, "firstAccountSetupCode">,
  given: unknown,
): boolean {
  const expected = settings.firstAccountSetupCode;
  if (!expected || typeof given !== "string") return false;
  const digest = (value: string) => createHash("sha256").update(value.trim()).digest();
  return timingSafeEqual(digest(expected), digest(given));
}

/** Email sign-up for the first account without the right setup code. */
export class ManagedAuthSetupCodeRequiredError extends APIError {
  constructor() {
    super("FORBIDDEN", {
      code: MANAGED_AUTH_SETUP_CODE_REQUIRED_CODE,
      message: "setup code required",
    });
  }
}
