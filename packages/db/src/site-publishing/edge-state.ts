import { sql } from "drizzle-orm";
import { type Database, rawRows, withRlsContext } from "../database";
import { laneState, setHostnameLane } from "./hostnames";
import { LABEL, READ_ONLY } from "./rows";

/**
 * Cheap re-read after an edge write: the generation of the Site live on the
 * label now (null when none is), with no lock and no new generation. The
 * writer compares it with what it wrote and syncs again when it moved.
 */
export async function readSiteHostnameLiveGeneration(
  db: Database,
  label: string,
): Promise<{ siteId: string; generation: number } | null> {
  if (!LABEL.test(label)) return null;
  return await db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    await setHostnameLane(tx, label);
    const { hostname } = await laneState(tx, label);
    await setHostnameLane(tx, "");
    if (!hostname || hostname.releasedAt !== null) return null;
    const scope = { accountId: hostname.accountId, workspaceId: hostname.workspaceId };
    return await withRlsContext(
      tx,
      scope,
      async (scoped) => {
        const [row] = await rawRows<{ generation: string | number; label: string }>(
          scoped,
          sql`select generation, label from site_publications
            where workspace_id = ${scope.workspaceId} and site_id = ${hostname.siteId}`,
        );
        return row && row.label === label
          ? { siteId: hostname.siteId, generation: Number(row.generation) }
          : null;
      },
      undefined,
      "none",
    );
  }, READ_ONLY);
}
