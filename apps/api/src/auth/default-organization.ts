import type { Settings } from "@opengeni/config";
import { isPasskeyOnlyAccountEmail } from "@opengeni/contracts/passkey-only-account";
import {
  findAuthUserSignInProfile,
  listSelfOrganizationInvitations,
  managedOrganizationExists,
  type Database,
} from "@opengeni/db";
import type { Observability } from "@opengeni/observability";

import {
  joinOrganizationAsMember,
  OrganizationAutoJoinNoAdminError,
  type OrganizationAutoJoinOutcome,
} from "./organization-auto-join";
import { recordManagedAccountPlacement, type AccountPlacementVia } from "./signup-funnel-metrics";

/**
 * A self-hosted deployment's default organization (OPENGENI_DEFAULT_ORGANIZATION_ID,
 * docs/deployment.md "One organization for everyone who signs in"): a person
 * who signs in with a verified email, in OPENGENI_DEFAULT_ORGANIZATION_EMAIL_DOMAINS
 * when that is set, joins it as a member through the same join Entra SSO uses,
 * so organization onboarding never makes them create one of their own. A
 * pending invitation to it keeps its role. Unset, nothing here runs a query.
 */
export type DefaultOrganizationSettings = Pick<
  Settings,
  "defaultOrganizationId" | "defaultOrganizationEmailDomains"
>;

/** What the startup check also reads: whether anything limits who can sign up. */
export type DefaultOrganizationStartupSettings = DefaultOrganizationSettings &
  Partial<Pick<Settings, "allowedUserEmails" | "managedAuthNewSignupsEnabled">>;

export type DefaultOrganizationObservability = Pick<
  Observability,
  "incrementCounter" | "info" | "warn"
>;

export type DefaultOrganizationJoinOutcome =
  | OrganizationAutoJoinOutcome
  /** No default organization is configured. */
  | "disabled"
  /** The person's email is unverified or outside the configured domains. */
  | "not_eligible"
  /** The join failed; a warning was logged and the person continues as before. */
  | "failed";

/**
 * Whether a verified email may join: any domain unless domains are
 * configured. A passkey-only account's placeholder address never does.
 */
export function defaultOrganizationEmailAllowed(
  settings: DefaultOrganizationSettings,
  email: string,
): boolean {
  if (isPasskeyOnlyAccountEmail(email)) return false;
  const domains = settings.defaultOrganizationEmailDomains;
  if (!domains) return true;
  const at = email.lastIndexOf("@");
  if (at < 1) return false;
  return domains.includes(
    email
      .slice(at + 1)
      .trim()
      .toLowerCase(),
  );
}

/**
 * Joins the person to the default organization when it applies. Never throws:
 * the sign-in or onboarding step that calls it has already succeeded.
 */
export async function joinDefaultOrganization(
  db: Database,
  settings: DefaultOrganizationSettings,
  input: { authUserId: string },
  observability?: DefaultOrganizationObservability,
  /** False when the caller logs the account's creation with where it landed instead. */
  recordJoin = true,
): Promise<DefaultOrganizationJoinOutcome> {
  const organizationId = settings.defaultOrganizationId;
  if (!organizationId) return "disabled";
  try {
    const profile = await findAuthUserSignInProfile(db, input.authUserId);
    if (!profile?.emailVerified || !defaultOrganizationEmailAllowed(settings, profile.email)) {
      return "not_eligible";
    }
    const outcome = await joinOrganizationAsMember(db, {
      organizationId,
      authUserId: input.authUserId,
      email: profile.email,
      emailVerified: true,
      name: profile.name,
      operationLabel: "opengeni:default-organization",
      acceptPendingMemberInvitation: true,
      refuseRemovedMailboxes: true,
    });
    if (outcome === "joined" && recordJoin) {
      recordManagedAccountPlacement(observability, {
        event: "organization_joined",
        authUserId: input.authUserId,
        organizationId,
        via: "default_organization",
      });
    }
    return outcome;
  } catch (error) {
    const noAdmin = error instanceof OrganizationAutoJoinNoAdminError;
    const missing =
      noAdmin && !(await managedOrganizationExists(db, organizationId).catch(() => true));
    try {
      // Fixed messages only: a database error's text can carry the email it
      // was queried with. Once a minute, since every request of a person
      // who isn't in the organization tries again.
      warnThrottled(
        observability,
        "Could not add a person to the default organization; they set up their own",
        {
          reason: missing ? "missing_organization" : noAdmin ? "no_admin" : "command_failed",
          placementOrganizationId: organizationId,
        },
      );
    } catch {
      // Logging must never change sign-in.
    }
    return "failed";
  }
}

const WARNING_INTERVAL_MS = 60_000;
const lastWarnedAt = new Map<string, number>();

function warnThrottled(
  observability: Pick<Observability, "warn"> | undefined,
  message: string,
  attributes: { reason: string; placementOrganizationId: string },
): void {
  const key = `${attributes.reason}:${attributes.placementOrganizationId}`;
  const now = Date.now();
  if (now - (lastWarnedAt.get(key) ?? -Infinity) < WARNING_INTERVAL_MS) return;
  lastWarnedAt.set(key, now);
  observability?.warn(message, attributes);
}

/**
 * Where a just-created account landed: the default organization it joined,
 * an organization whose pending invitation it holds, or none yet (it goes
 * through onboarding next). Logs the account creation line. Never throws.
 */
export async function placeNewManagedAccount(
  db: Database,
  settings: DefaultOrganizationSettings,
  input: { authUserId: string; emailVerified: boolean },
  observability?: DefaultOrganizationObservability,
): Promise<void> {
  let organizationId: string | null = null;
  let via: AccountPlacementVia = "onboarding";
  try {
    if (input.emailVerified) {
      const outcome = await joinDefaultOrganization(
        db,
        settings,
        { authUserId: input.authUserId },
        observability,
        false,
      );
      // A brand-new account already in the default organization got there
      // through this join (a concurrent sign-in of theirs may have won it).
      if (outcome === "joined" || outcome === "already_member") {
        organizationId = settings.defaultOrganizationId ?? null;
        via = "default_organization";
      } else {
        const pending = await listSelfOrganizationInvitations(db, {
          subjectId: `user:${input.authUserId}`,
          limit: 100,
        });
        const invitation =
          pending.invitations.find(
            (candidate) =>
              candidate.status === "pending" &&
              candidate.organizationId === settings.defaultOrganizationId,
          ) ?? pending.invitations.find((candidate) => candidate.status === "pending");
        if (invitation) {
          organizationId = invitation.organizationId;
          via = "invitation";
        }
      }
    }
  } catch {
    // Logged below as onboarding: placement telemetry never fails sign-up.
  }
  recordManagedAccountPlacement(observability, {
    event: "account_created",
    authUserId: input.authUserId,
    organizationId,
    via,
  });
}

/**
 * At API startup: a configured default organization that does not exist is a
 * warning, not a crash. Nobody joins it, and sign-in works as if it were unset.
 * So is one that anyone who can make an account would join: no domain list,
 * no allowed emails, and new sign-ups open (email and password sign-up is
 * always on, whatever the OAuth clients allow).
 */
export async function checkDefaultOrganizationAtStartup(
  db: Database,
  settings: DefaultOrganizationStartupSettings,
  observability?: Pick<Observability, "warn">,
): Promise<void> {
  if (!settings.defaultOrganizationId) return;
  if (
    !settings.defaultOrganizationEmailDomains &&
    !settings.allowedUserEmails &&
    settings.managedAuthNewSignupsEnabled !== false
  ) {
    observability?.warn(
      "OPENGENI_DEFAULT_ORGANIZATION_ID adds anyone who signs up with a verified email; set OPENGENI_DEFAULT_ORGANIZATION_EMAIL_DOMAINS, OPENGENI_ALLOWED_USER_EMAILS or OPENGENI_ALLOWED_USER_EMAIL_DOMAINS to limit it to your staff",
    );
  }
  try {
    if (await managedOrganizationExists(db, settings.defaultOrganizationId)) return;
    observability?.warn(
      "OPENGENI_DEFAULT_ORGANIZATION_ID names an organization that does not exist; nobody joins it until it does",
    );
  } catch {
    observability?.warn("Could not check OPENGENI_DEFAULT_ORGANIZATION_ID at startup");
  }
}
