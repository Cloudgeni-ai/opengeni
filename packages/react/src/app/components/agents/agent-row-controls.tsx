/**
 * The end of a row in a list of things an agent has that are on or off (its
 * triggers under When it works, its Repositories): a ⋯ menu, then its
 * switch. Every row has both, whatever its kind or state, so every ⋯ and
 * every switch on the agent page sits in the same place. Removing for good is
 * one step away in ⋯, never a button beside the switch; when this viewer
 * can't remove it, Remove shows there, unavailable, with why.
 */
import type { ReactNode } from "react";
import { Trash2Icon } from "lucide-react";

import { DropdownMenuItem } from "../../../ui/dropdown-menu";
import { MoreMenu } from "../../../ui/page-actions";

export function AgentRowControls({
  name,
  items,
  onRemove,
  removeBlocked,
  busy = false,
  children,
}: {
  /** What the row is, for the ⋯ button's label ("More actions for acme/api"). */
  name: string;
  /** Other things to do with it, above Remove. */
  items?: ReactNode;
  /** Removes it for good. */
  onRemove?: (() => void) | undefined;
  /** Why this viewer can't remove it: Remove shows, unavailable, with this. */
  removeBlocked?: string | null | undefined;
  /** A change of it is saving. */
  busy?: boolean | undefined;
  /** Its switch. */
  children: ReactNode;
}) {
  const removable = onRemove !== undefined;
  return (
    <div className="flex items-center gap-2.5" data-agent-row-controls="">
      <MoreMenu label={`More actions for ${name}`} quiet disabled={busy}>
        {items}
        {removable || removeBlocked ? (
          <DropdownMenuItem
            variant="destructive"
            disabled={!removable}
            onSelect={() => onRemove?.()}
            data-agent-row-remove=""
          >
            <Trash2Icon />
            {removable ? (
              "Remove"
            ) : (
              <span className="flex min-w-0 flex-col">
                Remove
                <span className="text-xs text-og-fg-muted">{removeBlocked}</span>
              </span>
            )}
          </DropdownMenuItem>
        ) : null}
      </MoreMenu>
      {children}
    </div>
  );
}
