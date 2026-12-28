import { type AppRoleTarget, literal } from "./sql-text";

/** Artifact workers have roles of their own: the runtime role loses their routines and keeps the actor check. */
export function artifactWorkerGrants({ role }: AppRoleTarget): string {
  return `\
    -- Global cross-workspace artifact workers are separate capabilities. Never
    -- let the generic tenant-scoped app role inherit them from the historical
    -- blanket grant of already-installed helpers.
    IF to_regprocedure('opengeni_private.claim_editable_artifact_live_outbox(text,integer,integer,name)') IS NOT NULL THEN
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.claim_editable_artifact_live_outbox(text, integer, integer, name) FROM %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.mark_editable_artifact_live_outbox_published(text, text, integer, name) FROM %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.renew_editable_artifact_live_outbox(text, text, integer, integer, name) FROM %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.retry_editable_artifact_live_outbox(text, text, integer, integer, text, name) FROM %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.dead_letter_editable_artifact_live_outbox(text, text, integer, text, name) FROM %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.release_editable_artifact_live_outbox(text, text, integer, name) FROM %I',
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure('opengeni_private.claim_editable_artifact_materializations(text,integer,integer,name)') IS NOT NULL THEN
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.claim_editable_artifact_materializations(text, integer, integer, name) FROM %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.renew_editable_artifact_materialization(uuid, uuid, text, text, text, integer, integer, name) FROM %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.succeed_editable_artifact_materialization(uuid, uuid, text, text, text, integer, text, text, text, bigint, text, text, timestamptz, name) FROM %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.fail_editable_artifact_materialization(uuid, uuid, text, text, text, integer, text, name) FROM %I',
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure('opengeni_private.claim_editable_artifact_conversions(text,integer,integer,name)') IS NOT NULL THEN
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.claim_editable_artifact_conversions(text, integer, integer, name) FROM %I',
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure('opengeni_private.consume_editable_artifact_live_ticket(text,name)') IS NOT NULL THEN
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.resolve_editable_artifact_ticket_data_schema(name) FROM %I',
        ${literal(role)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.put_editable_artifact_live_ticket(text, uuid, uuid, text, text, text, text, text, text, text, text, integer, text, boolean, integer, timestamptz, timestamptz, name) TO %I',
        ${literal(role)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.consume_editable_artifact_live_ticket(text, name) TO %I',
        ${literal(role)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.cleanup_expired_editable_artifact_live_tickets(integer, name) TO %I',
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure('opengeni_private.authorize_editable_artifact_actor(uuid,uuid,text,text,text,text,text,text,integer,text,text,name)') IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.authorize_editable_artifact_actor(uuid, uuid, text, text, text, text, text, text, integer, text, text, name) TO %I',
        ${literal(role)}
      );
    END IF;
`;
}
