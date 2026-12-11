/* ----------------------------------------------------------------------------
   Tool rows: the rule for which tool-call rows open, shared by the web
   `ActivityDisclosure` and the native one. Pure and dependency-free.
   -------------------------------------------------------------------------- */

/**
 * Whether tool-call rows open. `expandable` (the default) lets a row with
 * details open to show them; `static` keeps tool-call rows single lines that
 * never open, with the exceptions `isStaticToolRow` names.
 */
export type ToolRows = "expandable" | "static";

/**
 * Whether one tool-call row stays a single line that never opens. Only under
 * `static`, and never for a row that can open and shows a failure (failed
 * status, red icon or a bad chip such as a non-zero exit), because its body is
 * the only place the error shows, nor for a row its renderer opens by default,
 * because its body is the result (a generated image, a published file). A
 * failed row its renderer marks `expandable: false` has no error body, so it
 * stays static like any other.
 */
export function isStaticToolRow(
  toolRows: ToolRows,
  row: {
    expandable?: boolean | undefined;
    failed?: boolean | undefined;
    iconTone?: string | undefined;
    chipTone?: string | undefined;
    defaultOpen?: boolean | undefined;
  },
): boolean {
  if (toolRows !== "static") return false;
  const showsFailure = row.failed === true || row.iconTone === "failed" || row.chipTone === "bad";
  return !(showsFailure && row.expandable !== false) && row.defaultOpen !== true;
}
