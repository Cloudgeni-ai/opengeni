import { SUBSCRIPTION_SNAPSHOT_VALIDATOR_ROUTINES } from "../runtime-posture/subscription-objects";
import { type AppRoleTarget, literal } from "./sql-text";

/** Private sessions: who sees them, how visibility changes and how they are forked. */
export function sessionVisibilityGrants({ role, schema }: AppRoleTarget): string {
  return `\
    -- Migration 0225 creates these target-schema-local session visibility
    -- capabilities before opengeni_app may exist. Re-converge their exact
    -- EXECUTE grants for migrate-then-provision installs without granting
    -- blanket execution on target-schema routines.
    IF to_regprocedure(
      format(
        '%I.session_private_actor_visible(uuid,uuid,uuid,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.session_private_actor_visible(uuid, uuid, uuid, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.session_private_actor_visible(uuid, uuid, uuid, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.session_reference_visible(uuid,uuid,uuid)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.session_reference_visible(uuid, uuid, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.session_reference_visible(uuid, uuid, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.session_private_actor_visible_keys()',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.session_private_actor_visible_keys() FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.session_private_actor_visible_keys() TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.transition_session_visibility(uuid,uuid,uuid,text,text,integer,text,text,integer)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.transition_session_visibility(uuid, uuid, uuid, text, text, integer, text, text, integer) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.transition_session_visibility(uuid, uuid, uuid, text, text, integer, text, text, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.session_visibility_change_blocker(uuid,uuid,uuid)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.session_visibility_change_blocker(uuid, uuid, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.session_visibility_change_blocker(uuid, uuid, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.session_visibility_foreign_authority_items(uuid,uuid,uuid)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.session_visibility_foreign_authority_items(uuid, uuid, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.session_visibility_foreign_authority_items(uuid, uuid, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.fork_session_content(uuid,uuid,uuid,text,uuid,text,text,text,integer)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.fork_session_content(uuid, uuid, uuid, text, uuid, text, text, text, integer) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.fork_session_content(uuid, uuid, uuid, text, uuid, text, text, text, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.fork_session_content(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.fork_session_content(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.fork_session_content(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.fork_session_content(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer,uuid)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.fork_session_content(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.fork_session_content(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.replay_applied_session_fork(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.replay_applied_session_fork(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.replay_applied_session_fork(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.fork_session_content_with_runtime(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer,jsonb,uuid,uuid,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.fork_session_content_with_runtime(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer, jsonb, uuid, uuid, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.fork_session_content_with_runtime(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer, jsonb, uuid, uuid, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.replay_applied_session_fork_with_runtime(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.replay_applied_session_fork_with_runtime(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.replay_applied_session_fork_with_runtime(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.session_tenancy_product_activated(uuid,integer)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.session_tenancy_product_activated(uuid, integer) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.session_tenancy_product_activated(uuid, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.session_tenancy_any_product_activation() FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.session_tenancy_any_product_activation() TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.assert_session_tenancy_quiescent(uuid, uuid, uuid, boolean) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.assert_session_tenancy_quiescent(uuid, uuid, uuid, boolean) FROM %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.get_private_session_create_policy(uuid,uuid,text)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.get_private_session_create_policy(uuid, uuid, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.get_private_session_create_policy(uuid, uuid, text) TO %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.get_organization_private_session_settings(uuid,text)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.get_organization_private_session_settings(uuid, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.get_organization_private_session_settings(uuid, text) TO %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.update_organization_private_session_settings(uuid,text,boolean,bigint,uuid)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.update_organization_private_session_settings(uuid, text, boolean, bigint, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.update_organization_private_session_settings(uuid, text, boolean, bigint, uuid) TO %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.organization_private_sessions_enabled(uuid)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.organization_private_sessions_enabled(uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.organization_private_sessions_enabled(uuid) FROM %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
`;
}

/** Creating private and agent child sessions, and subscription snapshot checks. */
export function sessionCreationGrants({ role, schema }: AppRoleTarget): string {
  return `\
    IF to_regprocedure(
      format('%I.open_private_session_create_capability(uuid,uuid,uuid,text)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.open_private_session_create_capability(uuid, uuid, uuid, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.open_private_session_create_capability(uuid, uuid, uuid, text) TO %I',
        ${literal(schema)}, ${literal(role)}
      );
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.close_private_session_create_capability(uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.close_private_session_create_capability(uuid) TO %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.open_private_child_session_create_capability(uuid,uuid,uuid,uuid,uuid,uuid,integer)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.open_private_child_session_create_capability(uuid,uuid,uuid,uuid,uuid,uuid,integer) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.open_private_child_session_create_capability(uuid,uuid,uuid,uuid,uuid,uuid,integer) TO %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
    -- 0851's migration grants the atomic agent-child creation seam only to
    -- roles that existed then; a role provisioned later needs it here too.
    IF to_regprocedure(
      format(
        '%I.create_agent_child_session(uuid,uuid,uuid,uuid,uuid,integer,jsonb)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.create_agent_child_session(uuid,uuid,uuid,uuid,uuid,integer,jsonb) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.create_agent_child_session(uuid,uuid,uuid,uuid,uuid,integer,jsonb) TO %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
    FOREACH routine_signature IN ARRAY ARRAY[${SUBSCRIPTION_SNAPSHOT_VALIDATOR_ROUTINES.map(literal).join(", ")}] LOOP
      IF to_regprocedure(format('%I.%s', ${literal(schema)}, routine_signature)) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %I.%s FROM PUBLIC', ${literal(schema)}, routine_signature);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I.%s TO %I', ${literal(schema)}, routine_signature, ${literal(role)});
      END IF;
    END LOOP;
`;
}
