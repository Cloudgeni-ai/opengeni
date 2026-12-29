import { isAppSyncServerCodeTool, type AppPackage } from "@opengeni/contracts";
import { readAppSyncDefinition } from "../app-sync/definition";

/**
 * Audiences for packages exported before collections and databases declared
 * them (docs/app-server-code.md, "Data from shared accounts"). An entry
 * without one comes from an older package, or from a target whose audience
 * was never set (exports since write only audiences that were set; a target
 * never set reads as app, and a shared sync's first run makes it members).
 * In an older package, data from the
 * workspace's shared accounts was kept to members who may use its connector
 * by the target's stored tool data marks, whatever the target said; here such
 * data goes only into members-only targets. So each such entry the package
 * fills with shared-account data becomes members-only, as its data would
 * have been restricted before:
 * - the target of a shared sync of a connected tool;
 * - the target of a sync of the app's server code, when that code calls
 *   tools or uses vault secrets (`reachesSharedAccounts`).
 * Collections such code writes directly are not inferred: the package can't
 * say which they are, and the code's first write marks the collection and
 * makes it members-only, as that write marked it before (app-server
 * `data.write`). So a collection it never writes, like a guest form, keeps
 * everyone it reached.
 * Each sync is read as install and upgrade read it (`readAppSyncDefinition`:
 * its defaults, such as shared mode, and a table target's collection), and
 * one they can't read limits nothing, since it won't be installed.
 * An audience the package states is kept as stated, never widened.
 */
export function withInferredAudiences(
  pkg: AppPackage,
  /** The app's server code after this install or upgrade calls tools or uses vault secrets. */
  reachesSharedAccounts: boolean,
): AppPackage {
  const collections = new Set<string>();
  let database = false;
  for (const raw of pkg.syncs) {
    const { events: _events, ...withoutEvents } = raw;
    const parsed = readAppSyncDefinition(withoutEvents);
    if (!parsed.success) continue;
    const sync = parsed.data;
    if (sync.mode !== "shared") continue;
    if (isAppSyncServerCodeTool(sync.tool) && !reachesSharedAccounts) continue;
    if (sync.target) database = true;
    else collections.add(sync.collection);
  }
  return {
    ...pkg,
    data: {
      ...pkg.data,
      collections: pkg.data.collections.map((collection) =>
        collection.audience === undefined && collections.has(collection.name)
          ? { ...collection, audience: "members" }
          : collection,
      ),
    },
    sql: pkg.sql.audience === undefined && database ? { ...pkg.sql, audience: "members" } : pkg.sql,
  };
}

/** Whether server code in a package's shape calls tools or uses vault secrets. */
export function packageServerReachesSharedAccounts(
  server:
    | { tools?: readonly unknown[] | undefined; secrets?: readonly unknown[] | undefined }
    | null
    | undefined,
): boolean {
  return (server?.tools?.length ?? 0) > 0 || (server?.secrets?.length ?? 0) > 0;
}
