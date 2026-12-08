import type { BillingCreditNotification, Workspace } from "@opengeni/sdk";
import { CreditCardIcon } from "lucide-react";
import type { MouseEvent } from "react";
import {
  billingInboxActionPath,
  billingInboxCopy,
  billingInboxUsagePath,
  type BillingNoticeGroup,
} from "@opengeni/react/app/lib/inbox-billing";
import { useShowPurchasePrompts } from "@opengeni/react/app/lib/purchase-presentation";
import { RowButton } from "@opengeni/react/ui/page-actions";
import { Section } from "@opengeni/react/ui/section";
import { InboxList, InboxRow } from "./inbox-row";

type OpenBilling = (path: string, notices: BillingCreditNotification[]) => void;

/** An organization's informational notices as their own section, one row per repeated notice. */
export function BillingInboxSection({
  groups,
  workspaces,
  unread,
  onOpen,
  onDismiss,
}: {
  groups: BillingNoticeGroup[];
  workspaces: Pick<Workspace, "id" | "accountId">[];
  unread?: (group: BillingNoticeGroup) => boolean;
  onOpen: OpenBilling;
  onDismiss: (group: BillingNoticeGroup) => void;
}) {
  if (groups.length === 0) return null;
  return (
    <Section title="Billing">
      <InboxList label="Billing notifications">
        {groups.map((group) => (
          <BillingInboxRow
            key={group.latest.id}
            group={group}
            workspaces={workspaces}
            unread={unread ? unread(group) : group.unread}
            onOpen={onOpen}
            onDismiss={onDismiss}
          />
        ))}
      </InboxList>
    </Section>
  );
}

/**
 * One organization notice, or repeats of it, as an inbox row: the latest copy
 * and date with a quiet count. A usage notice opens the usage view that
 * explains it, with billing as a quiet second action; other notices open
 * billing. Dismiss is always visible and clears the whole row.
 */
export function BillingInboxRow({
  group,
  workspaces,
  unread,
  onOpen,
  onDismiss,
}: {
  group: BillingNoticeGroup;
  workspaces: Pick<Workspace, "id" | "accountId">[];
  unread: boolean;
  onOpen: OpenBilling;
  onDismiss: (group: BillingNoticeGroup) => void;
}) {
  const showPurchasePrompts = useShowPurchasePrompts();
  const notice = group.latest;
  const copy = billingInboxCopy(notice, showPurchasePrompts);
  const usagePath = billingInboxUsagePath(notice, workspaces);
  const billingPath = showPurchasePrompts ? billingInboxActionPath(notice, workspaces) : null;
  const primary = usagePath
    ? { path: usagePath, label: "See usage" }
    : billingPath
      ? { path: billingPath, label: "Manage billing" }
      : null;
  const secondary =
    usagePath && billingPath ? { path: billingPath, label: "Manage billing" } : null;
  const follow = (path: string) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    // Keep ordinary navigation in the app so unloading the document cannot
    // cancel the read acknowledgement.
    event.preventDefault();
    onOpen(path, group.notices);
  };
  return (
    <InboxRow
      icon={<CreditCardIcon />}
      unread={unread}
      title={copy.title}
      body={copy.body}
      meta={group.notices.length > 1 ? [`${group.notices.length} notices`] : []}
      when={notice.createdAt}
      onOpen={() => {
        if (primary) onOpen(primary.path, group.notices);
      }}
      openLabel={primary?.label}
      canOpen={primary !== null}
      actions={
        primary ? (
          <>
            <RowButton asChild variant="outline">
              <a href={primary.path} onClick={follow(primary.path)}>
                {primary.label}
              </a>
            </RowButton>
            {secondary ? (
              <RowButton asChild variant="ghost">
                <a href={secondary.path} className="text-fg-muted" onClick={follow(secondary.path)}>
                  {secondary.label}
                </a>
              </RowButton>
            ) : null}
          </>
        ) : undefined
      }
      dismiss={{ label: "Dismiss", pending: false, onDismiss: () => onDismiss(group) }}
    />
  );
}
