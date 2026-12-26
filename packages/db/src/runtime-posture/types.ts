import type { RlsStrategy } from "../database";
import type { RuntimeTablePrivilegeContract } from "./tables";

export type RuntimeDatabasePostureOptions = {
  rlsStrategy: RlsStrategy;
  expectedRole?: string;
  targetSchema?: string;
  protectedTables?: readonly string[];
  tablePrivileges?: RuntimeTablePrivilegeContract;
  protectedNoDirectDmlTables?: readonly string[];
  targetSchemaCapabilityRoutines?: readonly string[];
  targetSchemaForbiddenRoutines?: readonly string[];
  /** Frozen binary contract; current callers require both additive Insights capabilities. */
  modelFactCapabilityRoutines?: readonly string[];
  /**
   * Only for checking a database migrated to an earlier point of the migration ledger, such as a
   * migration test's predecessor state. Contract tables named here may be absent because a later
   * migration creates them; when one is present it is checked like every other contract table.
   * Target-schema tables are named alone, `opengeni_private` ones as `opengeni_private.<name>`.
   */
  tablesCreatedByLaterMigrations?: readonly string[];
  /**
   * The same, for runtime definers and artifact materializer capabilities (named without their
   * argument list): one a later migration creates may be absent even though every table it works
   * on already exists. When one is present it is checked like every other definer.
   */
  routinesCreatedByLaterMigrations?: readonly string[];
  /**
   * The same, for owner-internal target-schema helpers (named without their argument list):
   * a helper a later migration creates may be absent. When one is present it is checked like
   * every other helper.
   */
  targetRoutinesCreatedByLaterMigrations?: readonly string[];
  /**
   * The same, for the owner-only routines of `opengeni_subscription_internal` (named without
   * their argument list): one a later migration creates may be absent. When one is present it is
   * checked like every other owner-only routine.
   */
  subscriptionRoutinesCreatedByLaterMigrations?: readonly string[];
};

export type RuntimeDatabaseIdentity = {
  currentUser: string;
  sessionUser: string;
  databaseOwner: string;
  canConnectDatabase: boolean;
  canCreateInDatabase: boolean;
  rowSecurity: string;
  canLogin: boolean;
  superuser: boolean;
  inherit: boolean;
  createRole: boolean;
  createDatabase: boolean;
  replication: boolean;
  bypassRls: boolean;
};

export type RuntimeSchemaPosture = {
  name: string;
  owner: string;
  usage: boolean;
  create: boolean;
};

export type RuntimeTablePosture = {
  name: string;
  owner: string;
  rlsEnabled: boolean;
  rlsForced: boolean;
  rlsActive: boolean;
  policyCount: number;
  artifactOutboxDispatcherPolicy: boolean;
  artifactMaterializerPolicy: boolean;
  select: boolean;
  insert: boolean;
  update: boolean;
  delete: boolean;
  truncate: boolean;
  references: boolean;
  trigger: boolean;
  /** Effective column ACLs, kept separate so they cannot satisfy table grants. */
  columnPrivileges?: string[];
  /** Columns with their own runtime UPDATE grant (RUNTIME_UPDATE_COLUMNS). */
  updateColumns?: string[] | undefined;
  columnRights?: RuntimeColumnRights | undefined;
  extraPrivileges?: string[];
  hasInheritance?: boolean | undefined;
};

/** Rights held on some columns only: right to column names, sorted. */
export type RuntimeColumnRights = Readonly<Record<string, readonly string[]>>;

export type RuntimeRoutinePosture = {
  name: string;
  owner: string;
  execute: boolean;
  publicExecute?: boolean;
  securityDefiner: boolean;
  triggerCallable?: boolean | undefined;
  hasDependents?: boolean | undefined;
  /** A member of an extension (`pg_depend` deptype `e`), which migrations leave alone. */
  extensionMember?: boolean | undefined;
  configuration?: string[] | null;
};

export type RuntimeTargetRoutinePosture = RuntimeRoutinePosture & {
  publicExecute: boolean;
};

export type RuntimePrivateTablePosture = {
  name: string;
  owner: string;
  rlsEnabled?: boolean;
  rlsForced?: boolean;
  rlsActive?: boolean;
  policyCount?: number;
  select: boolean;
  insert: boolean;
  update: boolean;
  delete: boolean;
  truncate?: boolean;
  references?: boolean;
  trigger?: boolean;
  /** Effective relation ACL privileges not represented by the named flags. */
  extraPrivileges?: string[];
  columnPrivileges?: string[];
  columnRights?: RuntimeColumnRights | undefined;
  hasInheritance?: boolean | undefined;
};

/** One row of `opengeni_private.runtime_access_contract`. */
export type RuntimeAccessDeclaration = {
  kind: "table" | "routine";
  /** `target` stands for the data schema, whatever it is called. */
  schema: "target" | "opengeni_private";
  /** A routine's name includes its argument types, as in the other inventories. */
  name: string;
  /** Rights on the whole object. */
  rights: string[];
  columnRights: RuntimeColumnRights;
};

export type RuntimeDatabasePosture = {
  identity: RuntimeDatabaseIdentity;
  /** Privilege-bearing role relationships; exact PG16+ management-only grants are excluded. */
  memberships: string[];
  schemas: RuntimeSchemaPosture[];
  ownedSchemas: string[];
  ownedRelations: string[];
  tables: RuntimeTablePosture[];
  privateTables: RuntimePrivateTablePosture[];
  targetRoutines: RuntimeTargetRoutinePosture[];
  privateRoutines: RuntimeRoutinePosture[];
  /** The declared rights of objects newer than this binary that hold any. */
  runtimeAccessDeclarations?: RuntimeAccessDeclaration[];
  /** Declared rights the runtime does not hold, on objects that exist. */
  missingRuntimeAccess?: string[];
  /** Separate owner-only schema: not part of the previous binary's runtime API inventory. */
  subscriptionOwnerRoutines?: RuntimeRoutinePosture[];
  sessionVariableSetAttachmentsCutoverPresent: boolean;
  /**
   * Retired subscription objects (SUBSCRIPTION_RETIRED_ROUTINES, _POLICIES and
   * _TRIGGERS, and the Codex names of SUBSCRIPTION_RENAMED_*) the database
   * still holds; empty once migration 0751 applied.
   */
  retiredSubscriptionObjects: string[];
  /** Migration 0689: Codex runs on the shared subscription core. */
  subscriptionCodexCutoverActivationPresent: boolean;
  /**
   * Providers of SUBSCRIPTION_PROVIDER_CUTOVER_MIGRATIONS whose cutover
   * receipt the database holds (migration 0712's readiness function).
   */
  subscriptionProviderCutoverReceipts: string[];
  /** Catalog evidence for dropping receipts only after their feature tables. */
  retiringFeatureTablesPresent?: { subscription: boolean; variableSets: boolean };
};
