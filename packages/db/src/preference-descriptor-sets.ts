import type { PreferenceRegistryDescriptor } from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import type { Database } from "./database";
import * as schema from "./schema";

type SnapshotDescriptorKey = {
  accountId: string;
  workspaceId: string;
  initiatingHumanSubjectId: string;
  descriptorHash: string;
  descriptors: PreferenceRegistryDescriptor[] | null;
};

/**
 * A preference snapshot's frozen descriptor list. Rows written since
 * migration 2082 may leave `descriptors` null and name the list stored once in
 * preference_registry_descriptor_sets by (account, workspace, initiating human,
 * descriptor hash); older rows carry their own copy. Read with the same row
 * security context as the snapshot itself.
 */
export async function preferenceSnapshotDescriptors(
  db: Database,
  snapshot: SnapshotDescriptorKey,
): Promise<PreferenceRegistryDescriptor[]> {
  if (snapshot.descriptors !== null) return snapshot.descriptors;
  const sets = schema.preferenceRegistryDescriptorSets;
  const [stored] = await db
    .select({ descriptors: sets.descriptors })
    .from(sets)
    .where(
      and(
        eq(sets.accountId, snapshot.accountId),
        eq(sets.workspaceId, snapshot.workspaceId),
        eq(sets.initiatingHumanSubjectId, snapshot.initiatingHumanSubjectId),
        eq(sets.descriptorHash, snapshot.descriptorHash),
      ),
    )
    .limit(1);
  if (!stored) {
    throw new Error("Preference snapshot names a descriptor set that is not readable");
  }
  return stored.descriptors;
}
