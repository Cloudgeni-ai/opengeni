import { Entitlements, StaticUsageLimits } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import { namingSetting } from "../settings/env-values";
import type { Settings } from "../settings/schema";

export type StaticUsageLimitsConfig = StaticUsageLimits;

export type EntitlementsConfig = Entitlements;

export function configuredStaticUsageLimits(settings: Settings): StaticUsageLimitsConfig {
  return parseStaticUsageLimitsJson(settings.staticUsageLimitsJson);
}

export function configuredEntitlements(settings: Settings): EntitlementsConfig {
  if (settings.entitlementsMode === "none") {
    return {};
  }
  const configured = parseStaticEntitlementsJson(settings.staticEntitlementsJson);
  if (settings.entitlementsMode === "static") {
    return configured;
  }
  return {
    "managed.auth.email_password": true,
    "managed.billing.prepaid_credits": settings.billingMode === "stripe",
    "managed.api_keys": true,
    "managed.workspaces": true,
    "managed.github_app": Boolean(settings.githubAppId && settings.githubAppPrivateKey),
    ...configured,
  };
}

export function parseStaticUsageLimitsJson(raw: string): StaticUsageLimitsConfig {
  if (!raw.trim() || raw.trim() === "{}") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(`OPENGENI_STATIC_USAGE_LIMITS_JSON must be valid JSON: ${message}`, {
      cause: error,
    });
  }
  return namingSetting("OPENGENI_STATIC_USAGE_LIMITS_JSON", () => StaticUsageLimits.parse(parsed));
}

export function parseStaticEntitlementsJson(raw: string): EntitlementsConfig {
  if (!raw.trim() || raw.trim() === "{}") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(`OPENGENI_STATIC_ENTITLEMENTS_JSON must be valid JSON: ${message}`, {
      cause: error,
    });
  }
  return namingSetting("OPENGENI_STATIC_ENTITLEMENTS_JSON", () => Entitlements.parse(parsed));
}
