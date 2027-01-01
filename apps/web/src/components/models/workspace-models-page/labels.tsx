import { codexUsageWindows, type useCodexSubscriptions } from "@/components/codex-connection";
import { possessive } from "@/components/models/organization-models-list";
import { SubscriptionUsageCell } from "@opengeni/react/app/components/models/subscription-usage";
import { t } from "@opengeni/react/app/lib/console-text";
import { billingClassForModel, payerSummaryForModel } from "@opengeni/react/app/lib/model-policy";
import { RowButton } from "@opengeni/react/ui/page-actions";
import type { WorkspaceModelCatalogModel } from "@opengeni/sdk";
import type { ReactNode } from "react";

/** A Codex account's reported usage windows, as a workspace that uses it reads them. */
export function codexUsageReadout(
  codex: ReturnType<typeof useCodexSubscriptions>,
  accountId: string,
): ReactNode {
  const live = codex.usageMap[accountId];
  if (!live?.usage) return null;
  const windows = codexUsageWindows(live.usage, codex.now);
  return windows.length === 0 ? null : <SubscriptionUsageCell windows={windows} now={codex.now} />;
}

export function modelCount(count: number): string {
  return count === 1 ? "1 model" : `${count} models`;
}

/** "paid by Acme's Codex subscription": who pays for a model, in words. */
export function payerPhrase(
  model: WorkspaceModelCatalogModel,
  where: {
    organizationName: string;
    codexFromOrganization: boolean;
    grokFromOrganization: boolean;
  },
): string {
  const organization = possessive(where.organizationName);
  switch (billingClassForModel(model)) {
    case "codex_subscription":
      return `paid by ${where.codexFromOrganization ? organization : "this workspace's"} Codex subscription`;
    case "supergrok_subscription":
      return `paid by ${where.grokFromOrganization ? organization : "this workspace's"} SuperGrok subscription`;
    case "antigravity_subscription":
      return "paid by your Google Antigravity subscription";
    case "cursor_subscription":
      return "paid by your Cursor subscription";
    case "claude_subscription":
      return `paid by ${model.provider.startsWith("organization-") ? organization : "this workspace's"} Claude subscription`;
    case "opengeni_credits":
      return model.cost === "free"
        ? "free on this server"
        : `paid with ${organization} Opengeni credits`;
    case "byok":
      return `billed to this workspace's ${model.providerLabel} key`;
    case "organization_byok":
      return `billed to ${organization} ${model.providerLabel} key`;
    default:
      return `paid by ${payerSummaryForModel(t, model).toLocaleLowerCase()}`;
  }
}

/** Where a person's own subscription pays, connected from a shared workspace (D-53). */
export function ownSubscriptionNote(workspaceName: string): string {
  return `It will be yours. It pays for your Personal workspace and for the messages you send in ${workspaceName}, where it starts turned on. Nobody else can use it.`;
}

/** What an account owned by this workspace is, on its connect step, for owners and admins. */
export function workspaceOwnedNote(
  provider: string,
  where: { workspaceName: string; personal: boolean },
): string {
  const here = where.personal ? "your Personal workspace" : where.workspaceName;
  if (provider === "codex") {
    return where.personal
      ? `This account will belong to ${here} only. Use it for Codex Apps or to redeem usage limit resets.`
      : `This account will belong to ${here}. Use it for Codex Apps or to redeem usage limit resets. ${here}'s admins can also share it with other workspaces they manage.`;
  }
  if (where.personal && provider !== "supergrok" && provider !== "claude_subscription") {
    return "This key will belong to your Personal workspace, so only you use it.";
  }
  if (where.personal && (provider === "supergrok" || provider === "claude_subscription")) {
    return "This account will be yours: it pays for your work in your Personal workspace, and for your own messages in other workspaces where you turn it on.";
  }
  if (provider === "supergrok" || provider === "claude_subscription")
    return `This account will belong to ${here}, for a team that pays with its own. ${here}'s admins can also share it with other workspaces they manage.`;
  return `This key will belong to ${here} only, for a team that pays with its own. To share one with other workspaces, connect it from Connect provider.`;
}

/** On an organization key's page: when a key owned by this workspace is the right tool. */
export function WorkspaceKeyFootnote({
  title,
  workspaceName,
  personal,
  onConnect,
}: {
  title: string;
  workspaceName: string;
  personal: boolean;
  onConnect: () => void;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
      <p className="m-0 min-w-0 flex-1 basis-64 text-sm leading-5 text-fg-muted">
        {personal
          ? `To pay with your own ${title} key, connect one just for your Personal workspace.`
          : `A team that pays with its own ${title} key can connect one just for ${workspaceName}.`}
      </p>
      <RowButton onClick={onConnect}>
        {personal ? "Connect for your Personal workspace" : `Connect a key for ${workspaceName}`}
      </RowButton>
    </div>
  );
}
