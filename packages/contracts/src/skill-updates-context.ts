/**
 * Durable, model-visible notice that Skills the session may have read were
 * updated (docs/prompt-epochs.md).
 *
 * The Skill index shows each Skill's name and description; a Skill whose
 * files change while those stay the same leaves the index unchanged, and an
 * earlier skill_read result in the conversation keeps showing the old text.
 * Each Skill carries a content version (a revision or a digest of its files).
 * The session's prompt epoch records the versions the model was last told
 * about; before the first turn that sees a newer version of a known Skill,
 * one developer item names the updated Skills. Each item lists only what
 * changed since the previous one. Compaction drops these items: earlier reads
 * are gone with the history they were in, and the next epoch starts from the
 * current versions.
 */
export const SKILL_UPDATES_CONTEXT_PREFIX = "<opengeni_skill_updates>\n";
export const SKILL_UPDATES_CONTEXT_SUFFIX = "\n</opengeni_skill_updates>";

const HEAD =
  "These Skills were updated. An earlier skill_read result for one of them in this conversation shows its old text: read it again with skill_read before relying on it.\n\n";

/** A Skill of the turn's Skill set and the version of its content. */
export type SkillContentVersion = { id: string; name: string; version: string };

/** JSON text of the versions the model knows, by Skill id, keys sorted. */
export function skillContentVersionsText(versions: Readonly<Record<string, string>>): string {
  return JSON.stringify(
    Object.fromEntries(Object.entries(versions).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  );
}

/** Inverse of {@link skillContentVersionsText}; an unreadable text knows nothing. */
export function parseSkillContentVersions(text: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

/** The versions of a Skill set, by Skill id. */
export function skillContentVersionMap(
  skills: readonly SkillContentVersion[],
): Record<string, string> {
  return Object.fromEntries(skills.map((skill) => [skill.id, skill.version]));
}

/**
 * The update for the current Skill set against the versions the model knows:
 * the item text naming each known Skill whose version changed (null when
 * none did), and the versions the model knows afterwards (every current
 * Skill's version; Skills no longer in the set keep the version last told).
 */
export function skillContentUpdate(
  known: Readonly<Record<string, string>>,
  current: readonly SkillContentVersion[],
): { text: string | null; known: Record<string, string> } {
  const updated = current
    .filter((skill) => known[skill.id] !== undefined && known[skill.id] !== skill.version)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
  const names = new Map<string, number>();
  for (const skill of current) names.set(skill.name, (names.get(skill.name) ?? 0) + 1);
  const text = updated.length
    ? HEAD +
      updated
        .map(
          (skill) =>
            `- ${JSON.stringify({
              // As in the index: an id only where several Skills share the name.
              ...((names.get(skill.name) ?? 0) > 1 ? { id: skill.id } : {}),
              name: skill.name,
            })}`,
        )
        .join("\n")
    : null;
  return { text, known: { ...known, ...skillContentVersionMap(current) } };
}

export function skillUpdatesContextItem(text: string): Record<string, unknown> {
  return {
    type: "message",
    role: "developer",
    content: SKILL_UPDATES_CONTEXT_PREFIX + text + SKILL_UPDATES_CONTEXT_SUFFIX,
  };
}

/** The text of a {@link skillUpdatesContextItem}; accepts the Chat Completions projection and SDK text parts too. */
export function readSkillUpdatesContext(item: Record<string, unknown>): string | null {
  if (item.type === "unknown" && item.providerData && typeof item.providerData === "object") {
    const data = item.providerData as Record<string, unknown>;
    if (data.type === "message") return readSkillUpdatesContext(data);
  }
  if (item.type !== "message" || (item.role !== "developer" && item.role !== "system")) return null;
  const content =
    typeof item.content === "string"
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
  if (
    !content?.startsWith(SKILL_UPDATES_CONTEXT_PREFIX + HEAD) ||
    !content.endsWith(SKILL_UPDATES_CONTEXT_SUFFIX)
  )
    return null;
  return content.slice(SKILL_UPDATES_CONTEXT_PREFIX.length, -SKILL_UPDATES_CONTEXT_SUFFIX.length);
}
