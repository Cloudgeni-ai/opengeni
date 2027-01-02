import { PRIVATE_EVENT_SOURCE_NEEDS_AUDIENCE_CODE } from "@opengeni/contracts/event-triggers";

import { apiErrorDetailCode } from "../../ui/api-error";

/**
 * Whether a save was refused because the automation listens to a source only
 * the person sees and they can't have Only me automations here, so they can
 * choose to share it instead.
 */
export function automationNeedsSharing(error: unknown): boolean {
  return [error, error instanceof Error ? error.cause : undefined].some(
    (entry) => apiErrorDetailCode(entry) === PRIVATE_EVENT_SOURCE_NEEDS_AUDIENCE_CODE,
  );
}
