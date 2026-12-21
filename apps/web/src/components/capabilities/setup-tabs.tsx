import { Link } from "@tanstack/react-router";

import { returnToSearch, type ReturnTo } from "@opengeni/react/app/lib/return-to";
import { listSearchKey } from "@opengeni/react/app/lib/list-search";
import { LineTabsLink, LineTabsNav } from "@opengeni/react/ui/line-tabs";
import type { CapabilitiesSection } from "./capabilities-section";

/**
 * The Capabilities page's tabs: connections, skills, and ready-made agents,
 * apps, skills and plugins to add. Each tab is its own address, so links,
 * Back and phones work. In the full console Automations is a tab here too
 * (`automationsUnderCapabilities`): its own page, `/automations`, under the
 * same header.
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
  returnTo,
  automations = false,
}: {
  workspaceId: string;
  active: CapabilitiesSection | "automations";
  /** The page's current search and Skills owner filter, kept when switching tabs. */
  search: { q: string; owner: string };
  returnTo?: ReturnTo | undefined;
  /** Adds the Automations tab, last. */
  automations?: boolean;
}) {
  const kept = {
    ...returnToSearch(returnTo),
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
      {automations ? (
        <LineTabsLink asChild active={active === "automations"}>
          <Link
            to="/workspaces/$workspaceId/automations"
            params={{ workspaceId }}
            search={returnToSearch(returnTo)}
          >
            Automations
          </Link>
        </LineTabsLink>
      ) : null}
    </LineTabsNav>
  );
}
