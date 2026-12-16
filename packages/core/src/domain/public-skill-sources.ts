import type { Settings } from "@opengeni/config";
import { HTTPException } from "hono/http-exception";

/**
 * Public Skill sources: the skills.sh search, and Skill preview, install and
 * repository sync, which read skills.sh and api.github.com. A deployment can
 * turn them off (OPENGENI_PUBLIC_SKILL_SOURCES_ENABLED=false) so neither host
 * is ever contacted. Skills uploaded directly and the built-in library do not
 * use them.
 */
export const PUBLIC_SKILL_SOURCES_OFF_MESSAGE =
  "Public Skill search and import are turned off on this deployment. Skills you upload and the built-in library still work.";

/** The refusal every public Skill source read answers with when turned off. */
export class PublicSkillSourcesDisabledError extends HTTPException {
  constructor() {
    super(404, { message: PUBLIC_SKILL_SOURCES_OFF_MESSAGE });
    this.name = "PublicSkillSourcesDisabledError";
  }
}

export function publicSkillSourcesEnabled(
  settings: Pick<Settings, "publicSkillSourcesEnabled">,
): boolean {
  return settings.publicSkillSourcesEnabled !== false;
}

/** Refuses before any outbound request when public Skill sources are off. */
export function requirePublicSkillSources(
  settings: Pick<Settings, "publicSkillSourcesEnabled">,
): void {
  if (!publicSkillSourcesEnabled(settings)) throw new PublicSkillSourcesDisabledError();
}
