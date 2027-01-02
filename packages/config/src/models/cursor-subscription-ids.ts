/** Your own Cursor account, run by Cursor's software on the local engine service. */
export const CURSOR_SUBSCRIPTION_PROVIDER_ID = "cursor-subscription";
export const CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX = "cursor/";

/** The context of a Cursor model without reviewed limits of its own. */
export const CURSOR_CONTEXT_TOKENS = 128_000;

/** The models offered through Cursor, best first. The engine service keeps the
 * same list (scripts/local-engines/cursor-login.ts). Composer and Grok draw on
 * the plan's allowance for Cursor's models, the others on its second one. */
const CURSOR_MODELS = [
  /^cursor\/grok-(5(?:\.\d+)?)$/u,
  /^cursor\/gpt-(6\.3)-astra$/u,
  /^cursor\/claude-opus-(5)-6$/u,
  /^cursor\/composer-(\d+(?:\.\d+)?)?[a-z0-9._-]*$/u,
];

export function isCursorSubscriptionModelId(modelId: string): boolean {
  return CURSOR_MODELS.some((model) => model.test(modelId)) && modelId !== "cursor/composer-";
}

/** Whether the person chooses how much the model thinks. Composer decides itself. */
export function cursorModelTakesEffort(modelId: string): boolean {
  return !modelId.startsWith("cursor/composer-");
}

/** Best and newest first, so new chats start with that one until the person picks. */
export function newestCursorModelsFirst(modelIds: readonly string[]): string[] {
  const known = modelIds.filter(isCursorSubscriptionModelId);
  const rank = (id: string) => CURSOR_MODELS.findIndex((model) => model.test(id));
  const version = (id: string) => Number(CURSOR_MODELS[rank(id)]!.exec(id)![1] ?? 0);
  return [...new Set(known)].sort(
    (left, right) =>
      rank(left) - rank(right) || version(right) - version(left) || (left < right ? -1 : 1),
  );
}

/** The subscription that only its owner can use, named for messages about it. */
export function personalOnlySubscriptionName(modelId: string | null | undefined): string | null {
  if (modelId?.startsWith("antigravity/")) return "Antigravity";
  return modelId?.startsWith(CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX) ? "Cursor" : null;
}
