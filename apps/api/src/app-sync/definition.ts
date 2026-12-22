import { AppSyncDefinition } from "@opengeni/contracts";

/**
 * A package's sync read as a definition, as install and upgrade read it (with
 * its defaults, such as `mode: "shared"`). One that fills a Site SQL table may
 * leave out `collection`; it is the table's name. Callers leave out `events`,
 * which may be in a newer format and doesn't change what the sync fills.
 */
export function readAppSyncDefinition(raw: Record<string, unknown>) {
  const target = raw.target as { table?: unknown } | null | undefined;
  return AppSyncDefinition.safeParse(
    raw.collection === undefined && typeof target?.table === "string"
      ? { ...raw, collection: target.table }
      : raw,
  );
}
