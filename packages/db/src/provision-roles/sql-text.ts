/** The login role the runtime connects as, and the schema that holds Opengeni's tables. */
export type AppRoleTarget = { role: string; schema: string };

export function identifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

export function literal(value: string): `'${string}'` {
  return `'${value.replace(/'/g, "''")}'`;
}
