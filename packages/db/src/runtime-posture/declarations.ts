import legacyRoutines from "../runtime-posture-legacy-routines.json";
import { OWNER_INTERNAL_PRIVATE_ROUTINES } from "./authority-routines";
import { DEFERRED_RUNTIME_PRIVATE_ROUTINES, RUNTIME_DEFINER_ROUTINES } from "./runtime-routines";
import { RETIRED_PRIVATE_ROUTINES } from "./subscription-objects";
import {
  FORCE_RLS_TABLES,
  NON_RLS_RUNTIME_TABLES,
  PROTECTED_NO_DIRECT_DML_TABLES,
  RUNTIME_DML_TABLES,
  SUBSCRIPTION_CUTOVER_READ_ONLY_TABLES,
} from "./tables";

// Membership in ANY binary-owned contract means known, even if a caller uses
// a narrower protectedTables/tablePrivileges override. In particular, adding
// FORCE RLS to a known non-RLS or no-direct-DML table must not grant it an escape
// from its exact ACL contract.
export const DECLARED_TARGET_TABLES = new Set<string>([
  ...FORCE_RLS_TABLES,
  ...NON_RLS_RUNTIME_TABLES,
  ...RUNTIME_DML_TABLES,
  ...PROTECTED_NO_DIRECT_DML_TABLES,
  ...Object.values(SUBSCRIPTION_CUTOVER_READ_ONLY_TABLES).flat(),
  "schema_migrations",
  "connection_authority_convergence_audit_capabilities",
  "document_migration_audit_capabilities",
  "session_create_idempotency_guard",
  "session_history_items_repair_audit",
]);

// Before the runtime-posture admission change, private routines had an implicit catalog-wide EXECUTE
// requirement, while unnamed target routines were not inspected at all. Freeze
// that existing inventory instead of reclassifying old capabilities as unknown
// (or silently dropping their missing-EXECUTE violations). This is a signature
// inventory, NOT a new grant list; all named checks below remain authoritative.
// New private capabilities must be explicitly registered here as known and get
// their own authority checks. Do not refresh this inventory from a live catalog.
export const DECLARED_PRIVATE_ROUTINES = new Set<string>([
  ...legacyRoutines.private,
  ...OWNER_INTERNAL_PRIVATE_ROUTINES,
  ...RETIRED_PRIVATE_ROUTINES,
  ...RUNTIME_DEFINER_ROUTINES,
]);

export const RUNTIME_DEFINER_ROUTINE_NAMES = new Set<string>(RUNTIME_DEFINER_ROUTINES);

export const DEFERRED_PRIVATE_ROUTINE_NAMES = new Set<string>(DEFERRED_RUNTIME_PRIVATE_ROUTINES);
