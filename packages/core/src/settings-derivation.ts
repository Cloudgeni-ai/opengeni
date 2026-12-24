import { bedrockModelsRevision, type Settings } from "@opengeni/config";
import { createHash } from "node:crypto";

/** Distinct inputs a process keeps the answer for, per derivation. */
const KEPT_ANSWERS = 64;

/**
 * Keeps what a pure computation made of some settings and some plain database
 * rows, so the same rows aren't worked through again on every request. An
 * answer is used only when every setting, every row value and the known Bedrock
 * models are the same as when it was made. A failure is never kept.
 *
 * The answer is shared: a caller that hands it out hands out a copy.
 */
export class SettingsDerivation<T> {
  readonly #answers = new Map<string, { settings: Settings; bedrockModels: object; answer: T }>();

  derive(settings: Settings, rows: unknown, compute: () => T): T {
    // Row values are JSON data and dates, so equal text means equal rows.
    const key = createHash("sha256").update(JSON.stringify(rows)).digest("base64");
    const known = this.#answers.get(key);
    // The least recently used answer is dropped first.
    this.#answers.delete(key);
    if (
      known &&
      known.bedrockModels === bedrockModelsRevision() &&
      sameValues(known.settings, settings)
    ) {
      this.#answers.set(key, known);
      return known.answer;
    }
    const answer = compute();
    this.#answers.set(key, {
      // Compared with a copy of its own: a settings object can be changed later.
      settings: { ...settings },
      // Taken after computing: reading the settings may itself record models.
      bedrockModels: bedrockModelsRevision(),
      answer,
    });
    if (this.#answers.size > KEPT_ANSWERS) {
      this.#answers.delete(this.#answers.keys().next().value!);
    }
    return answer;
  }
}

function sameValues(left: Settings, right: Settings): boolean {
  const keys = Object.keys(left) as (keyof Settings)[];
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => Object.is(left[key], right[key]) && Object.hasOwn(right, key));
}
