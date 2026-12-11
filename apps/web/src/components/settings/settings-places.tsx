// Places in settings: one rail row whose related pages open as tabs at the top
// of the page. Usage holds Spend, Activity and Your usage; Machines holds
// Sandbox environments; Developer holds API keys; What agents can use holds
// the organization's shared view; Billing holds the organization's usage.
// Each tab keeps its own URL, so old links still open the same page, and the
// rail marks the place's row as current on any of its tabs.
import {
  cloneElement,
  createContext,
  useContext,
  useMemo,
  type ReactElement,
  type ReactNode,
} from "react";
import type { LucideIcon } from "lucide-react";

import { LineTabsLink, LineTabsNav } from "@opengeni/react/ui/line-tabs";

export interface SettingsPlaceTab {
  /** The rail id of the page the tab opens: "workspace:api-keys". */
  id: string;
  /** The tab's name: "Your usage". */
  label: string;
  /** The page's own name, for settings search: "Insights". Defaults to `label`. */
  searchLabel?: string;
  /** Other words search finds the tab by when it isn't its place's row. Defaults to the page's. */
  searchKeywords?: readonly string[];
  icon: LucideIcon;
  /** The router link, without children. */
  link: ReactElement;
}

export interface SettingsPlace {
  /** The rail id of the place's row: its first tab's id. */
  id: string;
  /** The rail row's name: "Usage". */
  label: string;
  icon: LucideIcon;
  tabs: SettingsPlaceTab[];
}

/** A place from the tabs the person can open; null when there are none. */
export function settingsPlace(
  label: string,
  icon: LucideIcon,
  tabs: readonly (SettingsPlaceTab | null | false | undefined)[],
): SettingsPlace | null {
  const open = tabs.filter((tab): tab is SettingsPlaceTab => Boolean(tab));
  const first = open[0];
  return first ? { id: first.id, label, icon, tabs: open } : null;
}

/** The place a page (by rail id) is a tab of. */
export function settingsPlaceOf(
  places: readonly SettingsPlace[],
  id: string | null,
): SettingsPlace | null {
  if (!id) return null;
  return places.find((place) => place.tabs.some((tab) => tab.id === id)) ?? null;
}

/** The tab row of a place, with the current page marked; none for a single page. */
export function SettingsPlaceTabs({
  place,
  activeId,
}: {
  place: SettingsPlace;
  activeId: string | null;
}) {
  if (place.tabs.length < 2) return null;
  return (
    <LineTabsNav aria-label={place.label} data-settings-place={place.id}>
      {place.tabs.map((tab) => (
        <LineTabsLink key={tab.id} asChild active={tab.id === activeId}>
          {cloneElement(tab.link, {}, tab.label)}
        </LineTabsLink>
      ))}
    </LineTabsNav>
  );
}

const SettingsPlaceTabsContext = createContext<{ tabs: ReactNode; label: string } | null>(null);

/** Gives pages that draw their own header (Insights, Machines) their place's tabs and name. */
export function SettingsPlaceTabsProvider({
  tabs,
  label,
  children,
}: {
  tabs: ReactNode;
  /** The place's name, the page's heading on every tab: "Billing". */
  label?: string | undefined;
  children: ReactNode;
}) {
  const value = useMemo(() => (tabs && label ? { tabs, label } : null), [tabs, label]);
  return (
    <SettingsPlaceTabsContext.Provider value={value}>{children}</SettingsPlaceTabsContext.Provider>
  );
}

/** The current place's tab row, for a page header's `tabs`; undefined outside a place. */
export function useSettingsPlaceTabs(): ReactNode {
  return useContext(SettingsPlaceTabsContext)?.tabs ?? undefined;
}

/** The current place's name, the heading of each of its tabs; undefined outside a place. */
export function useSettingsPlaceLabel(): string | undefined {
  return useContext(SettingsPlaceTabsContext)?.label;
}
