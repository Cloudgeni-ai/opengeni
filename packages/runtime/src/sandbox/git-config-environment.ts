/**
 * Git reads per-command configuration from `GIT_CONFIG_COUNT` plus numbered
 * `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>` pairs (Git 2.31+). Two layers of
 * a child process environment can each carry such a list, numbered from 0, so a
 * plain object spread would let the later layer silently replace the earlier
 * one's entries.
 *
 * Merge `overlay` onto `base`: every non-Git-config variable of the overlay wins
 * as in a spread, and the overlay's Git config entries are renumbered to follow
 * the base's, so both apply and the overlay's come later (Git applies the last
 * value of single-valued keys and resets on an empty `credential.helper`).
 * `GIT_CONFIG_PARAMETERS` (Git's `-c` channel, a space-separated list of
 * quoted words) is joined the same way, base first.
 */
export function mergeGitConfigEnvironment(
  base: Readonly<Record<string, string>>,
  overlay: Readonly<Record<string, string>>,
): Record<string, string> {
  const merged = mergeGitConfigEntries(base, overlay);
  const parameters = [base.GIT_CONFIG_PARAMETERS, overlay.GIT_CONFIG_PARAMETERS]
    .map((value) => value?.trim())
    .filter(Boolean);
  if (parameters.length > 0) merged.GIT_CONFIG_PARAMETERS = parameters.join(" ");
  return merged;
}

function mergeGitConfigEntries(
  base: Readonly<Record<string, string>>,
  overlay: Readonly<Record<string, string>>,
): Record<string, string> {
  const overlayCount = gitConfigCount(overlay);
  if (overlayCount === 0) return { ...base, ...withoutGitConfig(overlay) };
  const baseCount = gitConfigCount(base);
  const merged: Record<string, string> = { ...base, ...withoutGitConfig(overlay) };
  let next = baseCount;
  for (let index = 0; index < overlayCount; index += 1) {
    const key = overlay[`GIT_CONFIG_KEY_${index}`];
    if (key === undefined) continue;
    merged[`GIT_CONFIG_KEY_${next}`] = key;
    merged[`GIT_CONFIG_VALUE_${next}`] = overlay[`GIT_CONFIG_VALUE_${index}`] ?? "";
    next += 1;
  }
  merged.GIT_CONFIG_COUNT = String(next);
  return merged;
}

function gitConfigCount(environment: Readonly<Record<string, string>>): number {
  const parsed = Number.parseInt(environment.GIT_CONFIG_COUNT ?? "0", 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function withoutGitConfig(environment: Readonly<Record<string, string>>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(environment)) {
    if (name === "GIT_CONFIG_COUNT" || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/u.test(name)) continue;
    result[name] = value;
  }
  return result;
}
