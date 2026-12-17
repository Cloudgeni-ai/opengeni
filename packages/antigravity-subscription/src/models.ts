import { ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX } from "./constants";

/**
 * The CLI names one Gemini model once per thinking level
 * (`gemini-4-neon-low` … `gemini-4-neon-xhigh`) and picks the level with its
 * `--effort` flag. Opengeni offers that family as one model and the level as
 * its reasoning effort, and joins the two back into the CLI's slug only on
 * the wire.
 */
export const ANTIGRAVITY_THINKING_LEVELS = ["low", "medium", "high", "xhigh"] as const;
export type AntigravityThinkingLevelName = (typeof ANTIGRAVITY_THINKING_LEVELS)[number];

const LEVELED_SLUG = /^(.+)-(low|medium|high|xhigh)$/u;

/** One Opengeni model: a Gemini family and the levels the deployment offers, lowest first. */
export type AntigravityModelFamily = {
  /** The family slug (`gemini-4-neon`), Opengeni's upstream model id. */
  family: string;
  levels: AntigravityThinkingLevelName[];
  /** The CLI's own default level where offered (`high`), otherwise the highest. */
  defaultLevel: AntigravityThinkingLevelName | null;
};

function slugOf(id: string): string {
  return id.startsWith(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX)
    ? id.slice(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX.length)
    : id;
}

/** A CLI slug as its family and level; a slug without a level suffix is its own family. */
export function antigravitySlugLevel(slug: string): {
  family: string;
  level: AntigravityThinkingLevelName | null;
} {
  const match = LEVELED_SLUG.exec(slug);
  return match
    ? { family: match[1]!, level: match[2] as AntigravityThinkingLevelName }
    : { family: slug, level: null };
}

/**
 * The product model id (`antigravity/<family>`) for a product id or CLI slug,
 * including the per-level ids earlier releases stored
 * (`antigravity/gemini-4-neon-high`).
 */
export function antigravityProductModelId(id: string): string {
  return ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX + antigravitySlugLevel(slugOf(id)).family;
}

/** The configured CLI slugs as Opengeni models, in the order their families first appear. */
export function antigravityModelFamilies(slugs: readonly string[]): AntigravityModelFamily[] {
  const families = new Map<string, Set<AntigravityThinkingLevelName>>();
  for (const slug of slugs) {
    const { family, level } = antigravitySlugLevel(slug);
    const levels = families.get(family) ?? new Set();
    if (level) levels.add(level);
    families.set(family, levels);
  }
  return [...families].map(([family, set]) => {
    // A family offered with levels runs only at those levels; a bare slug of the
    // same name is not a separate model.
    const levels = ANTIGRAVITY_THINKING_LEVELS.filter((level) => set.has(level));
    return {
      family,
      levels,
      defaultLevel: levels.includes("high") ? "high" : (levels.at(-1) ?? null),
    };
  });
}

/** The product model ids the configured slugs offer. */
export function antigravityProductModelIds(slugs: readonly string[]): string[] {
  return antigravityModelFamilies(slugs).map(
    (family) => ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX + family.family,
  );
}

/**
 * The CLI slug one request runs: the family at the requested level, or at its
 * default when the request names none it offers.
 */
export function antigravityWireSlug(family: AntigravityModelFamily, effort: unknown): string {
  if (!family.levels.length) return family.family;
  const level = family.levels.find((candidate) => candidate === effort) ?? family.defaultLevel;
  return `${family.family}-${level}`;
}

/** The CLI slugs one family runs, lowest level first. */
export function antigravityFamilySlugs(family: AntigravityModelFamily): string[] {
  return family.levels.length
    ? family.levels.map((level) => `${family.family}-${level}`)
    : [family.family];
}

/**
 * The configured slugs a list of model ids admits. A per-level id
 * (`antigravity/gemini-4-neon-high`, what sign-in verified for the account)
 * admits that level; a family id admits every configured level of the family
 * unless the list also names levels of it, which then restrict it. Ids may be
 * given with or without the `antigravity/` prefix.
 */
export function antigravityAllowedSlugs(
  slugs: readonly string[],
  modelIds: readonly string[],
): string[] {
  const allowed = new Set(
    modelIds.map((id) => ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX + slugOf(id)),
  );
  const named = (slug: string) => allowed.has(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX + slug);
  return slugs.filter((slug) => {
    if (named(slug)) return true;
    const product = antigravityProductModelId(slug);
    return (
      allowed.has(product) &&
      !slugs.some(
        (other) =>
          other !== slug &&
          antigravitySlugLevel(other).level !== null &&
          antigravityProductModelId(other) === product &&
          named(other),
      )
    );
  });
}

/**
 * Every id one Antigravity model id names: a per-level id is also its family's
 * product id. Model allowlists and verified lists are read in these forms.
 */
export function antigravityModelIdForms(id: string): string[] {
  const product = antigravityProductModelId(id);
  return product === id ? [id] : [id, product];
}
