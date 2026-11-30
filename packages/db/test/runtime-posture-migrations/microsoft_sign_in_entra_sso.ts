import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Entra ID single sign-on: an organization's connection, domains and SSO users.
 * Authentication-tier tables without RLS (like managed_accounts), full DML. */
export default {
  migration: "1703_microsoft_sign_in_entra_sso",
  nonRls: { fullDml: 3 },
} satisfies RuntimePostureMigration;
