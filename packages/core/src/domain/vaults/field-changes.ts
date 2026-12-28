import { secretNameKey } from "@opengeni/contracts";
import { VaultError } from "@opengeni/db";

type FieldChange = {
  fieldId?: string | undefined;
  name: string;
  restoreVersion?: number | undefined;
  remove?: true | undefined;
};

/**
 * The field each change of one save means, in the order to apply them. An id
 * decides; without one that exists, the name does. A name whose field another
 * change renames or removes means a new field, whichever change comes first.
 * New fields go last, when every name that the save frees is free.
 */
export function matchFieldChanges<C extends FieldChange, F extends { id: string; name: string }>(
  changes: readonly C[],
  existing: readonly F[],
): Array<{ input: C; current: F | undefined }> {
  const byId = new Map(existing.map((field) => [field.id, field]));
  const byName = new Map(existing.map((field) => [secretNameKey(field.name), field]));
  const resolved = changes.map((input) => {
    const key = secretNameKey(input.name);
    const listed = input.fieldId === undefined ? undefined : byId.get(input.fieldId);
    return { input, key, listed, current: listed ?? byName.get(key) };
  });

  const removed = new Set<string>();
  for (const { input, listed } of resolved) if (listed && input.remove) removed.add(listed.id);
  // The new name of each field that is renamed by its id and stays.
  const renamed = new Map<string, string>();
  for (const { key, listed } of resolved) {
    if (!listed || removed.has(listed.id)) continue;
    if (secretNameKey(listed.name) === key) renamed.delete(listed.id);
    else renamed.set(listed.id, key);
  }
  for (const { input, current } of resolved) {
    if (current && input.remove && !renamed.has(current.id)) removed.add(current.id);
  }
  const taken = new Set(renamed.values());

  const matched: Array<{ input: C; current: F | undefined }> = [];
  const added: typeof matched = [];
  const removedSoFar = new Set<string>();
  for (const { input, key, listed, current } of resolved) {
    const adds = !input.remove && input.restoreVersion === undefined;
    if (listed) {
      if (!input.remove && removedSoFar.has(listed.id)) {
        throw new VaultError(
          "vault_field_not_found",
          `${input.name} is removed earlier in the same save`,
          { field: input.name, fieldId: listed.id },
        );
      }
    } else if (current && renamed.has(current.id) && !adds) {
      throw new VaultError(
        "vault_field_not_found",
        `${input.name} is renamed in the same save; use its field id`,
        { field: input.name },
      );
    } else if (!current || (adds && (renamed.has(current.id) || removed.has(current.id)))) {
      if (taken.has(key)) {
        throw new VaultError(
          "vault_name_conflict",
          `Another field is renamed to ${input.name} in the same save; use another name`,
          { field: input.name },
        );
      }
      (adds ? added : matched).push({ input, current: undefined });
      continue;
    }
    matched.push({ input, current });
    if (current && input.remove) removedSoFar.add(current.id);
  }
  return [...matched, ...added];
}
