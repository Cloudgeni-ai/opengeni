/** Your own Cursor account, run by Cursor's software on the local engine service. */
export const CURSOR_SUBSCRIPTION_PROVIDER_ID = "cursor-subscription";
export const CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX = "cursor/";

/** Cursor's own models draw on the plan's included usage. Others can bill. */
export function isCursorSubscriptionModelId(modelId: string): boolean {
  return /^cursor\/composer-[a-z0-9][a-z0-9._-]*$/u.test(modelId);
}

/** The subscription that only its owner can use, named for messages about it. */
export function personalOnlySubscriptionName(modelId: string | null | undefined): string | null {
  if (modelId?.startsWith("antigravity/")) return "Antigravity";
  return modelId?.startsWith(CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX) ? "Cursor" : null;
}
