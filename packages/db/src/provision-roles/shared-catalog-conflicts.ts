const MAX_ATTEMPTS = 20;

/**
 * Roles and databases belong to the whole server, and PostgreSQL has no lock
 * that spans databases. Setups of two databases on one server can therefore
 * change the same role or Temporal database at once, and one of them fails.
 * Repeat the change after exactly those conflicts, so it finds what the other
 * setup created. `change` must be safe to repeat.
 */
export async function retrySharedCatalogConflicts(change: () => Promise<unknown>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await change();
      return;
    } catch (error) {
      if (!isSharedCatalogConflict(error) || attempt === MAX_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(25 * attempt, 250)));
    }
  }
}

function isSharedCatalogConflict(error: unknown): boolean {
  const details = error as {
    code?: unknown;
    message?: unknown;
    routine?: unknown;
    schema_name?: unknown;
    constraint_name?: unknown;
  };
  switch (details.code) {
    case "XX000":
      return (
        details.message === "tuple concurrently updated" && details.routine === "simple_heap_update"
      );
    case "42710":
      return (
        typeof details.message === "string" && /^role ".+" already exists$/u.test(details.message)
      );
    // The database was created after the check that it was missing.
    case "42P04":
      return true;
    case "23505":
      return (
        details.schema_name === "pg_catalog" &&
        (details.constraint_name === "pg_authid_rolname_index" ||
          details.constraint_name === "pg_database_datname_index")
      );
    default:
      return false;
  }
}
