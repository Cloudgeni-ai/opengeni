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
 * decides; without one that exists, the name does. A name that another change
 * of the save frees (its field is renamed or removed) means a new field, which
 * goes last so that the name is free by then.
 */
export function matchFieldChanges<C extends FieldChange, F extends { id: string; name: string }>(
  changes: readonly C[],
  existing: readonly F[],
): Array<{ input: C; current: F | undefined }> {
  const byId = new Map(existing.map((field) => [field.id, field]));
  const byName = new Map(existing.map((field) => [secretNameKey(field.name), field]));
  const removedById = new Set<string>();
  const newNames = new Map<string, string>();
  for (const { fieldId, name, remove } of changes) {
    if (fieldId === undefined || !byId.has(fieldId)) continue;
    if (remove) removedById.add(fieldId);
    else newNames.set(fieldId, secretNameKey(name));
  }
  const matched: Array<{ input: C; current: F | undefined }> = [];
  const added: typeof matched = [];
  const removed = new Set<string>();
  for (const input of changes) {
    const listed = input.fieldId === undefined ? undefined : byId.get(input.fieldId);
    const key = secretNameKey(input.name);
    const current = listed ?? byName.get(key);
    if (listed && removed.has(listed.id) && !input.remove) {
      throw new VaultError(
        "vault_field_not_found",
        `${input.name} is removed earlier in the same save`,
        { field: input.name, fieldId: listed.id },
      );
    }
    if (listed || !current) {
      matched.push({ input, current });
      if (listed && input.remove) removed.add(listed.id);
      continue;
    }
    const renamed = !removedById.has(current.id) && (newNames.get(current.id) ?? key) !== key;
    const adds = !input.remove && input.restoreVersion === undefined;
    if (renamed && !adds) {
      throw new VaultError(
        "vault_field_not_found",
        `${input.name} is renamed in the same save; use its field id`,
        { field: input.name },
      );
    }
    if (!adds || !(renamed || removedById.has(current.id) || removed.has(current.id))) {
      matched.push({ input, current });
      if (input.remove) removed.add(current.id);
      continue;
    }
    for (const [id, name] of newNames) {
      if (name === key && id !== current.id && !removedById.has(id)) {
        throw new VaultError(
          "vault_name_conflict",
          `Two fields would be named ${input.name}; use another name`,
          { field: input.name },
        );
      }
    }
    added.push({ input, current: undefined });
  }
  return [...matched, ...added];
}
