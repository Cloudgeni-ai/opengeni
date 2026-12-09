import { sql } from "drizzle-orm";
import { rawRows, withAccountRls, type Database } from "./database";

/** The refusal code every agent-work admission returns for a denied account. */
export const ACCOUNT_DENIED_CODE = "account_denied";

/** What a denied account is told when agent work is refused. */
export const ACCOUNT_DENIED_MESSAGE =
  "This organization can't run agents after a review. Request a review if you think this is a mistake.";

/** Admission reads this on every turn and model call; reuse it briefly per process. */
const ACCOUNT_DENIAL_TTL_MS = 30_000;
const ACCOUNT_DENIAL_CACHE_LIMIT = 5_000;
const accountDenialCache = new Map<string, { at: number; value: Promise<boolean> }>();

/** Forget cached denials (tests). */
export function resetAccountDenialCache(): void {
  accountDenialCache.clear();
}

/**
 * Whether an organization's own promotion decision is `denied` while
 * promotion enforcement is on. A denied organization runs no agent work
 * (turns, scheduled runs, goal continuations, direct model calls); nothing it
 * owns is changed, so reversing the decision restores everything. Held,
 * verification-required and undecided organizations are unaffected, as is every
 * organization while enforcement is off. Only an explicit decision denies:
 * the automatic detector rules only hold.
 *
 * Fails open: an unreadable decision admits (and is reported through
 * `onError`), since a review decision must never block work by accident.
 */
export async function isAccountDenied(
  db: Database,
  accountId: string,
  onError?: (error: unknown) => void,
): Promise<boolean> {
  const now = Date.now();
  const cached = accountDenialCache.get(accountId);
  let value: Promise<boolean>;
  if (cached && now - cached.at < ACCOUNT_DENIAL_TTL_MS) {
    value = cached.value;
  } else {
    if (accountDenialCache.size >= ACCOUNT_DENIAL_CACHE_LIMIT) accountDenialCache.clear();
    value = readAccountDenied(db, accountId);
    accountDenialCache.set(accountId, { at: now, value });
    value.catch(() => accountDenialCache.delete(accountId));
  }
  try {
    return await value;
  } catch (error) {
    (onError ?? reportDenialReadFailure)(error);
    return false;
  }
}

async function readAccountDenied(db: Database, accountId: string): Promise<boolean> {
  const [row] = await withAccountRls(db, accountId, (tx) =>
    rawRows<{ denied: boolean }>(
      tx,
      sql`select exists (select 1 from promotion_decisions decision
            where decision.account_id = ${accountId}::uuid and decision.decision = 'denied')
          and coalesce((select enforcement.enabled from promotion_enforcement enforcement
            where enforcement.singleton), false) as denied`,
    ),
  );
  return row?.denied === true;
}

function reportDenialReadFailure(error: unknown): void {
  console.warn(
    `[account-denial] decision read failed; admitting: ${
      error instanceof Error ? error.name : typeof error
    }`,
  );
}
