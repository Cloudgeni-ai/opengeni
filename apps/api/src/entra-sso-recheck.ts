import type { ApiRouteDeps, ManagedAuth } from "@opengeni/core";
import {
  claimDueEntraSsoUsers,
  pauseEntraSsoUser,
  settleEntraSsoCheck,
  type Database,
  type DueEntraSsoUser,
} from "@opengeni/db";
import { decryptOAuthToken, setTokenUtil } from "better-auth/oauth2";
import { sql } from "drizzle-orm";
import {
  microsoftCredentials,
  requestMicrosoftToken,
  type MicrosoftCredentials,
} from "./auth/microsoft-sign-in";

/**
 * The daily Entra SSO check (docs/entra-sso.md): about once a day each person
 * who signed in through an organization's SSO is checked with Microsoft by
 * redeeming their refresh token in their tenant. When Microsoft refuses (the
 * user was disabled, deleted, or their sessions were revoked), every session
 * of theirs ends and their personal API keys pause until they sign in with
 * Microsoft again. A Microsoft outage or a network error only retries.
 */

const PERIOD_MS = 5 * 60_000;
const BATCH = 25;
const SCOPE = "openid profile email User.Read offline_access";
/** Token errors where Microsoft refuses the person, not a transient failure. */
const REFUSALS = new Set(["invalid_grant", "interaction_required", "consent_required"]);

export type EntraSsoCheckOutcome = "allowed" | "refused" | "retry" | "not_linked";

export async function checkEntraSsoUser(
  db: Database,
  auth: ManagedAuth,
  credentials: MicrosoftCredentials,
  user: DueEntraSsoUser,
  fetchImpl: typeof fetch = fetch,
): Promise<EntraSsoCheckOutcome> {
  const context = await auth.$context;
  const account = (await context.internalAdapter.findAccounts(user.authUserId)).find(
    (candidate) =>
      candidate.providerId === "microsoft" && candidate.accountId.startsWith(`${user.tenantId}:`),
  );
  if (!account) return "not_linked";
  if (!account.refreshToken) return "refused";
  const refreshToken = await decryptOAuthToken(account.refreshToken, context);
  let response;
  try {
    response = await requestMicrosoftToken(
      credentials,
      user.tenantId,
      { grant_type: "refresh_token", refresh_token: refreshToken, scope: SCOPE },
      fetchImpl,
    );
  } catch {
    return "retry";
  }
  if (response.ok && response.body.access_token) {
    if (response.body.refresh_token) {
      await context.internalAdapter.updateAccount(account.id, {
        refreshToken: await setTokenUtil(response.body.refresh_token, context),
      });
    }
    return "allowed";
  }
  return response.status >= 400 && response.status < 500 && REFUSALS.has(response.body.error ?? "")
    ? "refused"
    : "retry";
}

export async function runEntraSsoChecks(
  deps: Pick<ApiRouteDeps, "db" | "settings" | "managedAuth" | "observability">,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const credentials = microsoftCredentials(deps.settings);
  if (!credentials || !deps.managedAuth) return 0;
  const due = await claimDueEntraSsoUsers(deps.db, BATCH);
  for (const user of due) {
    try {
      const outcome = await checkEntraSsoUser(
        deps.db,
        deps.managedAuth,
        credentials,
        user,
        fetchImpl,
      );
      if (outcome === "allowed") await settleEntraSsoCheck(deps.db, user.authUserId, "allowed");
      else if (outcome === "retry") await settleEntraSsoCheck(deps.db, user.authUserId, "retry");
      else if (outcome === "not_linked") {
        // They disconnected Microsoft from their sign-in; stop checking.
        await deps.db.execute(
          sql`delete from entra_sso_users where auth_user_id = ${user.authUserId}`,
        );
      } else {
        const ended = await pauseEntraSsoUser(deps.db, user.authUserId);
        deps.observability?.warn("Entra SSO check: Microsoft refused a person; access paused", {
          organizationId: user.accountId,
          endedSessions: ended,
        });
      }
    } catch (error) {
      await settleEntraSsoCheck(deps.db, user.authUserId, "retry").catch(() => undefined);
      deps.observability?.warn("Entra SSO check will retry", {
        organizationId: user.accountId,
        error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
      });
    }
  }
  return due.length;
}

/** Runs in the API process, which holds the Microsoft credentials. Returns a stop handle. */
export function startEntraSsoChecks(
  deps: Pick<ApiRouteDeps, "db" | "settings" | "managedAuth" | "observability">,
): { stop(): Promise<void> } | null {
  if (!microsoftCredentials(deps.settings) || !deps.managedAuth) return null;
  let running = Promise.resolve();
  let active = false;
  const tick = () => {
    if (active) return;
    active = true;
    running = runEntraSsoChecks(deps)
      .then(() => undefined)
      .catch((error: unknown) => {
        deps.observability?.warn("Entra SSO checks failed; next pass retries", {
          error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
        });
      })
      .finally(() => {
        active = false;
      });
  };
  const timer = setInterval(tick, PERIOD_MS);
  timer.unref?.();
  tick();
  return {
    stop() {
      clearInterval(timer);
      return running;
    },
  };
}
