import { listReturnSearchAt } from "@opengeni/react/app/lib/list-search";
import type { WindowBarCrumb } from "@opengeni/react/ui/window-bar-title";

import { workspaceSectionForPath } from "./workspace-nav-data";

/**
 * The window bar's section crumb ("Apps" in "Apps › Releases"): from a page
 * inside the section, back to its list as it was last left in this tab. The
 * sidebar's own entry still opens the list fresh.
 */
export function workspaceSectionCrumb(
  pathname: string,
  workspaceId: string,
  navigate: (options: { to: string; search: Record<string, string> }) => void,
): WindowBarCrumb | null {
  const section = workspaceSectionForPath(pathname, workspaceId);
  return section
    ? {
        label: section.label,
        onClick: () => navigate({ to: section.path, search: listReturnSearchAt(section.path) }),
      }
    : null;
}
