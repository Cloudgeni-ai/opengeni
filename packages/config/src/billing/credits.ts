import type { ConfiguredModel } from "../models/configured-model";
import type { Settings } from "../settings/schema";

/**
 * Whether this deployment keeps Opengeni credit balances and debits them
 * (Stripe billing or managed usage limits). Without it nothing spends
 * credits, so a workspace's credit switch blocks nothing.
 */
export function creditBillingActive(
  settings: Pick<Settings, "billingMode" | "usageLimitsMode">,
): boolean {
  return settings.billingMode === "stripe" || settings.usageLimitsMode === "managed";
}

/**
 * Whether a workspace's "Use Opengeni credits" switch lets work spend credits:
 * a saved `allowCreditModels: false` blocks only where credits are billed.
 * Every credit-funded path (models, images, video, web search) reads this one
 * value, so a switch the settings page hides never blocks anything.
 */
export function workspaceCreditSwitchAllows(
  settings: Pick<Settings, "billingMode" | "usageLimitsMode">,
  allowCreditModels: boolean | null | undefined,
): boolean {
  return allowCreditModels !== false || !creditBillingActive(settings);
}

/**
 * Whether new work on this configured model spends Opengeni credits here:
 * the `chargesCredits` the workspace credit switch evaluates. A model the
 * deployment pays for keeps its `credits` cost class (payer labels, App
 * agents for outsiders), but spends nothing where credits are not billed.
 */
export function modelSpendsCredits(
  settings: Pick<Settings, "billingMode" | "usageLimitsMode">,
  model: Pick<ConfiguredModel, "cost">,
): boolean {
  return model.cost === "credits" && creditBillingActive(settings);
}
