import {
  BlocksIcon,
  BotIcon,
  ChartColumnIcon,
  CodeIcon,
  CreditCardIcon,
  FingerprintIcon,
  LayersIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  SquareStackIcon,
  UsersIcon,
  type LucideIcon,
} from "lucide-react";

import type { OrganizationAdminSection } from "@opengeni/react/app/lib/organization-admin";

type OrganizationSettingsItem = {
  id: OrganizationAdminSection;
  label: string;
  icon: LucideIcon;
};

/**
 * The organization's settings pages: one name and one icon each, in rail order.
 * A page that exists at both scopes wears the same icon in the workspace rail
 * (`settings-rail.tsx`): General, Shared/Available here, Developer, Security.
 * Members (everyone in the organization) and a workspace's Who has access
 * (who can use that workspace) are different lists, so they never share a
 * name or an icon. Models lives here only: every model setting, a workspace's
 * included, is on that one page.
 */
export const ORGANIZATION_SETTINGS_ITEMS: readonly OrganizationSettingsItem[] = [
  { id: "general", label: "General", icon: SlidersHorizontalIcon },
  { id: "people", label: "Members", icon: UsersIcon },
  { id: "workspaces", label: "Workspaces", icon: SquareStackIcon },
  { id: "identity", label: "Organization identity", icon: FingerprintIcon },
  // Shared is usually a tab of the workspace's What agents can use; on its own
  // (a workspace managed without access) it has the same name.
  { id: "shared", label: "What agents can use", icon: LayersIcon },
  { id: "models", label: "Models", icon: SparklesIcon },
  { id: "integrations", label: "Connectors", icon: BlocksIcon },
  { id: "agents", label: "Outside agents", icon: BotIcon },
  { id: "insights", label: "Usage", icon: ChartColumnIcon },
  { id: "billing", label: "Billing", icon: CreditCardIcon },
  { id: "developer", label: "Developer", icon: CodeIcon },
  { id: "security", label: "Security & data", icon: ShieldCheckIcon },
];

/**
 * The rail's two unlabeled groups: the organization and its people, then what
 * it provides and pays for. Outside agents, Developer and Security & data fold
 * under Advanced (`settings-advanced.ts`). The identity is part of General,
 * Shared is a tab of the workspace's What agents can use, and Usage a tab of
 * Billing (`settings-places.tsx`), so none of them has its own row.
 */
export const ORGANIZATION_SETTINGS_GROUPS: readonly (readonly OrganizationAdminSection[])[] = [
  ["general", "people", "workspaces"],
  ["models", "integrations", "billing", "agents", "developer", "security"],
];

export function organizationSettingsLabel(section: OrganizationAdminSection): string {
  return ORGANIZATION_SETTINGS_ITEMS.find((item) => item.id === section)?.label ?? "Organization";
}

/** The page subtitle, omitted when it would only restate what the page shows. */
export function organizationSettingsDescription(
  section: OrganizationAdminSection,
  organizationName: string,
  /** Members see People as names only, so its subtitle doesn't mention roles. */
  canAdminister = true,
): string | undefined {
  switch (section) {
    case "general":
      return `${organizationName}'s name, and who it is and what it does, for every agent.`;
    case "people":
      return canAdminister
        ? `Everyone in ${organizationName}, with one role each and a private Personal workspace.`
        : `Everyone in ${organizationName}.`;
    case "workspaces":
      return `Shared workspaces in ${organizationName}. Everyone also has a private Personal workspace.`;
    case "shared":
      return `Everything ${organizationName} shares with its workspaces, and where each works.`;
    case "models":
      return `The models people in ${organizationName} can use, and the subscriptions and keys that pay for them.`;
    case "integrations":
      // "Connectors" and "Allowed integrations" each say what they are.
      return undefined;
    case "agents":
      return `Use ${organizationName} from Claude Code, Cursor, Codex or any MCP client. Each agent acts as you, with the access you choose when it signs in.`;
    case "identity":
      return "Who the organization is and what it does, for every agent.";
    case "insights":
      return `Spend, tokens and model calls across ${organizationName}.`;
    case "billing":
      return "Your plan, credits, receipts and workspace budgets.";
    case "developer":
      return "API keys, webhooks and a credential provider for products built on Opengeni.";
    case "security":
      return "Where models run, private chats, how long data is kept, and recovery.";
  }
}
