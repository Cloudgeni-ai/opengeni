import { Link } from "@tanstack/react-router";

import { listSearchKey } from "@opengeni/react/app/lib/list-search";
import { LineTabsLink, LineTabsNav } from "@opengeni/react/ui/line-tabs";
import type { CapabilitiesSection } from "./capabilities-section";

/**
 * The Capabilities page's tabs: connections, skills, and ready-made agents,
 * apps, skills and plugins to add. Each tab is its own address, so links,
 * Back and phones work.
 */
const TAB_LABEL: Record<CapabilitiesSection, string> = {
  connections: "Connections",
  skills: "Skills",
  "ready-made": "Ready-made",
};

const TAB_ORDER: readonly CapabilitiesSection[] = ["connections", "skills", "ready-made"];

export function setupTabLabel(tab: CapabilitiesSection): string {
  return TAB_LABEL[tab];
}

/** The Capabilities list's key for its remembered search (list-search). */
export function capabilitiesListKey(workspaceId: string): string {
  return listSearchKey("capabilities", workspaceId);
}

export function SetupTabs({
  workspaceId,
  active,
  search,
}: {
  workspaceId: string;
  active: CapabilitiesSection;
  /** The page's current search and Skills owner filter, kept when switching tabs. */
  search: { q: string; owner: string };
}) {
  const kept: Record<string, string> = {
    ...(search.q ? { q: search.q } : {}),
    ...(search.owner ? { owner: search.owner } : {}),
  };
  return (
    <LineTabsNav aria-label="Capabilities">
      {TAB_ORDER.map((tab) => (
        <LineTabsLink key={tab} asChild active={tab === active}>
          <Link
            to="/workspaces/$workspaceId/plugins"
            params={{ workspaceId }}
            search={tab === "connections" ? kept : { ...kept, section: tab }}
          >
            {TAB_LABEL[tab]}
          </Link>
        </LineTabsLink>
      ))}
    </LineTabsNav>
  );
}
