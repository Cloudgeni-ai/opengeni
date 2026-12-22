export const SUBSCRIPTION_PLAN_MAINTENANCE_INVENTORY_ROUTINE =
  "list_subscription_plan_maintenance_accounts(integer)";

export const SUBSCRIPTION_PLAN_FREE_ANNIVERSARY_ROUTINE =
  "subscription_plan_free_anniversary(timestamp with time zone, timestamp with time zone)";

/** Read-only maintenance work checks (migrations 0730 and 0732) and the claim
 * each one previews, which fixes its owner and runtime grant. */
export const MAINTENANCE_WORK_PROBE_ROUTINES = [
  ["session_workflow_wakes_due_v1()", "claim_session_workflow_wakes(integer)", "private"],
  [
    "automatic_session_title_fanout_due_v1()",
    "claim_automatic_session_title_fanout_v1(integer)",
    "private",
  ],
  [
    "knowledge_index_due_v1(text, integer)",
    "knowledge_index_claim(text, integer, integer)",
    "target",
  ],
  [
    "site_auth_maintenance_due_v1(bigint)",
    "claim_site_auth_maintenance(bigint, integer)",
    "private",
  ],
  [
    "sandbox_lease_reaper_due_v1()",
    "reap_sandbox_leases(bigint, bigint, bigint, bigint)",
    "private",
  ],
  [
    "sandbox_idle_checkpoint_due_v1(bigint)",
    "list_idle_checkpoint_candidates(integer, bigint)",
    "private",
  ],
  ["browser_deadline_checkpoint_due_v1()", "list_browser_deadline_checkpoints(integer)", "private"],
  [
    "session_system_update_outbox_due_v1()",
    "claim_session_system_update_outbox_v2(integer)",
    "private",
  ],
  [
    "session_list_snapshots_expired_v1()",
    "reap_expired_session_list_snapshots(integer)",
    "private",
  ],
  [
    "connected_command_reconciliation_due_v1()",
    "claim_connected_machine_background_commands(uuid, integer, bigint, timestamp with time zone)",
    "private",
  ],
  [
    "connected_command_output_release_due_v1()",
    "claim_connected_command_output_releases(uuid, integer, bigint, timestamp with time zone)",
    "private",
  ],
  [
    "terminal_retained_processes_due_v1()",
    "claim_terminal_retained_processes(uuid, integer, bigint)",
    "private",
  ],
  [
    "sandbox_ended_epoch_blockers_due_v1()",
    "list_sandbox_ended_epoch_blockers(integer)",
    "private",
  ],
  [
    "sandbox_checkpoint_artifact_gc_due_v1(bigint)",
    "claim_sandbox_checkpoint_artifacts(uuid, integer, bigint)",
    "private",
  ],
] as const;

/** Private predicate projections; never runtime-readable or writable. */
export const MAINTENANCE_PROBE_SOURCES = [
  "session_workflow_wake_outbox",
  "site_auth_connections",
  "sandbox_leases",
  "sandbox_lease_holders",
  "browser_sessions",
  "session_system_update_outbox",
  "session_list_snapshots",
  "session_background_commands",
  "sandbox_retained_processes",
  "sandbox_workspace_mutation_admissions",
  "sandbox_checkpoint_artifacts",
  "rig_versions",
  "rig_changes",
  "enrollments",
  "sessions",
  "session_turns",
] as const;

export const MAINTENANCE_PROBE_TABLES = MAINTENANCE_PROBE_SOURCES.map(
  (name) => `maintenance_probe_${name}`,
);

export const MAINTENANCE_PRIVATE_TABLES = [
  ...MAINTENANCE_PROBE_TABLES,
  "maintenance_claim_capabilities",
  // Migration 1800: what each maintenance operation's claim grants.
  "maintenance_claim_grants",
];

export const MAINTENANCE_PROBE_OWNER_ROUTINES = [
  ...MAINTENANCE_PROBE_TABLES.map((name) => `${name}_sync()`),
  "maintenance_probe_output_runner_eligible_v1(uuid, uuid, text)",
  // Migration 1800: opens an operation's claim only where row security
  // applies to the owner (an invoker routine the owner's definers call).
  "maintenance_claim_open(text)",
  "maintenance_claim_wakes_inner(integer)",
  "maintenance_claim_snapshots_inner(integer)",
  "maintenance_claim_titles_inner(integer)",
  "maintenance_claim_site_auth_inner(bigint, integer)",
  "maintenance_claim_updates_inner(integer)",
  "maintenance_claim_checkpoint_gc_inner(uuid, integer, bigint)",
  "maintenance_claim_checkpoint_settle_inner(uuid, uuid, boolean, text, bigint)",
  "maintenance_claim_checkpoint_prune_inner(bigint, integer)",
  // Migration 1934: the operator's view of and way out of delete_fenced; the
  // owner alone runs them.
  "resolve_fenced_sandbox_checkpoint_artifacts_v1(text, text, text, uuid[], uuid)",
  "list_fenced_sandbox_checkpoint_artifacts_v1(uuid, integer)",
  "maintenance_claim_output_release_inner(uuid, integer, bigint, timestamp with time zone)",
  "maintenance_claim_ended_blockers_inner(integer)",
  "maintenance_claim_ended_setup_inner(integer)",
  "maintenance_inventory_retained_inner()",
  "maintenance_inventory_draining_inner()",
  "maintenance_workspace_commands_prepare_inner(uuid, uuid)",
  "maintenance_workspace_commands_prune_inner(uuid, uuid)",
  "maintenance_schedule_cleanup_claim_inner(uuid, integer, integer)",
  "maintenance_schedule_cleanup_settle_inner(uuid, uuid, text)",
  "maintenance_schedule_cleanup_connector_inner(uuid, uuid)",
  "validate_sandbox_checkpoint_refs()",
  "validate_sandbox_checkpoint_artifact_refs()",
];

/**
 * How every owner SECURITY DEFINER trigger function begins after 1968: a
 * check that refuses to run for a table whose owner lacks the function
 * owner's rights (the owner itself, a member of it, or a superuser has them).
 */
export const OWNER_TRIGGER_GUARD_PREFIX = [
  "BEGIN",
  "  -- Opengeni: an owner trigger lends its owner's rights to no other table owner.",
  "  IF NOT EXISTS (",
  "    SELECT 1 FROM pg_catalog.pg_class relation",
  "    WHERE relation.oid OPERATOR(pg_catalog.=) TG_RELID",
  "      AND pg_catalog.pg_has_role(relation.relowner, CURRENT_USER, 'USAGE')",
  "  ) THEN",
  "    RAISE EXCEPTION 'trigger % runs only on tables whose owner holds its function''s rights', TG_NAME",
  "      USING ERRCODE = '42501';",
  "  END IF;",
  "",
].join("\n");
