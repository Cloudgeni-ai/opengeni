import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type postgres from "postgres";

const DROPPED: ReadonlySet<string> = new Set(
  [
    ...readFileSync(
      resolve(import.meta.dir, "../../drizzle/2153_drop_first_knowledge_store.sql"),
      "utf8",
    ).matchAll(/^DROP FUNCTION (.+);$/gmu),
  ].map((match) => match[1]!.replaceAll(", ", ",")),
);

/**
 * Whether migration 2153 dropped this routine. Tests of older migrations list
 * every routine those changed; the ones dropped since are no longer there.
 */
export function droppedWithFirstKnowledgeStore(signature: string, dataSchema: string): boolean {
  return DROPPED.has(signature.replaceAll(", ", ",").replace(`${dataSchema}.`, ""));
}

/**
 * The historical Knowledge readers ask this routine about an entry's imported
 * version. No entry has one, so it only has to exist for them to be created.
 */
export async function installLegacyVersionVisible(admin: postgres.Sql): Promise<void> {
  await admin.unsafe(`CREATE OR REPLACE FUNCTION knowledge_legacy_version_visible(p_account uuid, p_version uuid)
    RETURNS boolean LANGUAGE sql STABLE AS 'SELECT false'`);
}
