import { expect, test } from "bun:test";
import {
  heldTableRights,
  rowRightsAreCovered,
  runtimeAccessContractDifferences,
  runtimeAccessNewerThanThisBinary,
} from "../src/runtime-posture/access-contract";
import type {
  RuntimeAccessDeclaration,
  RuntimeDatabasePosture,
  RuntimeTablePosture,
  RuntimeTargetRoutinePosture,
} from "../src/runtime-posture/types";

type Catalog = Pick<
  RuntimeDatabasePosture,
  "tables" | "privateTables" | "targetRoutines" | "privateRoutines"
>;

const table = (name: string, change: Partial<RuntimeTablePosture> = {}): RuntimeTablePosture => ({
  name,
  owner: "opengeni_migrator",
  rlsEnabled: true,
  rlsForced: true,
  rlsActive: true,
  policyCount: 1,
  artifactOutboxDispatcherPolicy: false,
  artifactMaterializerPolicy: false,
  select: false,
  insert: false,
  update: false,
  delete: false,
  truncate: false,
  references: false,
  trigger: false,
  ...change,
});

const routine = (
  name: string,
  change: Partial<RuntimeTargetRoutinePosture> = {},
): RuntimeTargetRoutinePosture => ({
  name,
  owner: "opengeni_migrator",
  execute: true,
  publicExecute: false,
  securityDefiner: true,
  ...change,
});

const catalog = (change: Partial<Catalog> = {}): Catalog => ({
  tables: [],
  privateTables: [],
  targetRoutines: [],
  privateRoutines: [],
  ...change,
});

const row = (
  kind: RuntimeAccessDeclaration["kind"],
  schema: RuntimeAccessDeclaration["schema"],
  name: string,
  rights: string[],
  columnRights: RuntimeAccessDeclaration["columnRights"] = {},
): RuntimeAccessDeclaration => ({ kind, schema, name, rights, columnRights });

test("the contract and the catalog agree only when every row and every right match, both ways", () => {
  const posture = catalog({
    tables: [
      table("open_rows", { select: true, insert: true }),
      table("titled_rows", {
        select: true,
        columnPrivileges: ["UPDATE"],
        columnRights: { UPDATE: ["title", "state"] },
      }),
      table("closed_rows"),
    ],
    privateTables: [table("open_rows", { select: true })],
    targetRoutines: [routine("open_rows(uuid)")],
    privateRoutines: [
      routine("helper()", { securityDefiner: false }),
      routine("closed_helper()", { execute: false }),
      routine("extension_helper()", { extensionMember: true }),
    ],
  });
  const rows = [
    row("table", "target", "open_rows", ["INSERT", "SELECT"]),
    row("table", "target", "titled_rows", ["SELECT"], { UPDATE: ["state", "title"] }),
    row("table", "opengeni_private", "open_rows", ["SELECT"]),
    row("routine", "target", "open_rows(uuid)", ["EXECUTE"]),
    row("routine", "opengeni_private", "helper()", ["EXECUTE"]),
  ];
  const differences = (changed: readonly RuntimeAccessDeclaration[]) =>
    runtimeAccessContractDifferences(posture, changed, "og_data");
  const without = (index: number, ...added: RuntimeAccessDeclaration[]) =>
    differences([...rows.slice(0, index), ...rows.slice(index + 1), ...added]);
  expect(differences(rows)).toEqual([]);
  expect(differences([...rows].reverse())).toEqual([]);

  // A right without its row, whatever kind of object holds it.
  expect(without(0)).toEqual([
    "table target.open_rows: the runtime holds INSERT, SELECT, its row says nothing",
  ]);
  expect(without(4)).toEqual([
    "routine opengeni_private.helper(): the runtime holds EXECUTE, its row says nothing",
  ]);
  // A row that says too little, too much, or names other columns.
  expect(without(0, row("table", "target", "open_rows", ["SELECT"]))).toEqual([
    "table target.open_rows: the runtime holds INSERT, SELECT, its row says SELECT",
  ]);
  expect(without(2, row("table", "opengeni_private", "open_rows", ["SELECT", "DELETE"]))).toEqual([
    "table opengeni_private.open_rows: the runtime holds SELECT, its row says DELETE, SELECT",
  ]);
  expect(without(1, row("table", "target", "titled_rows", ["SELECT", "UPDATE"]))).toEqual([
    "table target.titled_rows: the runtime holds SELECT, UPDATE (state, title), its row says SELECT, UPDATE",
  ]);
  expect(
    without(1, row("table", "target", "titled_rows", ["SELECT"], { UPDATE: ["title"] })),
  ).toEqual([
    "table target.titled_rows: the runtime holds SELECT, UPDATE (state, title), its row says SELECT, UPDATE (title)",
  ]);
  // A row for an object the runtime holds nothing on, or that does not exist.
  expect(
    differences([
      ...rows,
      row("table", "target", "closed_rows", ["SELECT"]),
      row("routine", "opengeni_private", "closed_helper()", ["EXECUTE"]),
      row("routine", "opengeni_private", "helper(uuid)", ["EXECUTE"]),
      row("table", "target", "dropped_rows", ["SELECT"]),
    ]),
  ).toEqual([
    "routine opengeni_private.closed_helper(): the runtime holds nothing, its row says EXECUTE",
    "routine opengeni_private.helper(uuid): has a row but does not exist",
    "table target.closed_rows: the runtime holds nothing, its row says SELECT",
    "table target.dropped_rows: has a row but does not exist",
  ]);
});

test("every kind of table right counts, on the table or on some of its columns", () => {
  expect(
    heldTableRights(
      table("rows", {
        select: true,
        truncate: true,
        trigger: true,
        columnPrivileges: ["SELECT", "REFERENCES", "INSERT"],
        columnRights: { INSERT: ["title", "state"] },
        extraPrivileges: ["MAINTAIN"],
      }),
    ),
  ).toEqual([
    "INSERT (state, title)",
    "MAINTAIN",
    "REFERENCES (some columns)",
    "SELECT",
    "TRIGGER",
    "TRUNCATE",
  ]);
});

test("a row covers the rights it names and any part of them, and nothing beyond", () => {
  const things = row("table", "target", "things", ["SELECT", "DELETE"], {
    UPDATE: ["title", "state"],
  });
  const update = (columns?: string[]) => ({
    columnPrivileges: ["UPDATE"],
    ...(columns ? { columnRights: { UPDATE: columns } } : {}),
  });
  const cases: [Partial<RuntimeTablePosture>, boolean][] = [
    [{ select: true, delete: true, ...update(["state", "title"]) }, true],
    // One right taken away, a column dropped, some columns of a right on them all.
    [{ select: true, ...update(["state", "title"]) }, true],
    [{ select: true, delete: true, ...update(["title"]) }, true],
    [{ columnPrivileges: ["SELECT"], columnRights: { SELECT: ["title"] } }, true],
    [{}, true],
    // More than it names, on the table or on another column.
    [{ select: true, insert: true }, false],
    [{ update: true }, false],
    [update(["title", "owner"]), false],
    // Columns the inspection did not name can't be compared.
    [update(), false],
  ];
  for (const [held, covered] of cases)
    expect({ held, covered: rowRightsAreCovered(table("things", held), things) }).toEqual({
      held,
      covered,
    });
  expect(rowRightsAreCovered(table("things"), undefined)).toBe(true);
  expect(rowRightsAreCovered(table("things", { select: true }), undefined)).toBe(false);
});

test("readiness reads rows only for newer objects whose rights need one", () => {
  const known = catalog({
    tables: [table("sessions", { select: true })],
    privateRoutines: [routine("current_account_id()")],
  });
  expect(runtimeAccessNewerThanThisBinary(known, "public")).toEqual([]);
  const newer = catalog({
    tables: [...known.tables, table("future_rows", { select: true }), table("future_closed_rows")],
    privateTables: [table("future_rows", { columnPrivileges: ["SELECT"] })],
    targetRoutines: [routine("future_definer()"), routine("future_closed()", { execute: false })],
    privateRoutines: [
      ...known.privateRoutines,
      routine("future_definer(uuid)"),
      routine("future_invoker()", { securityDefiner: false }),
      routine("future_extension()", { extensionMember: true }),
    ],
  });
  expect(runtimeAccessNewerThanThisBinary(newer, "public")).toEqual([
    { kind: "table", schema: "target", name: "future_rows" },
    { kind: "table", schema: "opengeni_private", name: "future_rows" },
    { kind: "routine", schema: "target", name: "future_definer()" },
    { kind: "routine", schema: "opengeni_private", name: "future_definer(uuid)" },
  ]);
});
