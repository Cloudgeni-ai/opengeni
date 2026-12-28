import type { Sql } from "postgres";
import { forgetSignupRuleAccess } from "../../src/signup-decisions";

/** The grant a later migration gives to the routines 2163 withholds, or its absence. */
export async function grantSignupRules(admin: Sql, granted: boolean): Promise<void> {
  await admin.unsafe(`${granted ? "grant" : "revoke"} execute on function
    opengeni_private.signup_rule_facts_v1(uuid,boolean),
    opengeni_private.record_signup_rule_matches_v1(uuid,text,bigint,jsonb,jsonb)
    ${granted ? "to" : "from"} opengeni_app`);
  forgetSignupRuleAccess();
}
