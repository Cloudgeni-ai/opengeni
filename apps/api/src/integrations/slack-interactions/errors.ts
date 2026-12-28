import {
  allowanceExhaustedMessage,
  parseAllowanceExhaustedRefusal,
} from "@opengeni/contracts/allowance-refusal";
import { formatSessionUsageMicros } from "@opengeni/contracts/session-usage-limit-refusal";
import type { ApiRouteDeps } from "@opengeni/core";
import type { SlackInteraction, SlackInteractionInboxEntry } from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { SlackBotProviderError } from "../slack-bot/api";
import { createOpenGeniSlackBotInteractionClient } from "../slack-bot/create-client";
import {
  slackContinueInstruction,
  slackSessionUsageLimitRefusal,
  withSlackPreviousContinuationCopy,
} from "./session-policy";
import { deterministicUuid } from "../../deterministic-uuid";
import { SLACK_INTERACTION_BOT_SUBJECT_ID, slackChannelIsDirectMessage } from "./text";

const MAX_DELIVERY_RETRY_MS = 5 * 60_000;

/** Existing-thread allowance refusals are permanent admission results, not
 * silent inbox failures. Other source/authority failures retain their behavior.
 */
export async function withSlackAllowanceAdmissionNotice(
  deps: ApiRouteDeps,
  entry: SlackInteractionInboxEntry,
  destination: Pick<SlackInteraction, "slackChannelId" | "slackThreadTs">,
  admit: () => Promise<void>,
) {
  try {
    await admit();
  } catch (error) {
    if (
      error instanceof HTTPException &&
      (parseAllowanceExhaustedRefusal(error.cause) ??
        parseAllowanceExhaustedRefusal(error) ??
        slackSessionUsageLimitRefusal(error))
    ) {
      const client = await createOpenGeniSlackBotInteractionClient(deps, {
        accountId: entry.accountId,
        workspaceId: entry.workspaceId,
        connectionId: entry.connectionId,
        subjectId: SLACK_INTERACTION_BOT_SUBJECT_ID,
      });
      await withSlackPreviousContinuationCopy(
        slackChannelIsDirectMessage(destination.slackChannelId),
        (inDirectMessage) =>
          client.postMessage({
            operationId: deterministicUuid(`slack-allowance-admission-failed:${entry.id}`),
            channelId: destination.slackChannelId,
            threadTimestamp: destination.slackThreadTs,
            text: slackAdmissionFailureText(error, inDirectMessage),
          }),
      );
    }
    throw error;
  }
}

export function safeErrorCode(error: unknown) {
  if (error instanceof SlackBotProviderError) return error.code.slice(0, 128);
  if (error instanceof SlackInteractionPermanentError) return error.code.slice(0, 128);
  if (error instanceof SlackInteractionRetryableError) return error.code.slice(0, 128);
  if (error instanceof HTTPException) return `http_${error.status}`;
  const raw = error instanceof Error ? error.name : "slack_interaction_error";
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "_")
      .slice(0, 128) || "error"
  );
}

export function slackAdmissionFailureText(error: HTTPException, inDirectMessage = true) {
  const usageLimit = slackSessionUsageLimitRefusal(error);
  if (usageLimit) {
    return `Opengeni could not continue this task because its usage limit is reached (${formatSessionUsageMicros(usageLimit.usedMicros)} of ${formatSessionUsageMicros(usageLimit.limitMicros)} API-equivalent model usage). A person can raise or remove the limit in Opengeni, then ${slackContinueInstruction(inDirectMessage)} to continue.`;
  }
  const allowance =
    parseAllowanceExhaustedRefusal(error.cause) ?? parseAllowanceExhaustedRefusal(error);
  if (allowance) {
    return `Opengeni could not start this task. ${allowanceExhaustedMessage(allowance)} After the allowance is available, ${slackContinueInstruction(inDirectMessage)} to try again.`;
  }
  if (error.status === 402) {
    return "Opengeni could not start this task because the selected model has no available billing source. Open Opengeni, select a connected subscription model, and try again.";
  }
  if (error.status === 429) {
    return "Opengeni could not start this task because this workspace has reached a usage limit. Try again later or review the workspace limits in Opengeni.";
  }
  return "Opengeni could not start this task because the workspace rejected the session settings. Open Opengeni, select an available model, and try again.";
}

export class SlackInteractionPermanentError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "SlackInteractionPermanentError";
  }
}

export class SlackInteractionRetryableError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "SlackInteractionRetryableError";
  }
}

export function permanentSlackInteractionError(error: unknown) {
  return error instanceof SlackInteractionPermanentError || error instanceof HTTPException;
}

const PERMANENT_SLACK_DELIVERY_CODES = new Set([
  "account_inactive",
  "cannot_reply_to_message",
  "channel_not_found",
  "invalid_auth",
  "invalid_ts",
  "is_archived",
  "message_not_found",
  "not_authed",
  "not_in_channel",
  "reaction_checkpoint_invalid",
  "reaction_checkpoint_too_large",
  "reaction_pagination_exhausted",
  "reaction_pagination_invalid",
  "slack_connect_unsupported",
  "token_expired",
  "token_revoked",
]);

export function permanentSlackDeliveryError(error: unknown) {
  if (!(error instanceof SlackBotProviderError)) return false;
  if (PERMANENT_SLACK_DELIVERY_CODES.has(error.code)) return true;
  const status = /^http_(\d{3})$/.exec(error.code)?.[1];
  return status
    ? Number(status) >= 400 && Number(status) < 500 && status !== "408" && status !== "429"
    : false;
}

export function slackDeliveryRetryMs(error: unknown, attemptCount: number) {
  if (error instanceof SlackBotProviderError && error.retryAfterMs) {
    return error.retryAfterMs;
  }
  return Math.min(1_000 * 2 ** Math.max(0, attemptCount - 1), MAX_DELIVERY_RETRY_MS);
}

export function slackDeliveryErrorCode(error: unknown) {
  if (error instanceof SlackBotProviderError) return error.code.slice(0, 128);
  return safeErrorCode(error);
}
