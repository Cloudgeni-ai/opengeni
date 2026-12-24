/** Blank single-quoted literals: SQL text inside a string is not DDL here. */
export function stripStringLiterals(text: string): string {
  return text.replace(/'(?:[^']|'')*'/g, "''");
}
