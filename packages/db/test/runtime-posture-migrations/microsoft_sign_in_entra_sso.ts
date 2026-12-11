import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Entra ID single sign-on: an organization's connection, domains and SSO users.
 * Authentication-tier tables read before any tenant context: FORCE RLS with
 * explicit open policies, full DML. */
export default {
  migration: "1703_microsoft_sign_in_entra_sso",
  forceRls: { fullDml: 3 },
} satisfies RuntimePostureMigration;
