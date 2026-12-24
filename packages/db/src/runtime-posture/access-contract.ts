import { sql } from "drizzle-orm";
import type { Database } from "../database";
import { DECLARED_PRIVATE_ROUTINES, DECLARED_TARGET_TABLES } from "./declarations";
import { DECLARED_PRIVATE_TABLES, RUNTIME_ACCESS_CONTRACT_TABLE } from "./private-tables";
import {
  DECLARED_TARGET_ROUTINES,
  runtimeRequiresPrivateRoutineExecute,
  securelyShapedUnknownTable,
} from "./routine-privileges";
import type {
  RuntimeAccessDeclaration,
  RuntimeDatabasePosture,
  RuntimePrivateTablePosture,
  RuntimeRoutinePosture,
  RuntimeTablePosture,
} from "./types";

/**
 * The rights the runtime role is meant to hold, as the migrations declare them
 * (`opengeni_private.runtime_access_contract`, written by
 * `opengeni_private.declare_runtime_access`). A row exists exactly when the
 * runtime holds a right on that table or routine.
 *
 * Readiness uses it for two things. An object newer than this binary may hold
 * runtime rights only when its row covers them; objects the binary knows keep
 * their exact checks. And a declared right that the runtime does not hold is
 * reported. {@link runtimeAccessContractDifferences} compares all of it with the
 * catalog, for CI.
 */

type RuntimeAccessKey = Pick<RuntimeAccessDeclaration, "kind" | "schema" | "name">;
type AnyTable = RuntimeTablePosture | RuntimePrivateTablePosture;
type CatalogObjects = Pick<
  RuntimeDatabasePosture,
  "tables" | "privateTables" | "targetRoutines" | "privateRoutines"
>;

const ROW_RIGHTS = ["SELECT", "INSERT", "UPDATE", "DELETE"] as const;
const TABLE_RIGHTS = [...ROW_RIGHTS, "TRUNCATE", "REFERENCES", "TRIGGER"] as const;

export function runtimeAccessKey({ kind, schema, name }: RuntimeAccessKey): string {
  return `${kind} ${schema}.${name}`;
}

/** Every right the runtime holds on a table; one on some columns only names the columns. */
export function heldTableRights(table: AnyTable): string[] {
  return [
    ...TABLE_RIGHTS.flatMap((right) => {
      if (table[right.toLowerCase() as Lowercase<typeof right>]) return [right];
      if (!table.columnPrivileges?.includes(right)) return [];
      return [columnRight(right, table.columnRights?.[right])];
    }),
    ...(table.extraPrivileges ?? []),
  ].sort();
}

function columnRight(right: string, columns: readonly string[] | undefined): string {
  return `${right} (${columns ? [...columns].sort().join(", ") : "some columns"})`;
}

function declaredRights({ rights, columnRights }: RuntimeAccessDeclaration): string[] {
  return [
    ...rights,
    ...Object.entries(columnRights).map(([right, columns]) => columnRight(right, columns)),
  ].sort();
}

/**
 * Whether the row covers every row right the runtime holds on the table, so a
 * right taken away leaves nothing in excess. TRUNCATE and the like cannot be
 * declared; readiness refuses them by name.
 */
export function rowRightsAreCovered(
  table: AnyTable,
  declaration: RuntimeAccessDeclaration | undefined,
): boolean {
  return ROW_RIGHTS.every((right) => {
    if (declaration?.rights.includes(right)) return true;
    if (table[right.toLowerCase() as Lowercase<typeof right>]) return false;
    if (!table.columnPrivileges?.includes(right)) return true;
    const declared = declaration?.columnRights[right] ?? [];
    return table.columnRights?.[right]?.every((column) => declared.includes(column)) === true;
  });
}

function declaresExactly(
  declaration: RuntimeAccessDeclaration | undefined,
  held: readonly string[],
): boolean {
  return (declaration ? declaredRights(declaration) : []).join() === [...held].sort().join();
}

/** Each inspected object with its key in the contract and the rights the runtime holds. */
function* catalogAccess(posture: CatalogObjects, targetSchema: string) {
  const target = targetSchema === "opengeni_private" ? "opengeni_private" : "target";
  const tables = [
    [target, posture.tables, DECLARED_TARGET_TABLES],
    ["opengeni_private", posture.privateTables, DECLARED_PRIVATE_TABLES],
  ] as const;
  for (const [schema, entries, known] of tables) {
    for (const table of entries) {
      const key = { kind: "table", schema, name: table.name } as const;
      yield { key, known: known.has(table.name), held: heldTableRights(table), definer: false };
    }
  }
  const routines = [
    [target, posture.targetRoutines, DECLARED_TARGET_ROUTINES],
    ["opengeni_private", posture.privateRoutines, DECLARED_PRIVATE_ROUTINES],
  ] as const;
  for (const [schema, entries, known] of routines) {
    for (const routine of entries as readonly RuntimeRoutinePosture[]) {
      // Migrations leave an extension's own functions alone.
      if (routine.extensionMember) continue;
      const key = { kind: "routine", schema, name: routine.name } as const;
      yield {
        key,
        known: known.has(routine.name),
        held: routine.execute ? ["EXECUTE"] : [],
        definer: routine.securityDefiner,
      };
    }
  }
}

/**
 * The objects whose row readiness needs: tables this binary does not know with
 * any runtime right, and SECURITY DEFINER routines it does not know that the
 * runtime can execute. A SECURITY INVOKER routine gives the runtime nothing it
 * does not hold already, so readiness asks for no row. Four private tables that
 * no list here names are always among them: only their rows bound their rights.
 */
export function runtimeAccessNewerThanThisBinary(
  posture: CatalogObjects,
  targetSchema: string,
): RuntimeAccessKey[] {
  return [...catalogAccess(posture, targetSchema)]
    .filter(({ key, known, held, definer }) => {
      return !known && held.length > 0 && (key.kind === "table" || definer);
    })
    .map(({ key }) => key);
}

/** The contract's rows, or only those of `objects`. */
export async function readRuntimeAccessContract(
  db: Pick<Database, "execute">,
  objects?: readonly RuntimeAccessKey[],
): Promise<RuntimeAccessDeclaration[]> {
  const wanted = objects
    ? sql`join jsonb_to_recordset(${JSON.stringify(objects)}::jsonb)
        as wanted(kind text, schema text, name text)
        on wanted.kind = c.object_kind and wanted.schema = c.object_schema
          and wanted.name = c.object_name`
    : sql``;
  const result = await db.execute(sql`
    select c.object_kind as kind, c.object_schema as schema, c.object_name as name,
      c.rights, c.column_rights as "columnRights"
    from opengeni_private.runtime_access_contract c
    ${wanted}
    order by c.object_kind, c.object_schema, c.object_name`);
  return Array.from(result as unknown as RuntimeAccessDeclaration[]);
}

/** Lists the declared rights a role does not hold; the runtime may execute it (2151). */
const MISSING_ACCESS_ROUTINE = "missing_runtime_access(name)";

/**
 * Declared rights the connected role does not hold, each as a sentence. An
 * object that no longer exists is not one of them: nothing can be held on it,
 * and an operator may drop a table of their own, or a column. A private routine
 * this binary requires has its own finding, so it is left out here.
 */
export async function readMissingRuntimeAccess(
  db: Pick<Database, "execute">,
  { privateRoutines }: Pick<RuntimeDatabasePosture, "privateRoutines">,
): Promise<string[]> {
  if (!privateRoutines.some(({ name, execute }) => name === MISSING_ACCESS_ROUTINE && execute))
    return [`runtime role cannot execute opengeni_private.${MISSING_ACCESS_ROUTINE}`];
  const rows = await db.execute<{
    kind: string;
    schema: string;
    name: string;
    privilege: string;
    guarded: boolean;
  }>(sql`
    select object_kind as kind, object_schema as schema, object_name as name, privilege, guarded
    from opengeni_private.missing_runtime_access(current_user)
    order by object_kind, object_schema, object_name, privilege`);
  const required = new Set(
    privateRoutines
      .filter(runtimeRequiresPrivateRoutineExecute)
      .map(({ name }) => runtimeAccessKey({ kind: "routine", schema: "opengeni_private", name })),
  );
  return Array.from(rows, ({ kind, schema, name, privilege, guarded }) => {
    if (required.has(runtimeAccessKey({ kind, schema, name }))) return [];
    const known = (schema === "target" ? DECLARED_TARGET_TABLES : DECLARED_PRIVATE_TABLES).has(
      name,
    );
    return [
      `runtime role lacks the declared ${privilege} on ${kind} ${schema}.${name}${
        guarded || known
          ? ""
          : "; provisioning grants it once the table has forced row security, a policy and no parent or child"
      }`,
    ];
  }).flat();
}

/**
 * Why the contract table itself cannot be trusted: the runtime must be able to
 * read it and nothing else, under forced row security, and its owner must be
 * the owner of `sessions`. Rows count only when this is empty.
 */
export function untrustedRuntimeAccessContract(
  posture: Pick<RuntimeDatabasePosture, "tables" | "privateTables">,
  runtimeRole: string,
): string | null {
  const table = posture.privateTables.find(({ name }) => name === RUNTIME_ACCESS_CONTRACT_TABLE);
  if (!table) return "runtime access contract is missing";
  const owner = posture.tables.find(({ name }) => name === "sessions")?.owner;
  if (
    !securelyShapedUnknownTable(table, runtimeRole) ||
    table.owner !== owner ||
    heldTableRights(table).some((right) => right !== "SELECT")
  ) {
    return "runtime access contract has unsafe ownership, row security or runtime privileges";
  }
  return table.select ? null : "runtime role cannot read the runtime access contract";
}

/**
 * Every difference between the contract and the catalog, both ways: a row for
 * an object that does not exist, a right without its row, a row without its
 * right. Empty on a migrated and provisioned database.
 */
export function runtimeAccessContractDifferences(
  posture: CatalogObjects,
  declarations: readonly RuntimeAccessDeclaration[],
  targetSchema: string,
): string[] {
  const rows = new Map(declarations.map((row) => [runtimeAccessKey(row), row]));
  const differences: string[] = [];
  for (const { key, held } of catalogAccess(posture, targetSchema)) {
    const label = runtimeAccessKey(key);
    const row = rows.get(label);
    rows.delete(label);
    if (declaresExactly(row, held)) continue;
    const listed = (rights: readonly string[]) => rights.join(", ") || "nothing";
    differences.push(
      `${label}: the runtime holds ${listed(held)}, its row says ${listed(row ? declaredRights(row) : [])}`,
    );
  }
  for (const label of rows.keys()) differences.push(`${label}: has a row but does not exist`);
  return differences.sort();
}
