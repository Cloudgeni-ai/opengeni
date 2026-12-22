export const XAI_SNAPSHOT_VALIDATOR_ROUTINE =
  "xai_provider_account_authority_snapshot_v1_valid(jsonb)";

export const CLAUDE_SNAPSHOT_VALIDATOR_ROUTINE =
  "claude_provider_account_authority_snapshot_v1_valid(jsonb)";

/**
 * The immutable v1 snapshot CHECK validators. They outlive the retired pool
 * routines (migration 0751): the v1 columns and their constraints stay until
 * M6, so the runtime role keeps EXECUTE and PUBLIC does not.
 */
export const SUBSCRIPTION_SNAPSHOT_VALIDATOR_ROUTINES = [
  XAI_SNAPSHOT_VALIDATOR_ROUTINE,
  CLAUDE_SNAPSHOT_VALIDATOR_ROUTINE,
] as const;

/**
 * Migration 0707: the provider-neutral subscription-core routines (the
 * provider is their first argument). The runtime requires them; each is a
 * SECURITY DEFINER routine the runtime role executes and PUBLIC does not.
 */
export const SUBSCRIPTION_CORE_NEUTRAL_PRIVATE_ROUTINES = [
  "subscription_core_owner_capability_held(text, uuid, text[], text, uuid, boolean)",
  "subscription_core_owner_membership_held(uuid, uuid)",
  "subscription_core_refresh_write_allowed(text, uuid, uuid, uuid)",
  "begin_subscription_core_refresh(text, uuid, uuid, uuid, uuid, text, text, uuid, text, bigint)",
  "persist_subscription_core_refresh(text, uuid, uuid, uuid, uuid, uuid, bigint, text, timestamp with time zone, timestamp with time zone)",
  "persist_subscription_core_refresh_with_plan(text, uuid, uuid, uuid, uuid, uuid, bigint, text, timestamp with time zone, timestamp with time zone, text)",
  "fail_subscription_core_refresh(text, uuid, uuid, uuid, uuid, uuid, bigint, text)",
  "quarantine_subscription_core_connection(text, uuid, uuid, uuid, uuid, uuid, text, bigint, bigint, text, text, timestamp with time zone)",
  "recover_subscription_core_connection_health(text, uuid, uuid, uuid, uuid)",
  "subscription_core_acceptance_authority_v2(text, uuid, uuid, uuid, text)",
  "subscription_core_task_authority_v2(text, uuid, uuid, uuid, text)",
  "subscription_core_revision_authority_v2(uuid, uuid, uuid, bigint)",
  "read_subscription_core_connection_credential(text, uuid, uuid, uuid, uuid, uuid, text, bigint)",
  "begin_subscription_core_connection_refresh(text, uuid, uuid, uuid, uuid, uuid, text, bigint)",
  "persist_subscription_core_connection_refresh(text, uuid, uuid, uuid, bigint, text, timestamp with time zone, timestamp with time zone)",
  "fail_subscription_core_connection_refresh(text, uuid, uuid, uuid, bigint, text)",
  "connect_subscription_core_personal(text, uuid, uuid, text, text, text, text, text, jsonb, timestamp with time zone, timestamp with time zone, text, text, text)",
  "disconnect_subscription_core_connection(text, uuid, uuid, text, uuid)",
  "manage_subscription_core_personal(text, uuid, uuid, text, uuid, text, text, boolean, integer)",
  "subscription_core_personal_connections(text, uuid, uuid, text)",
  // Migration 0713: an organization connection's reach for workspaces
  // created later, read and replaced by organization administrators.
  "subscription_core_reach(text, uuid, uuid)",
  "set_subscription_core_reach(text, uuid, uuid, boolean, boolean)",
  // Migration 0714: the organization's rotation switch on the reach row alone.
  "set_subscription_core_reach_allocator(text, uuid, uuid, boolean)",
  // Migration 0728: the personal connect writer with the credential's format.
  "connect_subscription_core_personal(text, uuid, uuid, text, text, text, text, text, jsonb, timestamp with time zone, timestamp with time zone, text, text, text, text)",
  // Migration 0730: the owner's personal connections with their row version.
  "subscription_core_personal_connection_versions(text, uuid, uuid, text)",
  "subscription_core_personal_sharing(text, uuid, text, uuid, integer)",
  // Migration 0735: the owner's live usage read of their own personal
  // connection (credential, refresh begin, quota write).
  "read_subscription_core_owned_connection_credential(text, uuid, uuid, text, uuid)",
  "begin_subscription_core_owned_connection_refresh(text, uuid, uuid, text, uuid)",
  "record_subscription_core_owned_connection_quota(text, uuid, uuid, text, uuid, bigint, bigint, jsonb, timestamp with time zone)",
  "read_subscription_usage_history(uuid, uuid, text, text, uuid[])",
  "append_subscription_usage_reading(uuid, uuid, text, jsonb)",
  "prune_subscription_usage_history()",
  "subscription_usage_history_prune_due()",
] as const;

/** Migration 0707: the neutral writers' owner-only internals. */
export const SUBSCRIPTION_CORE_NEUTRAL_OWNER_ROUTINES = [
  "capture_usage_reading()",
  "append_usage_reading(uuid, uuid, jsonb)",
  "capture_usage_call()",
  "subscription_core_writer_context(text, uuid, uuid, text)",
  "grant_subscription_core_owner_capability(text, text, uuid, uuid, text, uuid)",
  "drop_subscription_core_owner_capabilities(text, uuid)",
  "subscription_core_connection_target(text, uuid, uuid, uuid, uuid, uuid, text, bigint)",
  // Migration 0713: the auto-assignment apply path, run only by 0689's two
  // auto-assignment trigger functions (triggers fire without the caller
  // holding EXECUTE).
  "apply_subscription_core_auto_assignments(text, uuid, uuid, boolean)",
] as const;

/**
 * The Codex-named twins of the migration 0707 neutral routines. Migration
 * 0707 kept them for binaries that still called them; the retirement
 * migration 0751 drops them (with the owner-only writer context and
 * connection target only they called), and the runtime posture requires them
 * absent through SUBSCRIPTION_RETIRED_ROUTINES.
 */
export const SUBSCRIPTION_CODEX_TWIN_PRIVATE_ROUTINES = [
  "begin_subscription_codex_refresh(uuid, uuid, uuid, uuid, text, text, uuid, text, bigint)",
  "persist_subscription_codex_refresh(uuid, uuid, uuid, uuid, uuid, bigint, text, timestamp with time zone, timestamp with time zone)",
  "fail_subscription_codex_refresh(uuid, uuid, uuid, uuid, uuid, bigint, text)",
  "quarantine_subscription_codex_connection(uuid, uuid, uuid, uuid, uuid, text, bigint, bigint, text, text, timestamp with time zone)",
  "recover_subscription_codex_connection_health(uuid, uuid, uuid, uuid)",
  "persist_subscription_codex_refresh_with_plan(uuid, uuid, uuid, uuid, uuid, bigint, text, timestamp with time zone, timestamp with time zone, text)",
  "subscription_codex_acceptance_authority_v2(uuid, uuid, uuid, text)",
  "read_subscription_codex_connection_credential(uuid, uuid, uuid, uuid, uuid, text, bigint)",
  "begin_subscription_codex_connection_refresh(uuid, uuid, uuid, uuid, uuid, text, bigint)",
  "persist_subscription_codex_connection_refresh(uuid, uuid, uuid, bigint, text, timestamp with time zone, timestamp with time zone)",
  "fail_subscription_codex_connection_refresh(uuid, uuid, uuid, bigint, text)",
  "connect_subscription_codex_personal(uuid, uuid, text, text, text, text, text, jsonb, timestamp with time zone, timestamp with time zone, text, text, text)",
  "disconnect_subscription_codex_connection(uuid, uuid, text, uuid)",
  "subscription_codex_personal_connections(uuid, uuid, text)",
  "subscription_codex_task_authority_v2(uuid, uuid, uuid, text)",
  "subscription_codex_revision_authority_v2(uuid, uuid, uuid, bigint)",
  "manage_subscription_codex_personal(uuid, uuid, text, uuid, text, text, boolean, integer)",
  "subscription_codex_reach(uuid, uuid)",
  "set_subscription_codex_reach(uuid, uuid, boolean, boolean)",
] as const;

/** Where a retired routine lived: the data (target) schema or an owner schema. */
export type RetiredSubscriptionRoutineSchema =
  | "target"
  | "opengeni_private"
  | "opengeni_subscription_internal";

/**
 * M4 retirement (migration 0751, design 5.3 "R. Retirement"): every routine
 * the drained retirement migration drops, by exact signature in
 * `oidvectortypes` form. The SuperGrok and Claude pool writers, resolvers,
 * revalidators, policy predicates and trigger functions, the Codex twins and
 * their owner-only internals, and 0689's Codex auto-assignment apply path.
 * The runtime posture requires every one absent, the real-PostgreSQL
 * migration test checks the drop against it, and the no-legacy guard forbids
 * runtime code from naming one.
 */
export const SUBSCRIPTION_RETIRED_ROUTINES: readonly {
  schema: RetiredSubscriptionRoutineSchema;
  signature: string;
}[] = [
  ...(["xai", "claude"] as const).flatMap((provider) => [
    ...[
      `create_${provider}_subscription_credential(uuid, uuid, text, text, text, text, text, text, text, timestamp with time zone)`,
      `disconnect_${provider}_subscription_credential(uuid, uuid, text, uuid, jsonb)`,
      `resolve_${provider}_authority_pool(uuid, uuid, text, jsonb)`,
      `revalidate_${provider}_subscription_authority(uuid, text, uuid, jsonb)`,
      `${provider}_subscription_authority_live(uuid, uuid, text, uuid, text, uuid, uuid, bigint)`,
      `${provider}_subscription_pool_visible(uuid, uuid, text, text, uuid)`,
      `prevent_${provider}_authority_mutation()`,
    ].map((signature) => ({ schema: "target" as const, signature })),
    ...[
      `enforce_${provider}_credential_pool_reference()`,
      `enforce_${provider}_organization_runtime_update()`,
      `prevent_organization_${provider}_live_disconnect()`,
    ].map((signature) => ({ schema: "opengeni_private" as const, signature })),
  ]),
  ...[
    ...SUBSCRIPTION_CODEX_TWIN_PRIVATE_ROUTINES,
    "subscription_codex_connection_target(uuid, uuid, uuid, uuid, uuid, text, bigint)",
    "apply_subscription_codex_auto_assignments(uuid, uuid, boolean)",
  ].map((signature) => ({ schema: "opengeni_private" as const, signature })),
  {
    schema: "opengeni_subscription_internal",
    signature: "subscription_codex_writer_context(uuid, uuid, text)",
  },
];

/**
 * Migration 0751: the policies the retirement drops, all in the data schema.
 * The pool and credential scopes on the legacy factory tables, the Claude
 * usage scope, and the legacy routines' runtime-capability policies on the
 * shared membership and authority tables.
 */
export const SUBSCRIPTION_RETIRED_POLICIES: readonly { table: string; policy: string }[] = [
  ...(["xai", "claude"] as const).flatMap((provider) => [
    { table: `${provider}_subscription_credentials`, policy: `${provider}_subscription_scope` },
    ...["rotation_settings", "credential_leases", "session_account_pins", "capacity_waiters"].map(
      (table) => ({
        table: `${provider}_${table}`,
        policy: `${provider}_subscription_pool_scope`,
      }),
    ),
    ...["capability_read", "membership_lock"].map((suffix) => ({
      table: "organization_memberships",
      policy: `${provider}_subscription_${suffix}`,
    })),
    ...["capability_insert", "capability_read", "capability_revoke"].map((suffix) => ({
      table: "organization_user_resource_authorities",
      policy: `${provider}_subscription_${suffix}`,
    })),
    // Only Claude kept per-credential usage (0598).
    ...(provider === "claude"
      ? [
          {
            table: `${provider}_subscription_account_usage`,
            policy: `${provider}_usage_account_scope`,
          },
        ]
      : []),
  ]),
];

/** Migration 0751: the legacy factory triggers the retirement drops (data schema). */
export const SUBSCRIPTION_RETIRED_TRIGGERS: readonly { table: string; trigger: string }[] = (
  ["xai", "claude"] as const
).flatMap((provider) => [
  {
    table: `${provider}_subscription_credentials`,
    trigger: `${provider}_subscription_credentials_authority_immutable_trg`,
  },
  {
    table: `${provider}_subscription_credentials`,
    trigger: `${provider}_organization_runtime_update_guard`,
  },
  {
    table: `${provider}_subscription_credentials`,
    trigger: `${provider}_organization_live_disconnect_guard`,
  },
  {
    table: `${provider}_rotation_settings`,
    trigger: `${provider}_organization_rotation_update_guard`,
  },
  { table: `${provider}_rotation_settings`, trigger: `${provider}_rotation_credential_pool_guard` },
  { table: `${provider}_credential_leases`, trigger: `${provider}_lease_credential_pool_guard` },
  { table: `${provider}_session_account_pins`, trigger: `${provider}_pin_credential_pool_guard` },
]);

/**
 * Migration 0751's reach finalization (design 0713 note "Kept until
 * retirement"): 0689's trigger functions in opengeni_private that take
 * provider-free names. Their Codex names are retired with the dropped
 * objects.
 */
export const SUBSCRIPTION_RENAMED_ROUTINES: readonly {
  schema: "opengeni_private";
  from: string;
  to: string;
}[] = [
  ["auto_assign_subscription_codex_workspace()", "auto_assign_subscription_core_workspace()"],
  [
    "auto_assign_subscription_codex_personal_workspace()",
    "auto_assign_subscription_core_personal_workspace()",
  ],
  ["record_subscription_codex_plan_change()", "record_subscription_core_plan_change()"],
].map(([from, to]) => ({ schema: "opengeni_private" as const, from: from!, to: to! }));

/** Migration 0751: 0689's triggers that take provider-free names (data schema). */
export const SUBSCRIPTION_RENAMED_TRIGGERS: readonly { table: string; from: string; to: string }[] =
  [
    {
      table: "workspaces",
      from: "workspaces_subscription_codex_auto_assign",
      to: "workspaces_subscription_core_auto_assign",
    },
    {
      table: "organization_memberships",
      from: "organization_memberships_subscription_codex_auto_assign",
      to: "organization_memberships_subscription_core_auto_assign",
    },
    {
      table: "subscription_connections",
      from: "subscription_connections_codex_plan_change_trg",
      to: "subscription_connections_core_plan_change_trg",
    },
  ];

/**
 * Migration 0751: 0689's two owner-only auto-assignment policies (data
 * schema), which take provider-free names and read the provider-free
 * setting SUBSCRIPTION_AUTO_ASSIGN_SETTING.
 */
export const SUBSCRIPTION_RENAMED_POLICIES: readonly { table: string; from: string; to: string }[] =
  [
    {
      table: "subscription_connection_workspaces",
      from: "subscription_connection_workspaces_codex_auto_assign",
      to: "subscription_connection_workspaces_core_auto_assign",
    },
    {
      table: "subscription_connection_assignment_policies",
      from: "subscription_connection_assignment_policies_codex_auto_assign",
      to: "subscription_connection_assignment_policies_core_auto_assign",
    },
  ];

/** Migration 0751: the reach table takes the name of 0713's view over it. */
export const SUBSCRIPTION_RENAMED_RELATIONS: readonly {
  schema: "opengeni_private";
  from: string;
  to: string;
}[] = [
  {
    schema: "opengeni_private",
    from: "subscription_codex_auto_assignments",
    to: "subscription_core_auto_assignments",
  },
];

/**
 * The setting the auto-assignment trigger functions set to the organization
 * around each provider's apply, admitting their owner-only writes through the
 * renamed policies (0689's `opengeni.subscription_codex_auto_assign` before
 * migration 0751).
 */
export const SUBSCRIPTION_AUTO_ASSIGN_SETTING = "opengeni.subscription_core_auto_assign";

/**
 * Every retired routine: dropped by migration 0751, or renamed by it (the
 * Codex name is retired). What the runtime posture requires absent.
 */
export const RETIRED_ROUTINE_ENTRIES: readonly {
  schema: RetiredSubscriptionRoutineSchema;
  signature: string;
}[] = [
  ...SUBSCRIPTION_RETIRED_ROUTINES,
  ...SUBSCRIPTION_RENAMED_ROUTINES.map(({ schema, from }) => ({ schema, signature: from })),
];

export const RETIRED_POLICY_ENTRIES: readonly { table: string; policy: string }[] = [
  ...SUBSCRIPTION_RETIRED_POLICIES,
  ...SUBSCRIPTION_RENAMED_POLICIES.map(({ table, from }) => ({ table, policy: from })),
];

export const RETIRED_TRIGGER_ENTRIES: readonly { table: string; trigger: string }[] = [
  ...SUBSCRIPTION_RETIRED_TRIGGERS,
  ...SUBSCRIPTION_RENAMED_TRIGGERS.map(({ table, from }) => ({ table, trigger: from })),
];

/** Retired opengeni_private routines still present are reported once, as retired. */
export const RETIRED_PRIVATE_ROUTINES = new Set(
  RETIRED_ROUTINE_ENTRIES.filter(({ schema }) => schema === "opengeni_private").map(
    ({ signature }) => signature,
  ),
);

/**
 * The bare names of every retired routine, dropped or renamed (the
 * no-legacy guard's identifiers).
 */
export const SUBSCRIPTION_RETIRED_ROUTINE_NAMES: readonly string[] = [
  ...new Set(
    RETIRED_ROUTINE_ENTRIES.map(({ signature }) => signature.slice(0, signature.indexOf("("))),
  ),
];

/**
 * Every retired subscription object as the posture inspection describes it
 * (`routine schema.name(args)`, `policy table.name`, `trigger table.name`,
 * `relation schema.name`), in the byte order inspection reports them: what a
 * database that has not applied SUBSCRIPTION_RETIREMENT_MIGRATION still
 * holds, dropped objects and the Codex names of renamed ones alike.
 */
export function retiredSubscriptionObjectDescriptions(targetSchema = "public"): string[] {
  return [
    ...RETIRED_ROUTINE_ENTRIES.map(
      ({ schema, signature }) =>
        `routine ${schema === "target" ? targetSchema : schema}.${signature}`,
    ),
    ...RETIRED_POLICY_ENTRIES.map(({ table, policy }) => `policy ${table}.${policy}`),
    ...RETIRED_TRIGGER_ENTRIES.map(({ table, trigger }) => `trigger ${table}.${trigger}`),
    ...SUBSCRIPTION_RENAMED_RELATIONS.map(({ schema, from }) => `relation ${schema}.${from}`),
  ].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/** The posture violation for a retired subscription object that is still present. */
export function retiredSubscriptionObjectViolation(object: string): string {
  return `retired subscription ${object} is present; apply the drained retirement migration ${SUBSCRIPTION_RETIREMENT_MIGRATION}`;
}

/**
 * Migration 0712 (M4 generic precursor): the per-provider cutover receipt
 * reader. The runtime calls it for readiness and its RLS policies call it.
 */
export const SUBSCRIPTION_CORE_PRECURSOR_PRIVATE_ROUTINES = [
  "subscription_provider_cutover_committed(text)",
] as const;

/** Migration 0712: owner-only trigger functions in opengeni_subscription_internal. */
export const SUBSCRIPTION_CORE_PRECURSOR_OWNER_ROUTINES = [
  "guard_subscription_provider_cutover_receipts()",
  "keep_subscription_cutover_identity()",
] as const;

/**
 * Every provider whose drained subscription-core cutover migration is in this
 * binary's ledger. The binary refuses to start unless each has its receipt
 * (`opengeni_private.subscription_provider_cutover_committed`). A provider's
 * cutover PR adds its entry.
 */
export const SUBSCRIPTION_PROVIDER_CUTOVER_MIGRATIONS: Readonly<Record<string, string>> = {
  codex: "0689_subscription_core_codex_cutover.sql",
  xai: "0747_subscription_core_xai_cutover.sql",
  claude: "0748_subscription_core_claude_cutover.sql",
};

/**
 * The drained M4 retirement migration (design 5.3 "R. Retirement"): it drops
 * SUBSCRIPTION_RETIRED_ROUTINES, _POLICIES and _TRIGGERS and refuses unless
 * every provider's cutover receipt is committed. A test database that
 * withholds a provider cutover to characterize a legacy runtime withholds
 * this migration too.
 */
export const SUBSCRIPTION_RETIREMENT_MIGRATION = "0751_subscription_core_legacy_retirement.sql";

/**
 * Migration 0716 (M4 PR 0b): accepted authority across a provider's cutover.
 * The runtime role may call the copy routine (inert until a provider's
 * writers call it), the reader, and the list of providers whose records can
 * exist; it holds no privilege on the compatibility relation itself.
 */
export const SUBSCRIPTION_AUTHORITY_COMPAT_PRIVATE_ROUTINES = [
  "copy_subscription_authority_compat(text, text, uuid, uuid, bigint)",
  "read_subscription_authority_compat(text, text, uuid, uuid, bigint)",
  "subscription_authority_compat_providers()",
  // Migration 0728: whether this transaction inserted a carrier the runtime
  // role cannot read (a scheduled task revision).
  "subscription_authority_carrier_inserted_now(text, uuid, uuid, bigint)",
] as const;

/**
 * Migration 0716: owner-only marker and guard triggers, the per-path source
 * resolvers and the deferred compatibility check, in
 * opengeni_subscription_internal.
 */
export const SUBSCRIPTION_AUTHORITY_COMPAT_OWNER_ROUTINES = [
  "stamp_subscription_authority_inserted_at()",
  "keep_subscription_authority_inserted_at()",
  "subscription_authority_compat_entry_valid(jsonb)",
  "guard_subscription_authority_compat()",
  "subscription_compat_turn_human(uuid, uuid)",
  "subscription_compat_v2_has_entry(jsonb, text)",
  "subscription_compat_receiver_source(uuid, uuid)",
  "subscription_compat_delivery_sources(uuid, uuid, uuid, uuid, text)",
  "subscription_compat_compaction_source(uuid, uuid)",
  "subscription_compat_scheduled_source(uuid, uuid)",
  "subscription_compat_carrier_sources(text, uuid, uuid, bigint)",
  "subscription_compat_carrier_state(text, uuid, uuid, bigint)",
  "subscription_compat_record(text, text, uuid, uuid, bigint)",
  "subscription_compat_expected(text, timestamp with time zone, uuid, text, uuid, bigint, text)",
  "subscription_compat_carrier_expected(text, timestamp with time zone, text, uuid, uuid, bigint)",
  "subscription_compat_enter_scope(uuid, uuid)",
  "subscription_compat_leave_scope(text[])",
  "subscription_compat_effective(text, text, uuid, uuid, bigint)",
  "enforce_subscription_authority_compat()",
] as const;

/**
 * Migration 0717: the fences' owner-only helpers in
 * opengeni_subscription_internal (the v2 copy rule, a scheduled firing's v2
 * value and the personal-entry liveness check). Only owner-run fences and
 * functions call them.
 */
export const SUBSCRIPTION_AUTHORITY_FENCE_OWNER_ROUTINES = [
  "subscription_v2_copy_matches(jsonb, jsonb)",
  "subscription_scheduled_firing_v2(uuid, uuid, uuid, bigint)",
  "subscription_personal_entry_serviceable(uuid, jsonb)",
  "subscription_scheduled_run_personal_entries(uuid, uuid, uuid)",
] as const;

/**
 * Migration 1103: the administration writer context in
 * opengeni_subscription_internal (the writer context without the person-only
 * subject rule). Only the owner-run disconnect writer calls it.
 */
export const SUBSCRIPTION_ADMINISTRATION_OWNER_ROUTINES = [
  "subscription_core_administration_context(text, uuid, uuid, text)",
] as const;

export const SUBSCRIPTION_M3_PRECURSOR_PRIVATE_ROUTINES = [
  "authorize_subscription_ownerless_session_access(uuid, uuid, uuid, uuid)",
  "authorize_subscription_personal_placement_access(uuid, uuid, uuid, uuid, text, uuid, bigint, text, text)",
  // The Codex refresh-write capability check stays: the Codex refresh
  // policies on subscription_connections call it.
  "subscription_codex_refresh_write_allowed(uuid, uuid, uuid)",
  // M3 PR 2b: the Codex Apps designation on the core.
  "resolve_subscription_codex_apps_designation(uuid, uuid)",
  "read_subscription_codex_apps_credential(uuid, uuid, uuid)",
  "begin_subscription_codex_apps_refresh(uuid, uuid, uuid)",
  "persist_subscription_codex_apps_refresh(uuid, uuid, uuid, bigint, text, timestamp with time zone, timestamp with time zone)",
  "fail_subscription_codex_apps_refresh(uuid, uuid, uuid, bigint, text)",
  // M3 PR 2c: the Codex reset-credit authority.
  "subscription_codex_reset_authority(uuid, uuid, uuid, text)",
  // M3 PR 3b: the cross-workspace reset-credit fence and the owner-only
  // policies' capability helpers.
  "subscription_codex_reset_credit_fence(uuid, uuid, uuid, text, text, uuid)",
  "subscription_codex_owner_capability_held(uuid, text[], text, uuid, boolean)",
  "subscription_codex_owner_membership_held(uuid, uuid)",
  // Migration 0707: the provider-neutral equivalents the runtime calls.
  ...SUBSCRIPTION_CORE_NEUTRAL_PRIVATE_ROUTINES,
  ...SUBSCRIPTION_CORE_PRECURSOR_PRIVATE_ROUTINES,
  ...SUBSCRIPTION_AUTHORITY_COMPAT_PRIVATE_ROUTINES,
] as const;

/** Owner-only private helpers the runtime role must never be able to execute. */
export const SUBSCRIPTION_M3_OWNER_ONLY_PRIVATE_ROUTINES = [
  // M3 PR 2b: returns a full connection row to the Apps routines that run as its owner.
  "subscription_codex_apps_designation_target(uuid, uuid)",
  // M3 PR 3b: the capability internals and the revision-authority trigger
  // function (the writers' caller check and the connection-seam target went
  // with the Codex twins in migration 0751).
  "grant_subscription_codex_owner_capability(text, uuid, uuid, text, uuid)",
  "drop_subscription_codex_owner_capabilities(uuid)",
  "derive_scheduled_revision_subscription_authority()",
  // Migration 0689: the cutover receipt and the two owner-run trigger
  // functions. Readiness only looks the receipt up; triggers fire without
  // the caller holding EXECUTE. The plan-change and auto-assignment trigger
  // functions carry the provider-free names migration 0751 gives them.
  "subscription_codex_cutover_v1_active()",
  "seed_subscription_codex_cutover()",
  "record_subscription_core_plan_change()",
  "keep_subscription_codex_cutover_identity()",
  "auto_assign_subscription_core_workspace()",
  "auto_assign_subscription_core_personal_workspace()",
  ...SUBSCRIPTION_CORE_NEUTRAL_OWNER_ROUTINES,
  ...SUBSCRIPTION_CORE_PRECURSOR_OWNER_ROUTINES,
  ...SUBSCRIPTION_AUTHORITY_COMPAT_OWNER_ROUTINES,
  ...SUBSCRIPTION_AUTHORITY_FENCE_OWNER_ROUTINES,
  ...SUBSCRIPTION_ADMINISTRATION_OWNER_ROUTINES,
] as const;
