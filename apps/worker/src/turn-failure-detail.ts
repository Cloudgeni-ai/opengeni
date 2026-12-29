import type { FailureOrigin } from "@opengeni/observability";

/**
 * The safe facts a typed turn failure carries through Temporal when it ends an
 * attempt before `turn.started` (so the workflow, not the activity, records
 * `turn.failed`): a stable code and who the failure belongs to. Never text.
 * Older workflows ignore the details; older turn workers send none.
 */
export type TurnFailureDetail = {
  code: string;
  failureOrigin: Exclude<FailureOrigin, "none">;
};

const TURN_FAILURE_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const FAILURE_ORIGINS: ReadonlySet<string> = new Set([
  "platform",
  "customer_provider",
  "customer_plan",
  "customer_tool_server",
]);

export function isTurnFailureCode(value: unknown): value is string {
  return typeof value === "string" && TURN_FAILURE_CODE.test(value);
}

export function isTurnFailureOrigin(value: unknown): value is TurnFailureDetail["failureOrigin"] {
  return typeof value === "string" && FAILURE_ORIGINS.has(value);
}

/** Each field kept only when it is well formed; anything else reads as absent. */
export function parseTurnFailureDetail(value: unknown): Partial<TurnFailureDetail> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const { code, failureOrigin } = value as Record<string, unknown>;
  return {
    ...(isTurnFailureCode(code) ? { code } : {}),
    ...(isTurnFailureOrigin(failureOrigin) ? { failureOrigin } : {}),
  };
}
