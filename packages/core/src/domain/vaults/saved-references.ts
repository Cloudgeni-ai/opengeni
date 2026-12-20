import { collectReferencesDeep } from "@opengeni/contracts";
import { forgetVaultItemChatOriginsForSavedReferences, type Database } from "@opengeni/db";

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
    /** What keeps the references, for example "credential_profile". */
    store: string;
    value: unknown;
  },
): Promise<void> {
  const references = collectReferencesDeep(input.value);
  if (references.length === 0) return;
  await forgetVaultItemChatOriginsForSavedReferences(
    db,
    {
      kind: "subject",
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      subjectId: input.subjectId,
    },
    {
      store: input.store,
      references: references.map((reference) =>
        reference.target.form === "id"
          ? { itemId: reference.target.itemId, names: [] }
          : { names: [...reference.target.segments] },
      ),
    },
  );
}
