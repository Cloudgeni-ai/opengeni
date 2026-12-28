import {
  SUBSCRIPTION_PLAN_RUNTIME_ROUTINES,
  BILLING_SUBSCRIPTION_OPERATION_ROUTINES,
} from "../runtime-posture/usage-allowance-routines";
import { type AppRoleTarget, literal } from "./sql-text";

/** Subscription plans, credit promotions, trial credits and the sign-up switch. */
export function billingSwitchGrants({ role, schema }: AppRoleTarget): string {
  return `\
    -- The trial-credit kill switch setter is operator-only (migration owner).
    -- Reprovisioning repairs any accidental runtime or PUBLIC grant.
    IF to_regprocedure(format('%I.set_subscription_plan_catalog(jsonb,text,text)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %I.set_subscription_plan_catalog(jsonb,text,text) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.set_subscription_plan_catalog(jsonb,text,text) FROM %I', ${literal(schema)}, ${literal(role)});
    END IF;
    FOREACH routine_signature IN ARRAY ARRAY[${[...SUBSCRIPTION_PLAN_RUNTIME_ROUTINES, ...BILLING_SUBSCRIPTION_OPERATION_ROUTINES].map(literal).join(", ")}] LOOP
      IF to_regprocedure(format('%I.%s', ${literal(schema)}, routine_signature)) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %I.%s FROM PUBLIC', ${literal(schema)}, routine_signature);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I.%s TO %I', ${literal(schema)}, routine_signature, ${literal(role)});
      END IF;
    END LOOP;
    FOREACH routine_signature IN ARRAY ARRAY['subscription_plan_definition(text)', 'plan_period_usage(' || quote_ident(${literal(schema)}) || '.plan_credit_periods,timestamptz)', 'plan_general_balance(uuid)', 'expire_refunded_plan_credit()', 'enforce_organization_plan_seats()'] LOOP
      IF to_regprocedure('opengeni_private.' || routine_signature) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION opengeni_private.%s FROM PUBLIC', routine_signature);
        EXECUTE format('REVOKE ALL ON FUNCTION opengeni_private.%s FROM %I', routine_signature, ${literal(role)});
      END IF;
    END LOOP;
    IF to_regprocedure(format('%I.set_credit_promotion_policy(jsonb,text,text)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %I.set_credit_promotion_policy(jsonb,text,text) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.set_credit_promotion_policy(jsonb,text,text) FROM %I', ${literal(schema)}, ${literal(role)});
    END IF;
    IF to_regprocedure(
      format('%I.set_verified_signup_trial_credits_enabled(boolean,text,text)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.set_verified_signup_trial_credits_enabled(boolean, text, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.set_verified_signup_trial_credits_enabled(boolean, text, text) FROM %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
    -- The new-account sign-up switch setter is operator-only (migration owner).
    IF to_regprocedure(
      format('%I.set_managed_auth_new_signups_enabled(boolean,text,text)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.set_managed_auth_new_signups_enabled(boolean, text, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.set_managed_auth_new_signups_enabled(boolean, text, text) FROM %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
`;
}
