/**
 * The end of a row in a list of things an agent has that are on or off (its
 * triggers under When it works, its Repositories): a ⋯ menu when there is
 * more to do with it (Remove), then its switch. The switch always comes last,
 * so every switch on the agent page sits in the same place, and removing for
 * good is one step away in ⋯, never a button beside the switch.
 */
import type { ReactNode } from "react";
import { Trash2Icon } from "lucide-react";

import { DropdownMenuItem } from "../../../ui/dropdown-menu";
import { MoreMenu } from "../../../ui/page-actions";

export function AgentRowControls({
  name,
  onRemove,
  busy = false,
  children,
}: {
  /** What the row is, for the ⋯ button's label ("More actions for acme/api"). */
  name: string;
  /** Removes it for good; no ⋯ when the viewer can't. */
  onRemove?: (() => void) | undefined;
  /** A change of it is saving. */
  busy?: boolean | undefined;
  /** Its switch. */
  children: ReactNode;
}) {
  return (
    <div className="flex items-center gap-2.5" data-agent-row-controls="">
      {onRemove ? (
        <MoreMenu label={`More actions for ${name}`} quiet disabled={busy}>
          <DropdownMenuItem variant="destructive" onSelect={onRemove} data-agent-row-remove="">
            <Trash2Icon />
            Remove
          </DropdownMenuItem>
        </MoreMenu>
      ) : null}
      {children}
    </div>
  );
}
