/**
 * Applies the signup rules (signup-rules.ts) to one organization before its
 * Free credit is read, and stores what they find (migration 2163,
 * docs/signup-abuse-protection.md, "Where the rules run").
 *
 * The database says when there is something to decide: an evaluation stands for
 * at most 6 hours and ends at once when a signup, sign-in, denial, hold or
 * setting it depends on changes. Whenever nothing is stored here, for whatever
 * reason, free_plan_credit_eligible runs the SQL rules in the same transaction.
 */
import { sql } from "drizzle-orm";
import type { Database } from "./database";
import { rawRows } from "./database";
import type { SignupNetworkVelocitySettings } from "./signup-network";
import { signupPeersAt, signupRuleSettings, type StoredSignup } from "./signup-peers";
import { signupRuleMatches, type SignupDecision, type SignupRecord } from "./signup-rules";

const FACTS = "opengeni_private.signup_rule_facts_v1(uuid,boolean)";
const RECORD = "opengeni_private.record_signup_rule_matches_v1(uuid,text,bigint,jsonb,jsonb)";
/**
 * How long "not granted yet" is believed. To go back to the SQL rules, revoke
 * only the storing routine: that failure is caught below, a refused read is not.
 */
const RECHECK_MS = 60_000;
let access = { granted: false, checkedAt: Number.NEGATIVE_INFINITY };

/** For tests that change the grant. */
export function forgetSignupRuleAccess(): void {
  access = { granted: false, checkedAt: Number.NEGATIVE_INFINITY };
}

type StoredRecord = SignupRecord & { decision: SignupDecision | null };
type SignupRuleFacts = {
  now: number;
  /** The snapshot the facts were read with, handed back unread. */
  seen: string;
  settings: SignupNetworkVelocitySettings;
  slowDomainHold: boolean;
  own: StoredRecord;
  peers: StoredRecord[];
};

/** 2163 creates both routines withheld; a later migration grants them. */
async function signupRulesGranted(tx: Database): Promise<boolean> {
  if (access.granted) return true;
  const now = Date.now();
  if (now - access.checkedAt < RECHECK_MS) return false;
  const [row] = await rawRows<{ granted: boolean | null }>(
    tx,
    sql`select has_function_privilege(to_regprocedure(${FACTS})::oid, 'EXECUTE')
      and has_function_privilege(to_regprocedure(${RECORD})::oid, 'EXECUTE') as granted`,
  );
  access = { granted: row?.granted === true, checkedAt: now };
  return access.granted;
}

const stored = ({ decision, ...record }: StoredRecord): StoredSignup => ({
  record,
  history: decision ? [{ ...decision, actor: "", ruleId: "", at: 0, settingsRevision: null }] : [],
});

/**
 * Evaluates the organization if that is due. Call it inside the organization's
 * account scope, right before free_plan_credit_eligible in the same
 * transaction. `admission` marks a model call: the database records the
 * organization's first one (migration 1493).
 */
export async function evaluateSignupRules(
  tx: Database,
  accountId: string,
  options: { admission?: boolean } = {},
): Promise<void> {
  const admission = options.admission === true;
  if (!(await signupRulesGranted(tx))) {
    if (admission)
      await tx.execute(
        sql`select pg_catalog.set_config('opengeni.signup_usage_admission', 'on', true)`,
      );
    return;
  }
  const [row] = await rawRows<{ facts: SignupRuleFacts | null }>(
    tx,
    sql`select opengeni_private.signup_rule_facts_v1(${accountId}::uuid, ${admission}) as facts`,
  );
  const facts = row?.facts;
  if (!facts) return;
  try {
    const { own, peers, now, slowDomainHold } = facts;
    const matches = signupRuleMatches(
      signupRuleSettings(facts.settings),
      own,
      signupPeersAt([own, ...peers].map(stored))(now),
      now,
      slowDomainHold,
    );
    // The slow domain rule's hold ends once a colleague works, unless another
    // mail rule holds the organization too.
    const mail = matches.find((match) => match.policyVersion === "email-cluster-v1");
    const release = slowDomainHold && mail && !mail.hold ? mail.evidence : null;
    await tx.transaction(async (savepoint) => {
      await rawRows(
        savepoint as unknown as Database,
        sql`select opengeni_private.record_signup_rule_matches_v1(${accountId}::uuid, ${facts.seen},
          ${facts.settings.revision}::bigint, ${JSON.stringify(matches)}::jsonb,
          ${release ? JSON.stringify(release) : null}::jsonb)`,
      );
    });
  } catch (error) {
    // Nothing was kept, so the SQL rules decide in this transaction.
    console.warn("signup rules were not applied by the service", {
      error: error instanceof Error ? error.name : "unknown",
    });
  }
}
