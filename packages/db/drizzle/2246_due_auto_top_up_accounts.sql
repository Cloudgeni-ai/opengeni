-- deployment-mode: rolling
-- Lets automatic top-up look only at the organizations that need it
-- (docs/automatic-credit-top-ups.md, "Finding organizations to top up").
-- Until now the API walked every organization, 50 a minute, so with 5,000
-- organizations a low balance could wait 100 minutes for its top-up.
--
-- due_auto_top_up_accounts_v1 returns organization ids only, in id order,
-- after p_after:
-- * p_unfinished: a payment is still in progress, or a result was not yet
--   passed on to the notifications;
-- * otherwise: automatic top-up is on, has a card, did not fail, has no
--   payment in progress, and the purchased credit may be below the
--   organization's threshold.
--
-- It decides nothing. StripeAutoTopUps.process reads everything again under
-- the organization's lock before it charges. The list may therefore name an
-- organization with nothing to do, but must never leave one out that process
-- would act on. Two rules follow:
-- * Purchased credit is the balance less the plan and promotional credit still
--   in it (credit-balances.ts, creditsMicros). What is left of a plan's credit
--   is not stored, so all of the open period's credit is taken off. Without
--   ready totals the organization is listed.
-- * An organization at its monthly cap is left out only once its notice for
--   this month and these settings exists, because process then has nothing
--   left to do. The next month, or changed settings, list it again.
--
-- Rolling: only a new routine. The previous release's readiness refuses a
-- runtime grant on a definer it does not know, so runtime EXECUTE stays
-- withheld for one release (DEFERRED_RUNTIME_PRIVATE_ROUTINES); until a later
-- migration grants it, the API walks every organization as before.
-- Where one role is both owner and runtime, it can execute it at once.
DO $migration$
DECLARE
  data_schema constant text := current_schema();
BEGIN
  INSERT INTO opengeni_private.maintenance_claim_grants (operation, capability)
  SELECT 'auto_top_up_due', pg_catalog.format('select:%I.%I', data_schema, grant_row.relation)
  FROM (VALUES
    ('billing_auto_top_up_settings'),
    ('billing_auto_top_up_operations'),
    ('billing_credit_notifications'),
    ('plan_credit_periods'),
    ('credit_debit_allocations'),
    ('credit_ledger_entries')
  ) AS grant_row(relation)
  ON CONFLICT DO NOTHING;

  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.due_auto_top_up_accounts_v1(
      p_unfinished boolean, p_after uuid, p_limit integer)
    RETURNS TABLE(account_id uuid)
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
    AS $body$
    #variable_conflict use_column
    DECLARE
      maintenance_claim uuid := opengeni_private.maintenance_claim_open('auto_top_up_due');
      after_id constant uuid := coalesce(p_after, '00000000-0000-0000-0000-000000000000');
      page_size constant integer := least(greatest(coalesce(p_limit, 0), 0), 100);
      this_month constant date := date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date;
    BEGIN
      IF p_unfinished THEN
        RETURN QUERY
        SELECT found.account_id FROM (
          (SELECT P.account_id FROM billing_auto_top_up_operations P
            WHERE P.state = 'pending' AND P.account_id > after_id
            ORDER BY P.account_id LIMIT page_size)
          UNION
          (SELECT U.account_id FROM billing_auto_top_up_operations U
            WHERE U.state <> 'pending' AND U.notification_delivered_at IS NULL
              AND U.account_id > after_id
            GROUP BY U.account_id ORDER BY U.account_id LIMIT page_size)
        ) found
        ORDER BY found.account_id LIMIT page_size;
      ELSE
        RETURN QUERY
        SELECT S.account_id
        FROM billing_auto_top_up_settings S
        LEFT JOIN credit_ledger_account_totals T ON T.account_id = S.account_id
        WHERE S.account_id > after_id
          AND S.enabled AND S.payment_method_id IS NOT NULL AND S.failure_reason IS NULL
          AND CASE
            WHEN T.ready IS NOT TRUE OR T.balance_micros < S.threshold_micros THEN true
            ELSE T.balance_micros
              - coalesce((
                  SELECT sum(greatest(P.granted_micros, G.amount_micros))
                  FROM plan_credit_periods P
                  LEFT JOIN credit_ledger_entries G ON G.id = P.grant_entry_id
                  WHERE P.account_id = S.account_id AND P.expired_at IS NULL), 0)
              - coalesce((
                  SELECT sum(greatest(G.amount_micros - coalesce((
                    SELECT sum(A.amount_micros) FROM credit_debit_allocations A
                    WHERE A.account_id = G.account_id AND A.grant_entry_id = G.id), 0), 0))
                  FROM credit_ledger_entries G
                  WHERE G.account_id = S.account_id AND G.eligible_model_ids IS NOT NULL
                    AND G.type <> 'plan_credit_grant'), 0)
              < S.threshold_micros
          END
          AND NOT EXISTS (
            SELECT 1 FROM billing_auto_top_up_operations P
            WHERE P.account_id = S.account_id AND P.state = 'pending')
          -- At the cap, and already told so. Same sums as
          -- AutoTopUpAccountStore.spent and decideAutoTopUp, same key as
          -- capReached.
          AND NOT (
            EXISTS (
              SELECT 1 FROM billing_credit_notifications N
              WHERE N.account_id = S.account_id
                AND N.operation_key = 'auto-top-up:cap:' || S.account_id || ':'
                  || to_char(this_month, 'YYYY-MM-DD') || ':' || S.revision)
            AND coalesce(S.cap_required_micros, S.amount_micros) + coalesce((
              SELECT sum(O.charge_micros) FROM billing_auto_top_up_operations O
              WHERE O.account_id = S.account_id AND O.state = 'succeeded'
                AND (O.reservation_month = this_month
                  OR date_trunc('month', O.charged_at AT TIME ZONE 'UTC') = this_month)), 0)
              > S.monthly_cap_micros)
        ORDER BY S.account_id
        LIMIT page_size;
      END IF;
      IF maintenance_claim IS NOT NULL THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim
        WHERE claim.id = maintenance_claim;
      END IF;
    END
    $body$
  $definition$, data_schema);
  REVOKE ALL ON FUNCTION opengeni_private.due_auto_top_up_accounts_v1(boolean, uuid, integer) FROM PUBLIC;
END
$migration$;
