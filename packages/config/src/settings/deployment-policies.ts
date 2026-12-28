import {
  type AgentConfigDeploymentLimits,
  agentConfigDeploymentLimitsFromAllowlist,
} from "@opengeni/contracts";
import type { CodeSearchDeploymentPolicy } from "@opengeni/contracts/code-search";
import { DEFAULT_BILLING_LEGACY_ACCOUNT_IDS } from "../defaults";
import {
  type FirstPartyMcpToolPolicySettings,
  resolveFirstPartyMcpToolPolicy,
} from "../mcp/first-party-tools";
import { type DecisionModelSettings, decisionModelConfiguration } from "../models/decision-model";
import { type WebSearchSettings, webSearchCreditBillingActive } from "../web-search";
import type { Settings } from "./schema";

/**
 * Whether Console agents (organization agents, docs/agents.md) are on for this
 * organization. Off for every organization unless its id is listed in
 * OPENGENI_ORG_AGENTS_ACCOUNT_IDS, or the list holds `*` (every organization).
 */
export function orgAgentsEnabledForAccount(
  settings: Partial<Pick<Settings, "orgAgentsAccountIds">>,
  accountId: string | null | undefined,
): boolean {
  if (typeof accountId !== "string") return false;
  const ids = settings.orgAgentsAccountIds ?? [];
  return ids.includes("*") || ids.includes(accountId.toLowerCase());
}

/**
 * Whether this account keeps the billing terms from before the app/API split:
 * any credit pays any use, no own-key platform fee, no newly metered tools.
 */
export function isLegacyBillingAccount(
  settings: Pick<Settings, "billingLegacyAccountIds">,
  accountId: string | null | undefined,
): boolean {
  return (
    typeof accountId === "string" &&
    (settings.billingLegacyAccountIds ?? DEFAULT_BILLING_LEGACY_ACCOUNT_IDS).includes(
      accountId.toLowerCase(),
    )
  );
}

/**
 * THE single check point where the paid-hosted-tool charges start. True
 * when the model of a response or turn is billed in Opengeni credits (cost
 * class `credits`), credit billing is active and the account is not a legacy
 * billing account. Every new charge depends on it: Opengeni's billed
 * `web_search`/`web_fetch` replacing hosted search, the list-price charge for
 * hosted searches a response reports, and the priced Gateway image tool
 * replacing OpenAI hosted image generation on the deployment key. Turns on
 * the user's own keys or subscriptions, free models, billing-off deployments
 * and legacy accounts (CloudGeni's host account) are false and keep today's
 * free hosted tools, as is every turn when the operator turned the charges
 * off (`OPENGENI_PAID_HOSTED_TOOLS_CREDIT_BILLING=false`).
 */
export function paidHostedToolsChargeCredits(
  settings: Pick<WebSearchSettings, "billingMode" | "usageLimitsMode"> &
    Partial<Pick<Settings, "billingLegacyAccountIds" | "paidHostedToolsCreditBilling">>,
  input: { accountId: string; chargesOpenGeniCredits: boolean },
): boolean {
  if (settings.paidHostedToolsCreditBilling === false) return false;
  const billingLegacyAccountIds = settings.billingLegacyAccountIds ?? [
    ...DEFAULT_BILLING_LEGACY_ACCOUNT_IDS,
  ];
  if (isLegacyBillingAccount({ billingLegacyAccountIds }, input.accountId)) return false;
  return input.chargesOpenGeniCredits && webSearchCreditBillingActive(settings);
}

/** Deployment half of agent configuration: hard capability limits. */
export function agentConfigDeploymentPolicy(
  settings: FirstPartyMcpToolPolicySettings & Pick<Settings, "webSearchEnabled">,
): AgentConfigDeploymentLimits {
  return agentConfigDeploymentLimitsFromAllowlist(
    resolveFirstPartyMcpToolPolicy(settings).allowed,
    settings.webSearchEnabled ? {} : { webSearch: "web search is turned off on this server" },
  );
}

/**
 * The longest idle time before archiving a workspace may choose: the
 * configured maximum, never below the deployment's own standard, which is also
 * the default, so an install that sets no maximum keeps chats no longer.
 */
export function sessionArchiveMaxIdleDays(
  settings: Pick<Settings, "sessionArchiveIdleDays" | "sessionArchiveMaxIdleDays">,
): number {
  return Math.max(
    settings.sessionArchiveIdleDays,
    settings.sessionArchiveMaxIdleDays ?? settings.sessionArchiveIdleDays,
  );
}

/**
 * Deployment half of the `code_search` decision. `available` is false when
 * the mode is off or no usable decision model is configured; workspaces then cannot
 * turn it on. `workspaceDefault` applies to workspaces without their own
 * setting.
 */
export function codeSearchDeploymentPolicy(
  settings: Pick<Settings, "codeSearchMode" | "jevApiKey"> & DecisionModelSettings,
): CodeSearchDeploymentPolicy {
  const available =
    settings.codeSearchMode !== "off" && decisionModelConfiguration(settings, true) !== undefined;
  if (!available) return { available: false, workspaceDefault: "off" };
  const workspaceDefault =
    settings.codeSearchMode === "default_on"
      ? "on"
      : settings.codeSearchMode === "experiment"
        ? "split"
        : "off";
  return { available, workspaceDefault };
}
