import { collectReferencesDeep } from "@opengeni/contracts";
import {
  forgetVaultItemChatOriginsForSavedReferences,
  listSavedSecretReferencesSince,
  vaultNameKeys,
  type Database,
  type VaultDbContext,
} from "@opengeni/db";

/** The item id or names each reference in `value` may name, once each. */
function savedReferenceTargets(value: unknown): Array<{ itemId?: string; names: string[] }> {
  const targets = new Map<string, { itemId?: string; names: string[] }>();
  for (const reference of collectReferencesDeep(value)) {
    const target =
      reference.target.form === "id"
        ? { itemId: reference.target.itemId, names: [] }
        : { names: [...reference.target.segments] };
    targets.set(JSON.stringify(target), target);
  }
  return [...targets.values()];
}

/**
 * Call before storing anything that keeps secret references to use later
 * (credential profiles, schedules). Such a reference is a use outside any one
 * chat, so secret_delete's erase no longer applies to the items it names
 * (docs/secrets.md, "Deleting items"). Acts as the person saving, so it works
 * for every caller, and matches by item id or name: it may make more items
 * archive-only than the reference resolves to, never fewer.
 */
export async function noteSecretReferencesSaved(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    value: unknown;
  },
): Promise<void> {
  const references = savedReferenceTargets(input.value);
  if (references.length === 0) return;
  await forgetVaultItemChatOriginsForSavedReferences(
    db,
    {
      kind: "subject",
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      subjectId: input.subjectId,
    },
    { references },
  );
}

/**
 * Before secret_delete erases an item: note again the references to it that
 * this workspace stored for later (schedules, app syncs, event triggers,
 * credential profiles) since shortly before it was created. Releases before
 * 2060 store them without {@link noteSecretReferencesSaved}, so while one runs
 * next to this one (a rolling deploy, a mixed or rolled-back self-hosted
 * install) its saves would otherwise leave an item erasable that a schedule or
 * profile still names. Only references that can name this item (its id, name
 * or an earlier name) are noted, so references that name only other items
 * leave those items as they are. The
 * margin covers a save whose transaction started before the item's and
 * clocks that set `updated_at` on the app server. Removable once no release
 * before 2060 can run against the database (a later migration they refuse).
 */
export async function noteSecretReferencesSavedSinceItemCreated(
  db: Database,
  context: VaultDbContext,
  input: {
    accountId: string;
    workspaceId: string;
    item: { id: string; name: string; aliases: readonly string[]; createdAt: string };
  },
): Promise<void> {
  const since = new Date(Date.parse(input.item.createdAt) - SAVED_REFERENCE_MARGIN_MS);
  const saved = await listSavedSecretReferencesSince(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    since,
  });
  const targets = savedReferenceTargets(saved);
  if (targets.length === 0) return;
  const itemNames = [input.item.name, ...input.item.aliases];
  const keys = await vaultNameKeys(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    names: [...itemNames, ...targets.flatMap((target) => target.names)],
  });
  const itemKeys = new Set(itemNames.flatMap((name) => keys.get(name) ?? []));
  const itemId = input.item.id.toLowerCase();
  const references = targets.filter(
    (target) =>
      target.itemId?.toLowerCase() === itemId ||
      target.names.some((name) => itemKeys.has(keys.get(name) ?? "")),
  );
  if (references.length === 0) return;
  await forgetVaultItemChatOriginsForSavedReferences(db, context, { references });
}

/** How long before an item's creation a save may have started (see above). */
const SAVED_REFERENCE_MARGIN_MS = 60 * 60 * 1000;
