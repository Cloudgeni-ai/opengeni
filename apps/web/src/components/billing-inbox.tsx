import type { BillingCreditNotification, Workspace } from "@opengeni/sdk";
import { CreditCardIcon } from "lucide-react";
import {
  billingInboxActionPath,
  billingInboxCopy,
  type BillingNoticeGroup,
} from "@opengeni/react/app/lib/inbox-billing";
import { useShowPurchasePrompts } from "@opengeni/react/app/lib/purchase-presentation";
import { DropdownMenuItem, DropdownMenuSeparator } from "@opengeni/react/ui/dropdown-menu";
import { InboxRow } from "./inbox-row";

/**
 * One organization notice, or repeats of it, as an inbox row: the latest copy
 * and date with a quiet count. The row opens billing; there is no separate
 * button. Kept apart from chat rows and chat actions.
 */
export function BillingInboxRow({
  group,
  workspaces,
  unread,
  dismissing,
  onOpen,
  onDismiss,
}: {
  group: BillingNoticeGroup;
  workspaces: Pick<Workspace, "id" | "accountId">[];
  unread: boolean;
  dismissing: boolean;
  onOpen: (path: string, notices: BillingCreditNotification[]) => void;
  onDismiss: (group: BillingNoticeGroup) => void;
}) {
  const showPurchasePrompts = useShowPurchasePrompts();
  const copy = billingInboxCopy(group.latest, showPurchasePrompts);
  const path = showPurchasePrompts ? billingInboxActionPath(group.latest, workspaces) : null;
  const open = () => {
    if (path) onOpen(path, group.notices);
  };
  return (
    <InboxRow
      icon={<CreditCardIcon />}
      unread={unread}
      title={copy.title}
      body={copy.body}
      meta={group.notices.length > 1 ? [`${group.notices.length} alerts`] : []}
      when={group.latest.createdAt}
      onOpen={open}
      openLabel="Open billing"
      canOpen={path !== null}
      dismiss={{ label: "Dismiss", pending: dismissing, onDismiss: () => onDismiss(group) }}
      menu={
        <>
          {path ? (
            <>
              <DropdownMenuItem onSelect={open}>Open billing</DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          ) : null}
          <DropdownMenuItem disabled={dismissing} onSelect={() => onDismiss(group)}>
            Dismiss
          </DropdownMenuItem>
        </>
      }
    />
  );
}
