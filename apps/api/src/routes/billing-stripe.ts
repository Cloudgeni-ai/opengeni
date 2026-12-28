import type Stripe from "stripe";
import type { AccessContext, Permission } from "@opengeni/contracts";
import {
  getBillingCustomer,
  withRlsContext,
  getManagedAccount,
  upsertBillingCustomer,
} from "@opengeni/db";
import { managedAccounts } from "@opengeni/db/schema";
import { HTTPException } from "hono/http-exception";
import { and, eq, sql } from "drizzle-orm";
import { organizationPermissionRefusal, type ApiRouteDeps } from "@opengeni/core";
import type { Settings } from "@opengeni/config";
import { managedAuthPublicBaseUrls } from "../auth/managed-auth";
import { serializedStripeCustomer, stripeProviderForSecretKey } from "../billing-stripe-customer";
import { accountContactEmail } from "@opengeni/contracts/passkey-only-account";
import { stripeSdk } from "../stripe-sdk-loader";

/**
 * Opengeni's other public hosts a Stripe page may return to: the allowed
 * hosts (OPENGENI_BETTER_AUTH_ALLOWED_HOSTS), such as the Console host.
 */
export function billingReturnOrigins(
  settings: Pick<Settings, "publicBaseUrl" | "betterAuthAllowedHosts">,
): string[] {
  return managedAuthPublicBaseUrls(settings, undefined).map((base) => new URL(base).origin);
}

export function checkoutReturnUrl(
  publicBaseUrl: string | undefined,
  webBaseUrl: string | undefined,
  candidate: string | undefined,
  fallbackPath: string,
  field: string,
  returnOrigins: readonly string[] = [],
): string {
  if (!publicBaseUrl) {
    throw new HTTPException(500, {
      message: "OPENGENI_PUBLIC_BASE_URL is required for Stripe redirects",
    });
  }
  const base = new URL(webBaseUrl ?? publicBaseUrl);
  const fallback = new URL(fallbackPath, base).toString();
  if (!candidate) {
    return fallback;
  }
  const parsed = new URL(candidate);
  const allowedOrigins = new Set([new URL(publicBaseUrl).origin, base.origin, ...returnOrigins]);
  if (!allowedOrigins.has(parsed.origin)) {
    throw new HTTPException(400, {
      message: `${field} must use the Opengeni public${allowedOrigins.size > 1 ? " or web" : ""} origin`,
    });
  }
  return parsed.toString();
}

export async function getOrCreateStripeCustomer(
  deps: ApiRouteDeps,
  stripe: Stripe,
  context: AccessContext,
  accountId: string,
): Promise<string> {
  const provider = stripeCustomerProvider(deps);
  return await serializedStripeCustomer({
    stripe,
    provider,
    accountId,
    ...(looksLikeEmail(context.subjectLabel) ? { email: context.subjectLabel } : {}),
    locked: (run) =>
      withRlsContext(deps.db, { accountId, workspaceId: null }, async (tx) => {
        // Same account lock as credit writers. All top-up/portal/subscription
        // callers share transactional read/create/persist under this one fence.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${accountId}))`);
        // Whole-row projection keeps the billing path compatible before the
        // rolling migration adds the closure field.
        const [closed] = await tx
          .select({ id: managedAccounts.id })
          .from(managedAccounts)
          .where(
            and(
              eq(managedAccounts.id, accountId),
              sql`to_jsonb(${sql.identifier("managed_accounts")})->>'closed_by_account_deletion' is not null`,
            ),
          );
        if (closed) throw new HTTPException(404, { message: "account not found" });
        return await run({
          read: async () =>
            (await getBillingCustomer(tx, accountId, provider))?.providerCustomerId ?? null,
          account: async () => {
            const account = await getManagedAccount(tx, accountId);
            if (!account) throw new HTTPException(404, { message: "account not found" });
            return account;
          },
          save: (customer) =>
            upsertBillingCustomer(tx, {
              accountId,
              provider,
              providerCustomerId: customer.id,
              email: customer.email,
            }),
        });
      }),
  });
}

export function stripeCustomerProvider(
  input: ApiRouteDeps | Stripe.Event,
): "stripe:live" | "stripe:test" {
  if ("livemode" in input) {
    return input.livemode ? "stripe:live" : "stripe:test";
  }
  return stripeProviderForSecretKey(input.settings.stripeSecretKey);
}

export function requireSelectedAccount(
  context: AccessContext,
  requested: string | undefined,
  permission: Permission,
): string {
  const accountId = requested ?? context.defaultAccountId ?? undefined;
  if (!accountId) {
    throw new HTTPException(409, { message: "account selection is required" });
  }
  const grant = context.accountGrants.find((candidate) => candidate.accountId === accountId);
  if (
    !grant ||
    (!grant.permissions.includes(permission) && !grant.permissions.includes("account:admin"))
  ) {
    throw organizationPermissionRefusal(context, permission);
  }
  return accountId;
}

export function stripeId(value: string | { id: string } | null | undefined): string | null {
  if (!value) return null;
  return typeof value === "string" ? value : value.id;
}

export function stripeClient(deps: ApiRouteDeps): Stripe {
  if (!deps.settings.stripeSecretKey) {
    throw new HTTPException(500, { message: "Stripe secret key is not configured" });
  }
  return new (stripeSdk())(deps.settings.stripeSecretKey);
}

export function looksLikeEmail(value: string | undefined): value is string {
  // An account without an email address has a placeholder no mail reaches.
  if (!accountContactEmail(value)) return false;
  return Boolean(value && value.includes("@"));
}
