import type { CapacityWaitReason } from "@opengeni/contracts/subscription-capacity-wait";
import { and, eq } from "drizzle-orm";

import {
  capacityWaitProviderName,
  capacityWaitResetText,
  subscriptionCapacityWaitReasonText,
} from "./capacity-wait-attention";
import type { Database } from "./database";
import * as schema from "./schema";
import type { projectSessionAdmissionBlock } from "./session-admission-block";
import { parseStoredSessionAgentConfig } from "./sessions/session-rows";
import { escapeXmlText } from "@opengeni/contracts/values";

/**
 * Everything a live voice is told about work that waits or did not start.
 * All of it is model-facing.
 *
 * The voice repeats this to the person, so it follows the same switch as the
 * session agent: without the `privacyFacts` capability an agent may not talk
 * about its model and provider, and the voice then gets a neutral wording that
 * names no model, provider, subscription or account and does not suggest
 * another model. `realtimeVoiceMayNameModel` is the one place that decides.
 */

/** A session without an agent configuration always had privacy facts. */
export async function realtimeVoiceMayNameModel(
  db: Database,
  input: { workspaceId: string; sessionId: string },
): Promise<boolean> {
  const [session] = await db
    .select({ agentConfig: schema.sessions.agentConfig })
    .from(schema.sessions)
    .where(
      and(
        eq(schema.sessions.workspaceId, input.workspaceId),
        eq(schema.sessions.id, input.sessionId),
      ),
    )
    .limit(1);
  return parseStoredSessionAgentConfig(session?.agentConfig)?.capabilities.privacyFacts ?? true;
}

type NeutralWait = "by_itself" | "app_manager" | "ask_again" | "unknown";

const NEUTRAL_WAIT_REASONS: Record<NeutralWait, string> = {
  by_itself: "The app has no free capacity for this work right now. It continues by itself.",
  app_manager:
    "This work cannot run with the app's current setup. It waits until someone who manages the app changes that.",
  ask_again: "This request can no longer run as it was sent. The user can ask for it again.",
  unknown: "This work cannot run right now.",
};

/** How each wait ends, for a person who cannot see what is behind the app. */
const NEUTRAL_CAPACITY_WAITS: Record<CapacityWaitReason, NeutralWait> = {
  no_eligible_capacity: "by_itself",
  pinned_account_unavailable: "by_itself",
  compaction_provider_locked: "by_itself",
  codex_rate_limited: "by_itself",
  pinned_account_disabled: "app_manager",
  pinned_account_ineligible: "app_manager",
  model_not_allowed: "app_manager",
  codex_relogin_required: "app_manager",
  codex_plan_no_capacity: "app_manager",
  api_key_credits_exhausted: "app_manager",
  accepted_authority_unavailable: "ask_again",
};

/** Waits that work on another model can avoid; the others are not about the model. */
const MODEL_SWITCH_HELPS: ReadonlySet<string> = new Set<CapacityWaitReason>([
  "no_eligible_capacity",
  "model_not_allowed",
  "codex_rate_limited",
  "codex_plan_no_capacity",
  "api_key_credits_exhausted",
]);

type AdmissionBlockReason = NonNullable<ReturnType<typeof projectSessionAdmissionBlock>>["reason"];

const ADMISSION_WAITS: Record<AdmissionBlockReason, { reason: string; neutral: NeutralWait }> = {
  initiator_membership_required: {
    reason:
      "The person who sent this request no longer has access to this workspace. A workspace admin can restore it.",
    neutral: "app_manager",
  },
  personal_resource_grant_required: {
    reason:
      "This request needs a machine or other personal resource that is not allowed for this chat. Its owner can allow it.",
    neutral: "app_manager",
  },
  database_claim_rejected: {
    reason:
      "This request could not be started. The user can try again from the chat, or ask a workspace admin.",
    neutral: "ask_again",
  },
};

export type RealtimeWaitWording = {
  /** Changes exactly when the voice must be told a different cause. */
  cause: string;
  reason: string;
  modelSwitchHelps: boolean;
  /** Whether the notice may name the waiting turn's model. */
  named: boolean;
};

/** The cause is the wording itself: two causes that read the same are one wait to this voice. */
function neutralWording(wait: NeutralWait): RealtimeWaitWording {
  return {
    cause: `neutral:${wait}`,
    reason: NEUTRAL_WAIT_REASONS[wait],
    modelSwitchHelps: false,
    named: false,
  };
}

export function realtimeCapacityWaitWording(
  wait: { provider: string; waitReason: string; resetsAt: Date | null },
  mayNameModel: boolean,
): RealtimeWaitWording {
  const { waitReason } = wait;
  if (!mayNameModel) {
    return neutralWording(
      Object.hasOwn(NEUTRAL_CAPACITY_WAITS, waitReason)
        ? NEUTRAL_CAPACITY_WAITS[waitReason as CapacityWaitReason]
        : "unknown",
    );
  }
  const provider = capacityWaitProviderName(wait.provider);
  return {
    cause: `capacity:${wait.provider}:${waitReason}`,
    reason:
      subscriptionCapacityWaitReasonText(
        waitReason,
        provider,
        undefined,
        capacityWaitResetText(wait.resetsAt),
      ) ?? `No ${provider} capacity is available for this request right now.`,
    modelSwitchHelps: MODEL_SWITCH_HELPS.has(waitReason),
    named: true,
  };
}

export function realtimeAdmissionWaitWording(
  reason: AdmissionBlockReason,
  mayNameModel: boolean,
): RealtimeWaitWording {
  const wait = ADMISSION_WAITS[reason];
  if (!mayNameModel) return neutralWording(wait.neutral);
  return {
    cause: `admission:${reason}`,
    reason: wait.reason,
    modelSwitchHelps: false,
    named: true,
  };
}

/** Names nothing internal, so every chat gets the same sentence. */
export const REALTIME_PAUSED_WORDING = {
  cause: "paused",
  reason: "The chat is paused, so this work is held. It continues when someone resumes the chat.",
  modelSwitchHelps: false,
};

/** Carries the reason itself, so the person can act on it. */
export function renderRealtimeWorkWaiting(input: {
  model: string | null;
  reason: string;
  resetsAt: Date | null;
  modelSwitchHelps: boolean;
  /** Same wait, new detail (a reset time or a new connection): not news to say. */
  restated?: boolean;
}): string {
  const reset = capacityWaitResetText(input.resetsAt);
  return [
    "<session_work_waiting>",
    "  <status>waiting_not_running</status>",
    ...(input.model === null ? [] : [`  <model>${escapeXmlText(input.model)}</model>`]),
    `  <reason>${escapeXmlText(input.reason)}</reason>`,
    ...(reset ? [`  <expected_to_continue>around ${reset}</expected_to_continue>`] : []),
    ...(input.modelSwitchHelps
      ? [
          "  <to_continue_sooner>The user can choose another model in the chat and then ask again.</to_continue_sooner>",
        ]
      : []),
    `  <instruction>The session agent's work is waiting. Nothing is running for it now. ${
      input.restated
        ? "The user may already know: do not announce it again, but answer from it."
        : "Tell the user so now, briefly, with the reason and what they can do."
    } Until a later update says it continued, never say or imply that it is under way, being checked or nearly done. Do not delegate the same request again unless the user asks you to.</instruction>`,
    "</session_work_waiting>",
  ].join("\n");
}

export function renderRealtimeWorkContinued(): string {
  return [
    "<session_work_continued>",
    "  <status>running</status>",
    "  <instruction>The work that was waiting is running again. Tell the user briefly. It is not finished until its result arrives.</instruction>",
    "</session_work_continued>",
  ].join("\n");
}

export type SessionRealtimeWorkEnding = "replaced_and_running" | "ended";

export function renderRealtimeWorkWaitEnded(ending: SessionRealtimeWorkEnding): string {
  return [
    "<session_work_wait_ended>",
    `  <status>${ending}</status>`,
    `  <instruction>${
      ending === "replaced_and_running"
        ? "The request that was waiting will not run; a newer request replaced it, and that one is running."
        : "The request that was waiting ended without running to a result. Nothing is running for it."
    } Do not announce this; use it when you say what is happening.</instruction>`,
    "</session_work_wait_ended>",
  ].join("\n");
}

/** Why a request the voice handed over did not start. The neutral text never carries `reason`. */
export function realtimeDelegationRefusalText(reason: string, mayNameModel: boolean): string {
  if (!mayNameModel) {
    return "This request was not started: a limit or setting of the app does not allow it now. Nothing is running for it. Tell the user, and that someone who manages the app can change it. Do not delegate the same request again unless the user asks you to.";
  }
  const sentence = /[.!?]$/.test(reason.trim()) ? reason.trim() : `${reason.trim()}.`;
  return `This request was not started: ${sentence} Nothing is running for it. Tell the user the reason. They can choose another model in the chat, or resolve the reason, and then ask again.`;
}

/** What a delegated turn that failed after it started says where its error may name the provider. */
export const REALTIME_NEUTRAL_FAILURE_TEXT =
  "This work stopped because of a problem and did not finish. Nothing is running for it. The user can ask for it again, or tell someone who manages the app.";
