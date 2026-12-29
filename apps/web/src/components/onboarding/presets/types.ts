/**
 * What one onboarding answer suggests. Suggestions are only links: each
 * opens a ready-made agent's guided setup or Enable for an app, so nothing is
 * added until the person turns it on. Only ready-mades that exist belong here.
 */
export type PersonaPreset = {
  /** The sidebar group the suggestions go in. */
  group: string;
  icon: "code" | "briefcase";
  /** Ready-made agents by template key, in order, each opening its guided setup. */
  agents: readonly {
    key: string;
    label: string;
    icon: "git-pull-request" | "rocket" | "megaphone";
  }[];
  /** Ready-made apps by template key. */
  apps: readonly { key: string; label: string; icon: "megaphone" | "list-checks" | "file-text" }[];
  /** Connections to suggest, by name, in one Connect link. */
  connections: readonly string[];
  /**
   * The rail's built-in entries up front (`navOrder`, `setup` being the
   * folded group) and inside the group (`navSetup`). Entries not named keep
   * their own place.
   */
  rail: { top: readonly string[]; setup: readonly string[] };
};
