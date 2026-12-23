import { SettingsSchema } from "./schema";
import { settingNamesRead } from "./env-values";

const MAX_ERRORS = 4;
const MAX_NAMES = 10;

/**
 * The settings an error is about, for a log line that may not carry the error's
 * own text: a rejected value can be a secret. Every name returned is one the
 * settings loader itself read or a field of its schema, never text from a value.
 */
export function settingNamesInError(error: unknown): string[] {
  const read = settingNamesRead();
  const names = new Set<string>();
  let current = error;
  for (let depth = 0; depth < MAX_ERRORS && current instanceof Error; depth++) {
    const issues = (current as { issues?: unknown }).issues;
    if (Array.isArray(issues)) {
      for (const issue of issues) {
        const field = (issue as { path?: unknown[] } | null)?.path?.[0];
        if (typeof field !== "string" || !Object.hasOwn(SettingsSchema.shape, field)) continue;
        const variable = `OPENGENI_${field.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase()}`;
        names.add(read.has(variable) ? variable : field);
      }
    } else {
      for (const [name] of current.message.matchAll(/\bOPENGENI_[A-Z0-9_]+/g)) {
        if (read.has(name)) names.add(name);
      }
    }
    current = current.cause;
  }
  return [...names].slice(0, MAX_NAMES);
}
