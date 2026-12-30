export const ARTIFACT_OUTBOX_CAPABILITY_ROUTINES = [
  "claim_editable_artifact_live_outbox(text, integer, integer, name)",
  "mark_editable_artifact_live_outbox_published(text, text, integer, name)",
  "renew_editable_artifact_live_outbox(text, text, integer, integer, name)",
  "retry_editable_artifact_live_outbox(text, text, integer, integer, text, name)",
  "dead_letter_editable_artifact_live_outbox(text, text, integer, text, name)",
  "release_editable_artifact_live_outbox(text, text, integer, name)",
] as const;

export const ARTIFACT_MATERIALIZER_CAPABILITY_ROUTINES = [
  "claim_editable_artifact_materializations(text, integer, integer, name)",
  // Migration 1858: the control worker's PDF conversion claim.
  "claim_editable_artifact_conversions(text, integer, integer, name)",
  "renew_editable_artifact_materialization(uuid, uuid, text, text, text, integer, integer, name)",
  "succeed_editable_artifact_materialization(uuid, uuid, text, text, text, integer, text, text, text, bigint, text, text, timestamp with time zone, name)",
  "fail_editable_artifact_materialization(uuid, uuid, text, text, text, integer, text, name)",
] as const;

export const ARTIFACT_LIVE_TICKET_CAPABILITY_ROUTINES = [
  "put_editable_artifact_live_ticket(text, uuid, uuid, text, text, text, text, text, text, text, text, integer, text, boolean, integer, timestamp with time zone, timestamp with time zone, name)",
  "consume_editable_artifact_live_ticket(text, name)",
  "cleanup_expired_editable_artifact_live_tickets(integer, name)",
] as const;

export const ARTIFACT_LIVE_TICKET_INTERNAL_ROUTINES = [
  "resolve_editable_artifact_ticket_data_schema(name)",
] as const;

export const ARTIFACT_AUTHORIZATION_CAPABILITY_ROUTINES = [
  "authorize_editable_artifact_actor(uuid, uuid, text, text, text, text, text, text, integer, text, text, name)",
] as const;

export const AUTOMATIC_SESSION_TITLE_FANOUT_RUNTIME_ROUTINES = [
  "claim_automatic_session_title_fanout_v1(integer)",
  "mark_automatic_session_title_fanout_delivered_v1(uuid, uuid)",
  "mark_automatic_session_title_fanout_failed_v1(uuid, uuid, text)",
] as const;

/**
 * SECURITY DEFINER routines in `opengeni_private` the runtime calls: the event
 * trigger dispatcher's identity-only due inventory and intake retention pass
 * (0929), the recording recovery sweep's stalled-work inventory (0930), the
 * MCP Events subscription pump's due inventory (0932), the source feed pump's
 * due inventory (0935), the recording retention sweep's due inventory (0946),
 * the lookup of whose personal machine a chat runs on (0978), the re-arm of
 * the running commands a returning runner did not answer for (0984), the
 * control worker's content-free queued-turn hold summary (0988; since 1485
 * also the turns parked waiting for subscription capacity), the API's
 * inventory of browsers an agent session holds (1002), the only writer of
 * the EU-only inference setting and its history (1060), the secret history
 * scrub's reader and cell writer (1091), the subscription
 * account-administrator grant (1103), which records a request's verified
 * account:admin proof for one transaction, agent calls' device lookup,
 * register, claim, device count, busy check and ring (1107), the lock-free
 * read of a known external identity (1172), the list of every
 * organization vault wherever it works (1218), the organization's
 * names-only member list (1211), the Slack agent update sweeper's
 * ids-only inventory of installations that send updates (1153) and the
 * recording compaction sweep's inventory of meeting tracks not yet kept
 * compact (1240), and the session storage pass's inventory of sessions with
 * content to collect and its collector of unreferenced content blobs (1359),
 * and the sandbox reaper's inventory of cold sandboxes whose chats are all
 * archived (1404), the organization-wide sandbox counts behind
 * plan-tiered sandbox limits (1475), and the deployment-wide check of
 * which Nango connections a live connection still stands for (1482), the
 * unpaid sandbox fleet counts behind the fleet limits (1486), and the
 * deployment-wide listing of live Nango rows' owners for the Nango sweep
 * (1487), and the managed warm box count fleet pressure reads (1492), and
 * the subscription needs-sign-in notice sync (1503), and the one-statement
 * lookup of the Slack event sources a shared Slack bot reaches (1552), and
 * the inbox notice sync for a blocked automation with no chat (1562), and
 * the admins' inbox notice when a member asks for a connection (1599), and
 * the deployment-wide checks for connections sharing one provider OAuth
 * grant (1611, granted with the Google family pinned by 1694), and the
 * Slack answer pump's check whether any thread waits for an answer (1711),
 * and the idle pumps' read of when their work next comes due (1714), and
 * the control worker's content-free count of automations by trigger kind
 * and status (1746), and one keyset page of an organization's shared
 * workspaces (1917), and the control worker's fold and backfill of Spend's
 * charge rollups, which returns a count (1972), and the session storage
 * pass's inventory of workspaces holding shared content and its collector of
 * shared values no session names any more (1991), and the sandbox reaper's
 * workspace archive retirement: recording a listing page's unreferenced
 * archives in the quarantine ledger, the workspaces with rows due, claiming
 * and settling a deletion, pruning tombstones and the ledger summary (2036),
 * the control worker's check of allowance balances against the credit
 * ledger, which returns totals and the workspaces that are wrong (2148),
 * its list of agents' unused browsers, ids only (2174), its list of
 * decision cards whose agent goes on without an answer, ids only (2233), its
 * list of workspaces where a search for task news may start, ids only (2288),
 * its lists of chats with code call answers (2298), old technical events (2302),
 * old model history (2303) and old tool calls (2306) to move, ids only,
 * deleting a published file for a person (2218), and the owner's list and stop
 * of automations in a chat hidden from them (2321). Each is
 * owned by its tables' owner, never PUBLIC, with a pinned search_path. Runtime
 * EXECUTE is required, except while a routine is in
 * DEFERRED_RUNTIME_PRIVATE_ROUTINES.
 * The control worker's sweep of expired Knowledge search windows is named
 * here before a migration creates it, so no older provisioner can grant it.
 */
export const RUNTIME_DEFINER_ROUTINES = [
  "list_due_event_trigger_tasks_v1(integer)",
  "list_due_event_trigger_tasks_v2(integer)",
  "sync_decision_card_pushes_v1(uuid)",
  "list_due_decision_cards_v1(integer)",
  "list_agent_task_searches_v1(integer)",
  "list_codemode_answer_work_v1(timestamp with time zone, boolean, uuid[], integer)",
  "list_session_event_file_work_v1(timestamp with time zone, boolean, uuid[], integer)",
  "list_session_history_file_work_v1(timestamp with time zone, boolean, uuid[], integer)",
  "list_session_tool_call_file_work_v1(timestamp with time zone, boolean, uuid[], integer)",
  "list_session_command_output_file_work_v1(timestamp with time zone, boolean, uuid[], integer)",
  "prune_event_intake_v1(integer, integer, integer)",
  "list_stalled_recording_work_v1(integer)",
  "list_due_mcp_event_subscriptions_v1(integer)",
  "list_due_event_source_feeds_v1(integer)",
  "list_due_recording_retention_v1(integer)",
  "session_machine_owner_subject_v1(uuid, uuid, uuid)",
  "rearm_unanswered_connected_commands(uuid, uuid, text)",
  "summarize_queued_turns_by_hold()",
  "list_agent_held_browser_sessions(integer, bigint)",
  "update_organization_inference_residency_v1(uuid, text, text, boolean, bigint, uuid)",
  "session_secret_redaction_rows_v1(uuid, uuid[], text, uuid, integer)",
  "redact_session_secret_cells_v1(uuid, text, jsonb)",
  "grant_subscription_account_administrator(jsonb)",
  "native_push_device_v2(text)",
  "register_native_push_device_v2(text, text, text, text, text, text[], text)",
  "claim_native_push_deliveries_v2(uuid, integer, integer)",
  "agent_call_device_count_v1(text, boolean)",
  "agent_call_ringing_v1(text)",
  "ring_agent_call_v1(uuid, boolean)",
  "read_external_identity_v1(uuid, text, text)",
  "list_organization_vaults_v1(uuid, jsonb)",
  "list_organization_member_names_v1(uuid)",
  "list_due_slack_agent_update_installations_v1(integer)",
  "list_organization_compute_v1(uuid, uuid, text)",
  "list_uncompacted_recording_tracks_v1(integer, text)",
  "end_agent_call_rings_v1(uuid)",
  "session_content_garbage_candidates_v1(integer)",
  "collect_session_content_garbage_v1(uuid, uuid, integer)",
  "cold_sandboxes_of_archived_chats_v1(integer, uuid, uuid, integer)",
  "organization_warm_sandbox_counts_v1(uuid, text, uuid)",
  "nango_connections_in_use_v1(text[])",
  "nango_live_connection_owners_v1(text, text, text, integer)",
  "sandbox_unpaid_fleet_v1(uuid, boolean)",
  "sandbox_fleet_warm_boxes_v1()",
  "discard_refused_session_create_v1(uuid, uuid)",
  "sync_subscription_relogin_notice_v1(uuid)",
  "claim_subscription_pool_notice_sweep_v1(integer)",
  "sync_subscription_pool_notice_v1(uuid, text, text, uuid, uuid[], text, timestamp with time zone, timestamp with time zone, text, text, text, jsonb)",
  "deliver_app_notification_v1(uuid)",
  "list_shared_slack_event_sources_v2(uuid, uuid, uuid, text)",
  "sync_scheduled_task_blocker_inbox_notice_v1(uuid)",
  "account_deletion_user_v1(text, jsonb)",
  "account_deletion_work_v1(text, jsonb)",
  "request_setup_connection_v1(uuid, uuid, text, text, text, text)",
  "oauth_grant_shared_with_live_connection_v1(uuid, text, text[], text[], text, text[], text[])",
  "oauth_grant_reauth_siblings_v1(uuid, text, text[], text[], text, text[], text[])",
  "slack_interaction_delivery_open_v1()",
  "queue_earliest_due_v1(text)",
  "summarize_automation_inventory_v1()",
  "list_organization_workspace_page_v1(uuid, timestamp with time zone, uuid, uuid[], integer)",
  "maintain_insights_usage_charge_rollups_v1(integer, boolean)",
  "maintain_activity_hours_v1()",
  "activity_model_hours_v1(uuid, timestamp with time zone, timestamp with time zone, boolean)",
  "activity_usage_hours_v1(uuid, timestamp with time zone, timestamp with time zone, text[])",
  "organization_large_compute_boxes_v1(uuid, uuid)",
  "workspace_content_garbage_candidates_v1(integer)",
  "collect_workspace_content_garbage_v1(uuid, integer)",
  "observe_sandbox_archive_objects_v1(jsonb, bigint)",
  "sandbox_archive_retirement_due_v1(bigint, bigint, integer)",
  "claim_sandbox_archive_retirements_v1(uuid, integer, bigint, bigint)",
  "settle_sandbox_archive_retirement_v1(text, uuid, boolean, text, bigint)",
  "prune_sandbox_archive_retirements_v1(bigint, integer)",
  "sandbox_archive_retirement_summary_v1(bigint, integer)",
  "check_usage_allowance_balances_v1(integer, integer)",
  "due_auto_top_up_accounts_v1(boolean, uuid, integer)",
  "signup_rule_facts_v1(uuid, boolean)",
  "record_signup_rule_matches_v1(uuid, text, bigint, jsonb, jsonb)",
  "unused_agent_browsers_v1(bigint, integer, uuid)",
  "list_verifying_rig_changes_v1(uuid, integer)",
  "load_vault_passkeys_v1(jsonb, text, integer, text, bigint, integer)",
  "delete_published_file_v1(uuid, uuid, uuid)",
  "hidden_chat_scheduled_tasks_v1(uuid, uuid, integer)",
  "stop_hidden_chat_scheduled_task_v1(uuid, uuid, uuid, text)",
  "prune_knowledge_search_windows_v1(integer)",
] as const;

/**
 * Runtime definers whose EXECUTE is withheld for one release. A release that
 * does not know a definer rejects a runtime EXECUTE grant on it, so the grant
 * (and provisioning) waits until a binary that knows it is the previous
 * release; until then readiness accepts the routine with or without runtime
 * EXECUTE. 0937 withheld the first five and 0947 granted them; 0946 withheld
 * the recording retention inventory and 0950 granted it. 0978 withholds the
 * personal-machine owner lookup; until a later migration grants it, the
 * runtime treats the lookup as unavailable and keeps the earlier behaviour.
 * 0984 withheld the connected-command re-arm the same way and 1101 granted
 * it. 0988 withheld the queued-turn hold summary and 1274 granted it.
 * 1002 withheld the held-browser inventory and 1093 granted it.
 * 1060 withheld the EU-only change function and 1210 granted it. 1091
 * withholds the secret history scrub's
 * reader and cell writer; until they are granted, a scrub reports the cells
 * only they reach as pending. 1103 withheld the subscription
 * account-administrator grant and 1149 granted it. 1107 withheld the agent
 * call routines and the native push v2 functions that carry the iOS VoIP
 * token; 1239 grants them.
 * 1172 withholds the lock-free external identity read; until it is granted,
 * authenticating an external user takes the organization membership fence
 * exclusively, as before.
 * 1218 withheld the organization vault list and 1224 the organization machine
 * and rig list; 1272 granted both.
 * 1211 withholds the names-only member list; until it is granted, members
 * get no names (as before).
 * 1153 withholds the Slack agent update sweeper's inventory; until it is
 * granted, the sweeper finds nothing and sends no update messages.
 * 1240 withheld the inventory of meeting tracks not yet kept compact, 1282
 * granted it, 1283 withheld it again and 1361 grants it.
 * 1344 withholds the end of a call's ring on the other phones; until it is
 * granted, settling a call sends no ended push and those phones ring out.
 * 1359 withheld the session content collector and its inventory and 1697
 * granted them.
 * 1404 withheld the inventory of cold sandboxes whose chats are all archived
 * and 1502 grants it.
 * 1475 withheld the organization-wide sandbox counts and 1479 granted them.
 * 1482 withheld the check of which Nango connections a live connection
 * stands for and 1487 the listing of live Nango rows' owners; 1499 granted
 * both.
 * 1486 withheld the unpaid sandbox fleet counts and 1490 granted them.
 * 1492 withheld the managed warm box count and 1575 granted it.
 * 1501 withholds the discard of a refused keyed session create; until it is
 * granted, such a shell stays (as before).
 * 1503 withholds the subscription needs-sign-in notice sync; until it is
 * granted, only a status write by the tables' owner (the definer that records
 * a model request refused after refresh, and the migration's backfill) opens
 * or resolves a notice, and the person dismisses one left after a reconnect.
 * 1552 withholds the shared Slack bot's one-statement source lookup; until it
 * is granted, a Slack callback keeps 1538's per-workspace probe.
 * 1599 withheld the admins' notice for a member's connection request and 1679
 * granted it.
 * 1711 withheld the check whether any Slack thread waits for its chat's
 * answer and 1714 the idle pumps' read of when their work next comes due;
 * 1715 granted both.
 * 1746 withholds the automation inventory summary; until it is granted, the
 * control worker does not export the opengeni_automations gauge.
 * 1972 withholds the charge rollups' fold and backfill; until it is granted,
 * the charge queues only grow, no scope becomes ready and Spend reads the
 * debits as before. Since 1977 the same routine also folds the day rollups,
 * so their two queues (call deltas and chat attribute changes) grow too.
 * 1982 withheld the organization-wide large compute box count and 1996
 * granted it.
 * 1991 withheld the workspace content collector and its inventory and 2064
 * granted them.
 * 2036 withheld the workspace archive retirement definers and 2081 granted
 * them (retirement itself stays off by default).
 * 2111 withholds the check of which subscription pools may run out and the
 * notice about one; until both are granted, nobody is told.
 * 2127 withholds the due list that also names automations with a held event;
 * until it is granted, the dispatcher uses the first version.
 * 2143 withholds queueing phone alerts about decision cards; until it is
 * granted, a card alerts no phone.
 * 2148 withholds the allowance balance check; until it is granted, balances
 * are not compared with the ledger and the worker exports none of its gauges.
 * 2246 withholds the list of organizations automatic top-up has work for;
 * until it is granted, every organization is checked in turn, as before.
 * 2163 withholds the facts the signup rules read and the record of what they
 * found; until both are granted, the SQL rules decide as before.
 * 2174 withholds the list of agents' unused browsers; until it is granted, the
 * clean-up removes none, also where it is turned on.
 * 2188 withholds the listing of sandbox environment changes being verified;
 * until it is granted, a change whose verification run was lost stays
 * verifying until someone verifies it again (as before).
 * 2217 withholds the passkey load that returns nothing when nothing changed;
 * until it is granted, every browser action loads the person's passkeys.
 * 2218 withholds deleting a published file; until it is granted, nobody is
 * offered Delete on a file.
 * 2233 withholds the list of decision cards whose agent goes on without an
 * answer; until it is granted, only the agent itself closes one that way.
 * 2288 withholds the list of workspaces where a search for task news may start;
 * until it is granted, no chat hears of a task by itself.
 * 2321 withholds the owner's list and stop of automations in a chat hidden from
 * them; until both are granted, they stay hidden from the owner, as before.
 * The Knowledge search window sweep is withheld before it exists: a later
 * migration creates it with opengeni_private.knowledge_search_windows, and
 * until a later one grants it, the control worker's sweep reports itself
 * unavailable and deletes nothing.
 */
export const DEFERRED_RUNTIME_PRIVATE_ROUTINES = [
  "session_machine_owner_subject_v1(uuid, uuid, uuid)",
  "session_secret_redaction_rows_v1(uuid, uuid[], text, uuid, integer)",
  "redact_session_secret_cells_v1(uuid, text, jsonb)",
  "list_organization_member_names_v1(uuid)",
  "list_due_slack_agent_update_installations_v1(integer)",
  "end_agent_call_rings_v1(uuid)",
  "discard_refused_session_create_v1(uuid, uuid)",
  "sync_subscription_relogin_notice_v1(uuid)",
  "claim_subscription_pool_notice_sweep_v1(integer)",
  "sync_subscription_pool_notice_v1(uuid, text, text, uuid, uuid[], text, timestamp with time zone, timestamp with time zone, text, text, text, jsonb)",
  "deliver_app_notification_v1(uuid)",
  "list_shared_slack_event_sources_v2(uuid, uuid, uuid, text)",
  "summarize_automation_inventory_v1()",
  "maintain_insights_usage_charge_rollups_v1(integer, boolean)",
  "list_due_event_trigger_tasks_v2(integer)",
  "sync_decision_card_pushes_v1(uuid)",
  "check_usage_allowance_balances_v1(integer, integer)",
  "due_auto_top_up_accounts_v1(boolean, uuid, integer)",
  "signup_rule_facts_v1(uuid, boolean)",
  "record_signup_rule_matches_v1(uuid, text, bigint, jsonb, jsonb)",
  "unused_agent_browsers_v1(bigint, integer, uuid)",
  "list_verifying_rig_changes_v1(uuid, integer)",
  "load_vault_passkeys_v1(jsonb, text, integer, text, bigint, integer)",
  "list_due_decision_cards_v1(integer)",
  "list_agent_task_searches_v1(integer)",
  "list_codemode_answer_work_v1(timestamp with time zone, boolean, uuid[], integer)",
  "list_session_event_file_work_v1(timestamp with time zone, boolean, uuid[], integer)",
  "list_session_history_file_work_v1(timestamp with time zone, boolean, uuid[], integer)",
  "list_session_tool_call_file_work_v1(timestamp with time zone, boolean, uuid[], integer)",
  "list_session_command_output_file_work_v1(timestamp with time zone, boolean, uuid[], integer)",
  "delete_published_file_v1(uuid, uuid, uuid)",
  "hidden_chat_scheduled_tasks_v1(uuid, uuid, integer)",
  "stop_hidden_chat_scheduled_task_v1(uuid, uuid, uuid, text)",
  "prune_knowledge_search_windows_v1(integer)",
] as const satisfies readonly (typeof RUNTIME_DEFINER_ROUTINES)[number][];

/**
 * Withheld routines that no shipped migration creates yet. A release names
 * one here, and may ship its dormant caller, one release before the migration
 * that creates it. The change that adds that migration removes the name: the
 * check that every private function the source calls exists allows exactly
 * these to be absent, and fails once one of them exists.
 */
export const RUNTIME_PRIVATE_ROUTINES_NOT_YET_CREATED = [
  "prune_knowledge_search_windows_v1(integer)",
] as const satisfies readonly (typeof DEFERRED_RUNTIME_PRIVATE_ROUTINES)[number][];

/**
 * The tables each runtime definer reads or writes as its owner. Once they all
 * exist, the routine must exist too. Target-schema tables are named bare,
 * `opengeni_private` tables with their schema.
 */
export const RUNTIME_DEFINER_ROUTINE_TABLES: Readonly<
  Record<(typeof RUNTIME_DEFINER_ROUTINES)[number], readonly string[]>
> = {
  "due_auto_top_up_accounts_v1(boolean, uuid, integer)": [
    "billing_auto_top_up_settings",
    "billing_auto_top_up_operations",
    "billing_credit_notifications",
    "plan_credit_periods",
    "credit_debit_allocations",
    "credit_ledger_entries",
    "credit_ledger_account_totals",
  ],
  "unused_agent_browsers_v1(bigint, integer, uuid)": [
    "browser_sessions",
    "browser_session_associations",
    "interaction_operations",
    "auth_runs",
    "sessions",
    "scheduled_tasks",
  ],
  "account_deletion_user_v1(text, jsonb)": ["account_deletion_requests"],
  "account_deletion_work_v1(text, jsonb)": ["account_deletion_requests"],
  "list_due_event_trigger_tasks_v1(integer)": ["scheduled_task_event_settings"],
  "list_due_event_trigger_tasks_v2(integer)": [
    "scheduled_task_event_inbox",
    "scheduled_task_event_settings",
  ],
  "list_due_decision_cards_v1(integer)": ["decision_cards", "sessions"],
  "list_agent_task_searches_v1(integer)": [
    "agent_task_counters",
    "agent_task_searches",
    "workspaces",
  ],
  "list_codemode_answer_work_v1(timestamp with time zone, boolean, uuid[], integer)": [
    "session_attempt_codemode_calls",
    "session_codemode_answer_files",
    "session_turns",
    "sessions",
  ],
  "list_session_event_file_work_v1(timestamp with time zone, boolean, uuid[], integer)": [
    "session_event_files",
    "session_event_storage",
    "sessions",
  ],
  "list_session_history_file_work_v1(timestamp with time zone, boolean, uuid[], integer)": [
    "session_history_files",
    "session_history_storage",
    "sessions",
  ],
  "list_session_tool_call_file_work_v1(timestamp with time zone, boolean, uuid[], integer)": [
    "session_tool_call_files",
    "session_tool_call_storage",
    "sessions",
  ],
  "list_session_command_output_file_work_v1(timestamp with time zone, boolean, uuid[], integer)": [
    "session_command_output_files",
    "session_command_output_storage",
    "sessions",
  ],
  "sync_decision_card_pushes_v1(uuid)": [
    "decision_card_alerts",
    "opengeni_private.native_push_deliveries",
    "opengeni_private.native_push_devices",
  ],
  "prune_event_intake_v1(integer, integer, integer)": ["event_deliveries", "inbound_events"],
  "list_stalled_recording_work_v1(integer)": ["recording_transcript_versions", "recordings"],
  "list_due_mcp_event_subscriptions_v1(integer)": ["mcp_event_subscriptions"],
  "list_due_event_source_feeds_v1(integer)": ["event_source_feeds"],
  "list_due_recording_retention_v1(integer)": [
    "recordings",
    "recording_transcript_versions",
    "workspaces",
  ],
  "session_machine_owner_subject_v1(uuid, uuid, uuid)": [
    "sessions",
    "sandboxes",
    "enrollments",
    "organization_memberships",
  ],
  "rearm_unanswered_connected_commands(uuid, uuid, text)": ["session_background_commands"],
  "summarize_queued_turns_by_hold()": [
    "session_turns",
    "sessions",
    "workspace_inference_controls",
    "subscription_capacity_waiters",
    "session_turn_attempts",
    "session_goals",
  ],
  "list_agent_held_browser_sessions(integer, bigint)": [
    "browser_sessions",
    "browser_session_associations",
    "sessions",
    "session_turns",
  ],
  "update_organization_inference_residency_v1(uuid, text, text, boolean, bigint, uuid)": [
    "organization_inference_residency",
    "organization_inference_residency_events",
    "organization_memberships",
    "api_keys",
  ],
  "session_secret_redaction_rows_v1(uuid, uuid[], text, uuid, integer)": [
    "task_notes",
    "task_note_write_capabilities",
    "host_export_outbox",
    "mcp_operations",
    "session_history_items_repair_audit",
  ],
  "redact_session_secret_cells_v1(uuid, text, jsonb)": [
    "sessions",
    "session_turns",
    "session_goals",
    "session_goal_revisions",
    "session_events",
    "session_message_search_texts",
    "session_content_blobs",
    "session_attempt_model_context_snapshots",
    "session_attempt_tool_catalogs",
    "session_system_updates",
    "task_notes",
    "task_note_write_capabilities",
    "host_export_outbox",
    "mcp_operations",
    "session_history_items_repair_audit",
  ],
  "grant_subscription_account_administrator(jsonb)": ["organization_memberships"],
  "native_push_device_v2(text)": ["opengeni_private.native_push_devices", "auth_sessions"],
  "register_native_push_device_v2(text, text, text, text, text, text[], text)": [
    "opengeni_private.native_push_devices",
    "auth_sessions",
  ],
  "claim_native_push_deliveries_v2(uuid, integer, integer)": [
    "opengeni_private.native_push_deliveries",
    "opengeni_private.native_push_devices",
  ],
  "agent_call_device_count_v1(text, boolean)": [
    "opengeni_private.native_push_devices",
    "auth_sessions",
  ],
  "agent_call_ringing_v1(text)": ["agent_calls"],
  "ring_agent_call_v1(uuid, boolean)": [
    "agent_calls",
    "opengeni_private.native_push_deliveries",
    "opengeni_private.native_push_devices",
    "auth_sessions",
  ],
  "read_external_identity_v1(uuid, text, text)": [
    "external_identities",
    "organization_memberships",
  ],
  "list_organization_vaults_v1(uuid, jsonb)": ["vaults", "vault_items"],
  "list_organization_member_names_v1(uuid)": ["organization_memberships", "auth_users"],
  "list_due_slack_agent_update_installations_v1(integer)": ["slack_agent_update_settings"],
  "list_organization_compute_v1(uuid, uuid, text)": ["enrollments", "rigs", "sandboxes"],
  "list_uncompacted_recording_tracks_v1(integer, text)": [
    "recordings",
    "recording_tracks",
    "recording_chunks",
    "recording_transcript_versions",
  ],
  "end_agent_call_rings_v1(uuid)": [
    "agent_calls",
    "opengeni_private.native_push_deliveries",
    "opengeni_private.native_push_devices",
  ],
  "session_content_garbage_candidates_v1(integer)": [
    "session_attempt_model_context_snapshots",
    "sessions",
    "opengeni_private.session_content_collections",
  ],
  "collect_session_content_garbage_v1(uuid, uuid, integer)": [
    "sessions",
    "session_attempt_model_context_snapshots",
    "session_attempt_tool_catalogs",
    "session_content_blobs",
    "opengeni_private.session_content_collections",
  ],
  "workspace_content_garbage_candidates_v1(integer)": [
    "workspaces",
    "workspace_content_blobs",
    "opengeni_private.workspace_content_collections",
  ],
  "collect_workspace_content_garbage_v1(uuid, integer)": [
    "workspace_content_blobs",
    "session_content_blobs",
    "opengeni_private.workspace_content_collections",
  ],
  "cold_sandboxes_of_archived_chats_v1(integer, uuid, uuid, integer)": [
    "sandbox_leases",
    "sessions",
  ],
  "organization_warm_sandbox_counts_v1(uuid, text, uuid)": [
    "sandbox_leases",
    "sandbox_lease_holders",
    "workspaces",
  ],
  "nango_connections_in_use_v1(text[])": ["connections"],
  "slack_interaction_delivery_open_v1()": [
    "slack_interactions",
    "sessions",
    "opengeni_private.maintenance_claim_capabilities",
  ],
  "queue_earliest_due_v1(text)": [
    "workspace_webhook_deliveries",
    "organization_webhook_deliveries",
    "opengeni_private.usage_maintenance_due",
    "scheduled_task_event_settings",
    "mcp_event_subscriptions",
    "event_source_feeds",
    "account_deletion_requests",
    "scheduled_task_schedule_outbox",
  ],
  "nango_live_connection_owners_v1(text, text, text, integer)": ["connections"],
  "summarize_automation_inventory_v1()": ["scheduled_tasks", "scheduled_task_event_settings"],
  // It also reads credit_ledger_entries, model_call_facts, sessions and
  // insights_usage_hourly_rollups; its own private tables, created with it in
  // 1972 and 1977, pin its owner.
  "maintain_insights_usage_charge_rollups_v1(integer, boolean)": [
    "opengeni_private.insights_usage_charge_pending",
    "opengeni_private.insights_usage_charge_call_changes",
    "opengeni_private.insights_usage_charge_rollups",
    "opengeni_private.insights_usage_charge_rollup_scopes",
    "opengeni_private.insights_usage_charge_fold_cursor",
    "opengeni_private.insights_usage_call_deltas",
    "opengeni_private.insights_usage_attr_changes",
    "opengeni_private.insights_usage_day_rollups",
    "opengeni_private.insights_usage_day_rollup_scopes",
    "opengeni_private.insights_usage_dims",
    "opengeni_private.insights_usage_chat_dims",
  ],
  // It reads the owner-side copy of the change status, whose own owner check is
  // with the other maintenance probe tables.
  "list_verifying_rig_changes_v1(uuid, integer)": ["rig_changes"],
  // It also reads the credit ledger, the allowance counters and grants, and
  // workspaces.
  "check_usage_allowance_balances_v1(integer, integer)": [
    "opengeni_private.usage_allowance_balance_checks",
    "opengeni_private.usage_allowance_balance_rounds",
    "opengeni_private.usage_allowance_fold_state",
    "opengeni_private.usage_allowance_pending",
  ],
  // Both also read or write the promotion decisions.
  "signup_rule_facts_v1(uuid, boolean)": [
    "opengeni_private.signup_rule_evaluations",
    "opengeni_private.signup_rule_changes",
    "opengeni_private.signup_owner_email_domains",
  ],
  "record_signup_rule_matches_v1(uuid, text, bigint, jsonb, jsonb)": [
    "opengeni_private.signup_rule_evaluations",
    "opengeni_private.signup_rule_changes",
  ],
  "load_vault_passkeys_v1(jsonb, text, integer, text, bigint, integer)": [
    "vaults",
    "vault_items",
    "vault_item_fields",
    "vault_field_versions",
    "vault_passkey_leases",
    "secret_approval_rules",
    "connections",
    "sessions",
  ],
  // It also deletes the file and its pin, and reads what may use the file; those
  // tables have checks of their own.
  "delete_published_file_v1(uuid, uuid, uuid)": ["workspace_deletion_cleanup_outbox"],
  "hidden_chat_scheduled_tasks_v1(uuid, uuid, integer)": [
    "scheduled_tasks",
    "scheduled_task_runs",
    "sessions",
  ],
  "stop_hidden_chat_scheduled_task_v1(uuid, uuid, uuid, text)": [
    "scheduled_tasks",
    "scheduled_task_schedule_outbox",
    "temporal_schedule_cleanup_outbox",
    "sessions",
  ],
  "maintain_activity_hours_v1()": [
    "opengeni_private.activity_seed",
    "opengeni_private.activity_model_hours",
    "opengeni_private.activity_usage_hours",
    "opengeni_private.activity_dirty_hours",
    "opengeni_private.activity_scopes",
  ],
  "activity_model_hours_v1(uuid, timestamp with time zone, timestamp with time zone, boolean)": [
    "opengeni_private.activity_model_hours",
    "opengeni_private.activity_dirty_hours",
    "opengeni_private.activity_scopes",
  ],
  "activity_usage_hours_v1(uuid, timestamp with time zone, timestamp with time zone, text[])": [
    "opengeni_private.activity_usage_hours",
    "opengeni_private.activity_dirty_hours",
    "opengeni_private.activity_scopes",
  ],
  "list_organization_workspace_page_v1(uuid, timestamp with time zone, uuid, uuid[], integer)": [
    "workspaces",
    "organization_memberships",
  ],
  "organization_large_compute_boxes_v1(uuid, uuid)": ["sandbox_leases", "workspaces"],
  "oauth_grant_shared_with_live_connection_v1(uuid, text, text[], text[], text, text[], text[])": [
    "connections",
    "opengeni_private.organization_tenancy_inventory_capabilities",
  ],
  "oauth_grant_reauth_siblings_v1(uuid, text, text[], text[], text, text[], text[])": [
    "connections",
    "opengeni_private.organization_tenancy_inventory_capabilities",
  ],
  "sandbox_unpaid_fleet_v1(uuid, boolean)": [
    "sandbox_leases",
    "usage_events",
    "opengeni_private.modal_inventory_read_capabilities",
  ],
  "sandbox_fleet_warm_boxes_v1()": [
    "sandbox_leases",
    "opengeni_private.modal_inventory_read_capabilities",
  ],
  "discard_refused_session_create_v1(uuid, uuid)": [
    "sessions",
    "session_events",
    "session_turns",
    "session_create_idempotency_guard",
  ],
  "sync_subscription_relogin_notice_v1(uuid)": [
    "subscription_connections",
    "organization_memberships",
    "workspace_memberships",
    "auth_sessions",
    "opengeni_private.inbox_items",
    "opengeni_private.native_push_devices",
    "opengeni_private.native_push_deliveries",
  ],
  // Pinned by their own private tables, created with them in 2111.
  "claim_subscription_pool_notice_sweep_v1(integer)": [
    "opengeni_private.subscription_pool_notices",
    "opengeni_private.subscription_pool_notice_sweep",
  ],
  "sync_subscription_pool_notice_v1(uuid, text, text, uuid, uuid[], text, timestamp with time zone, timestamp with time zone, text, text, text, jsonb)":
    ["opengeni_private.subscription_pool_notices"],
  "sync_scheduled_task_blocker_inbox_notice_v1(uuid)": [
    "scheduled_tasks",
    "scheduled_task_blocker_reviews",
    "opengeni_private.inbox_items",
  ],
  "request_setup_connection_v1(uuid, uuid, text, text, text, text)": [
    "workspaces",
    "organization_memberships",
    "workspace_memberships",
    "opengeni_private.inbox_items",
  ],
  "deliver_app_notification_v1(uuid)": [
    "app_notifications",
    "auth_sessions",
    "opengeni_private.inbox_items",
    "opengeni_private.native_push_devices",
    "opengeni_private.native_push_deliveries",
  ],
  "list_shared_slack_event_sources_v2(uuid, uuid, uuid, text)": [
    "event_sources",
    "connections",
    "opengeni_private.organization_tenancy_inventory_capabilities",
  ],
  "observe_sandbox_archive_objects_v1(jsonb, bigint)": [
    "sandbox_leases",
    "sandbox_session_envelopes",
    "audit_events",
    "sessions",
    "retired_session_sandbox_groups",
    "opengeni_private.sandbox_archive_retirements",
  ],
  "sandbox_archive_retirement_due_v1(bigint, bigint, integer)": [
    "opengeni_private.sandbox_archive_retirements",
  ],
  "claim_sandbox_archive_retirements_v1(uuid, integer, bigint, bigint)": [
    "sandbox_leases",
    "sandbox_session_envelopes",
    "audit_events",
    "opengeni_private.sandbox_archive_retirements",
  ],
  "settle_sandbox_archive_retirement_v1(text, uuid, boolean, text, bigint)": [
    "opengeni_private.sandbox_archive_retirements",
  ],
  "prune_sandbox_archive_retirements_v1(bigint, integer)": [
    "opengeni_private.sandbox_archive_retirements",
  ],
  "sandbox_archive_retirement_summary_v1(bigint, integer)": [
    "opengeni_private.sandbox_archive_retirements",
  ],
  "prune_knowledge_search_windows_v1(integer)": ["opengeni_private.knowledge_search_windows"],
};
