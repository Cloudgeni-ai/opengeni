import type { ApiRouteDeps } from "@opengeni/core";
import { SiteDataError, type SiteDataAudience } from "@opengeni/db";
import { liveMemberGrant, requireToolDataReader } from "./site-tool-data";

/**
 * Collection and database audiences (docs/app-server-code.md, "Data from
 * shared accounts"). An app declares who each collection and its SQL
 * database are for: `app` (everyone the app reaches) or `members` (only
 * signed-in, live members of the app's workspace). Data from the workspace's
 * shared accounts is written only into `members`, which the store checks in
 * the write's own transaction (`SiteDataCaller.sharedAccount`).
 *
 * The audience is a limit on top of the stored tool data rule
 * (site-tool-data.ts), never instead of it: a read needs both, so a
 * `members` target holding a connector's data is still read only by members
 * who may use that connector.
 */

type Scope = { accountId: string; workspaceId: string };
type Deps = Parameters<typeof requireToolDataReader>[0];

export const MEMBERS_AUDIENCE = "members_audience";

/**
 * Refuse a read of a `members` collection or database unless the reader is
 * a live member of the workspace. `system` readers are the app's own
 * automation (its syncs and webhook deliveries); server code passes its
 * run's verified viewer.
 */
export async function requireAudienceReader(
  deps: Pick<ApiRouteDeps, "db">,
  input: {
    scope: Scope;
    audience: SiteDataAudience;
    /** What is read, for the refusal: a collection's name or "This app's database". */
    name: string;
    reader: { subjectId: string | null } | "system";
  },
): Promise<void> {
  if (input.audience !== "members" || input.reader === "system") return;
  const member = input.reader.subjectId
    ? await liveMemberGrant(deps, input.scope, input.reader.subjectId)
    : null;
  if (!member)
    throw new SiteDataError(
      "forbidden",
      `${input.name} is only for members of this app's workspace, so only they can see it.`,
      { code: MEMBERS_AUDIENCE },
    );
}

/**
 * Refuse a read of an app's collection or database unless the reader passes
 * both its audience and the stored tool data rule for `target`
 * (`collection:<name>` or `sql`).
 */
export async function requireAppDataReader(
  deps: Deps,
  input: {
    scope: Scope;
    siteId: string;
    target: string;
    audience: SiteDataAudience;
    name: string;
    reader: { subjectId: string | null } | "system";
  },
): Promise<void> {
  await requireAudienceReader(deps, input);
  await requireToolDataReader(deps, input);
}
