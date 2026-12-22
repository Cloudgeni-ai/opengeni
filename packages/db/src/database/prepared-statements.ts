/**
 * Whether a pool should use named prepared statements when the operator has not
 * said. A direct Postgres connection should: postgres-js otherwise sends every
 * parameterized statement unnamed and must wait for a Describe reply before it
 * can Bind, so each such statement costs two round trips instead of one, and the
 * server re-parses and re-plans it every time. A transaction-pooling PgBouncer
 * must not: named statements live on one backend, the pooler hands the next
 * transaction a different one, and execution intermittently fails with
 * `prepared statement "s_N" does not exist`. Port 6432 is the only signal the URL
 * carries; other poolers need `preparedStatements: false` explicitly.
 */
export function defaultDatabasePreparedStatements(databaseUrl: string): boolean {
  const authority = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?([^/?#]*)/i.exec(databaseUrl)?.[1] ?? "";
  return !authority.split(",").some((host) => host.endsWith(`:${PGBOUNCER_PORT}`));
}

/** PgBouncer's port, which Azure Flexible Server's built-in pooler always uses. */
export const PGBOUNCER_PORT = "6432";
