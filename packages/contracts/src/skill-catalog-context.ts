/** Durable, model-visible catalog context. Text markers survive SDK/provider replay. */
export const SKILL_CATALOG_CONTEXT_PREFIX = "<opengeni_skill_catalog>\n";
export const SKILL_CATALOG_CONTEXT_SUFFIX = "\n</opengeni_skill_catalog>";
/**
 * A change to the index a session already holds: only the entries that were
 * added, changed or removed. The full index is sent at session start and
 * after compaction; between those, a Skill save appends one of these instead
 * of another full copy (up to 96 KB) of the index.
 */
export const SKILL_CATALOG_UPDATE_CONTEXT_PREFIX = "<opengeni_skill_catalog_update>\n";
export const SKILL_CATALOG_UPDATE_CONTEXT_SUFFIX = "\n</opengeni_skill_catalog_update>";
const GUIDANCE =
  "This is the current configured Skill index and replaces earlier configured Skill indexes. " +
  "Entries describe discoverability, not permission or full instructions. " +
  "Use skill_read for instructions and skill_search for current discovery; tool authorization remains authoritative.\n\n";
const UPDATE_GUIDANCE =
  "This updates the configured Skill index above. " +
  "An entry listed here is new or replaces the entry of the same Skill, a removed entry no longer applies, and every other entry is unchanged.\n\n";
const UPDATED_HEADING = "Added or changed:";
const REMOVED_HEADING = "Removed:";

export function skillCatalogContextItem(catalog: string): Record<string, unknown> {
  return {
    type: "message",
    role: "developer",
    content: SKILL_CATALOG_CONTEXT_PREFIX + GUIDANCE + catalog + SKILL_CATALOG_CONTEXT_SUFFIX,
  };
}

/** The text of a developer/system message, accepting the Chat Completions projection and SDK text parts. */
function contextMessageText(item: Record<string, unknown>): string | null {
  if (item.type === "unknown" && item.providerData && typeof item.providerData === "object") {
    const data = item.providerData as Record<string, unknown>;
    if (data.type === "message") return contextMessageText(data);
  }
  if (item.type !== "message" || (item.role !== "developer" && item.role !== "system")) return null;
  return typeof item.content === "string"
    ? item.content
    : Array.isArray(item.content) &&
        item.content.every(
          (part) =>
            part &&
            (part.type === "input_text" || part.type === "output_text" || part.type === "text") &&
            typeof part.text === "string",
        )
      ? item.content.map((part) => part.text).join("")
      : null;
}

/** Accept the Chat Completions projection and SDK text-part normalization too. */
export function readSkillCatalogContext(item: Record<string, unknown>): string | null {
  const content = contextMessageText(item);
  const prefix = SKILL_CATALOG_CONTEXT_PREFIX + GUIDANCE;
  return content?.startsWith(prefix) && content.endsWith(SKILL_CATALOG_CONTEXT_SUFFIX)
    ? content.slice(prefix.length, -SKILL_CATALOG_CONTEXT_SUFFIX.length)
    : null;
}

export function skillCatalogUpdateContextItem(update: string): Record<string, unknown> {
  return {
    type: "message",
    role: "developer",
    content:
      SKILL_CATALOG_UPDATE_CONTEXT_PREFIX +
      UPDATE_GUIDANCE +
      update +
      SKILL_CATALOG_UPDATE_CONTEXT_SUFFIX,
  };
}

/** The update body of a {@link skillCatalogUpdateContextItem}, or null for any other item. */
export function readSkillCatalogUpdateContext(item: Record<string, unknown>): string | null {
  const content = contextMessageText(item);
  const prefix = SKILL_CATALOG_UPDATE_CONTEXT_PREFIX + UPDATE_GUIDANCE;
  if (!content?.startsWith(prefix) || !content.endsWith(SKILL_CATALOG_UPDATE_CONTEXT_SUFFIX))
    return null;
  const update = content.slice(prefix.length, -SKILL_CATALOG_UPDATE_CONTEXT_SUFFIX.length);
  return parseSkillCatalogUpdate(update) ? update : null;
}

/**
 * A rendered index as its header lines, its entry lines keyed by Skill, and
 * its trailing notice lines. Null when the text is not a well-formed index
 * (entries split by other lines, an unreadable or repeated entry), which is
 * then only ever replaced as a whole.
 */
type ParsedSkillCatalog = {
  head: string[];
  entries: Map<string, string>;
  tail: string[];
};

const ENTRY_PREFIX = "- {";

/** An entry's identity: its id when the index shows one, otherwise its name. */
function entryKey(line: string): string | null {
  let entry: unknown;
  try {
    entry = JSON.parse(line.slice(2));
  } catch {
    return null;
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const { id, name } = entry as { id?: unknown; name?: unknown };
  if (typeof id === "string" && id) return `id:${id}`;
  return typeof name === "string" && name ? `name:${name}` : null;
}

function parseSkillCatalog(catalog: string): ParsedSkillCatalog | null {
  const lines = catalog.split("\n");
  const first = lines.findIndex((line) => line.startsWith(ENTRY_PREFIX));
  if (first === -1) return { head: lines, entries: new Map(), tail: [] };
  let end = first;
  while (end < lines.length && lines[end]!.startsWith(ENTRY_PREFIX)) end += 1;
  const tail = lines.slice(end);
  if (tail.some((line) => line.startsWith(ENTRY_PREFIX))) return null;
  const entries = new Map<string, string>();
  for (const line of lines.slice(first, end)) {
    const key = entryKey(line);
    if (key === null || entries.has(key)) return null;
    entries.set(key, line);
  }
  return { head: lines.slice(0, first), entries, tail };
}

function renderParsedSkillCatalog(catalog: ParsedSkillCatalog): string {
  return [...catalog.head, ...catalog.entries.values(), ...catalog.tail].join("\n");
}

function sameLines(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((line, index) => line === right[index]);
}

/**
 * Two rendered indexes list the same Skills with the same entries and the
 * same notices, in any entry order. An index rebuilt from updates lists
 * Skills in the order they arrived, not the order a fresh render uses, and
 * shows the model exactly the same thing.
 */
export function sameSkillCatalog(left: string, right: string): boolean {
  if (left === right) return true;
  const a = parseSkillCatalog(left);
  const b = parseSkillCatalog(right);
  if (!a || !b) return false;
  if (!sameLines(a.head, b.head) || !sameLines(a.tail, b.tail)) return false;
  if (a.entries.size !== b.entries.size) return false;
  for (const [key, line] of a.entries) if (b.entries.get(key) !== line) return false;
  return true;
}

type ParsedSkillCatalogUpdate = { upserted: string[]; removed: string[] };

function parseSkillCatalogUpdate(update: string): ParsedSkillCatalogUpdate | null {
  const result: ParsedSkillCatalogUpdate = { upserted: [], removed: [] };
  let section: string[] | null = null;
  for (const line of update.split("\n")) {
    if (line === UPDATED_HEADING) section = result.upserted;
    else if (line === REMOVED_HEADING) section = result.removed;
    else if (section && line.startsWith(ENTRY_PREFIX) && entryKey(line) !== null)
      section.push(line);
    else return null;
  }
  return result.upserted.length + result.removed.length > 0 ? result : null;
}

/** How a removed entry is named: only the identity fields it was listed with. */
function removedEntryLine(line: string): string {
  const { id, name } = JSON.parse(line.slice(2)) as { id?: string; name?: string };
  return `- ${JSON.stringify({ ...(id ? { id } : {}), name })}`;
}

/**
 * The update that turns the index the model holds into `next`: the entries
 * added or changed and the ones removed. Null when only a full index can say
 * it: either text is not a well-formed index, the header or notices changed,
 * nothing changed, or the update would not be smaller than the full index.
 */
export function skillCatalogUpdate(previous: string, next: string): string | null {
  const before = parseSkillCatalog(previous);
  const after = parseSkillCatalog(next);
  if (!before || !after) return null;
  if (!sameLines(before.head, after.head) || !sameLines(before.tail, after.tail)) return null;
  const upserted = [...after.entries].filter(([key, line]) => before.entries.get(key) !== line);
  const removed = [...before.entries].filter(([key]) => !after.entries.has(key));
  if (upserted.length === 0 && removed.length === 0) return null;
  const update = [
    ...(upserted.length ? [UPDATED_HEADING, ...upserted.map(([, line]) => line)] : []),
    ...(removed.length
      ? [REMOVED_HEADING, ...removed.map(([, line]) => removedEntryLine(line))]
      : []),
  ].join("\n");
  const updateBytes = new TextEncoder().encode(UPDATE_GUIDANCE + update).length;
  const fullBytes = new TextEncoder().encode(GUIDANCE + next).length;
  return updateBytes < fullBytes ? update : null;
}

/**
 * The index after an update: changed entries replace theirs in place, new
 * ones follow the existing entries, removed ones are dropped. Null when either
 * text is not well formed; the caller then keeps the index it had.
 */
export function applySkillCatalogUpdate(catalog: string, update: string): string | null {
  const parsed = parseSkillCatalog(catalog);
  const changes = parseSkillCatalogUpdate(update);
  if (!parsed || !changes) return null;
  for (const line of changes.upserted) parsed.entries.set(entryKey(line)!, line);
  for (const line of changes.removed) parsed.entries.delete(entryKey(line)!);
  return renderParsedSkillCatalog(parsed);
}

/**
 * The index the model reads after these items: the newest full index with
 * every later update applied in order. Updates before the newest full index,
 * or without any full index, change nothing.
 */
export function effectiveSkillCatalog(items: readonly Record<string, unknown>[]): string | null {
  let catalog: string | null = null;
  for (const item of items) {
    const full = readSkillCatalogContext(item);
    if (full !== null) {
      catalog = full;
      continue;
    }
    if (catalog === null) continue;
    const update = readSkillCatalogUpdateContext(item);
    if (update !== null) catalog = applySkillCatalogUpdate(catalog, update) ?? catalog;
  }
  return catalog;
}

/** The newest index as one full item (updates folded in), as compaction re-adds it. */
export function latestSkillCatalogContext(
  items: readonly Record<string, unknown>[],
): Record<string, unknown> | undefined {
  const catalog = effectiveSkillCatalog(items);
  return catalog === null ? undefined : skillCatalogContextItem(catalog);
}
