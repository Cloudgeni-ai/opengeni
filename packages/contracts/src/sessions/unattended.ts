import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import type { SessionTurnSurface } from "../product-analytics";

/**
 * Reserved session-metadata key recording that the session is unattended: no
 * person will see or answer a question until its task ends. Session metadata
 * is immutable after creation, so this is frozen with the create. Create
 * admission sets it only from `CreateSessionRequest.unattended` and drops any
 * caller-supplied value.
 */
export const SESSION_UNATTENDED_METADATA_KEY = "_opengeniUnattended";

/** True only when session metadata records an unattended create. */
export function sessionMetadataUnattended(metadata: unknown): boolean {
  return (
    typeof metadata === "object" &&
    metadata !== null &&
    !Array.isArray(metadata) &&
    (metadata as Record<string, unknown>)[SESSION_UNATTENDED_METADATA_KEY] === true
  );
}

/** `metadata` with the reserved unattended key set from `unattended` alone. */
export function withSessionUnattendedMetadata(
  metadata: Record<string, unknown>,
  unattended: boolean,
): Record<string, unknown> {
  const { [SESSION_UNATTENDED_METADATA_KEY]: _ignored, ...rest } = metadata;
  return unattended ? { ...rest, [SESSION_UNATTENDED_METADATA_KEY]: true } : rest;
}

/**
 * A chat's changeable unattended setting, stored apart from its frozen
 * metadata:
 * - `unattended` / `attended`: an explicit choice (the chat's "Work without
 *   me" switch, `PUT …/sessions/:id/unattended`, or a scheduled task that says
 *   `unattended`). A person's message never changes it.
 * - `unattended_by_default`: an automation (scheduled task or event trigger)
 *   started the chat and nobody chose. It becomes `attended` when a person
 *   writes in the chat.
 * With no setting, the create option (`CreateSessionRequest.unattended`) decides.
 */
export const SessionUnattendedSetting = /* @__PURE__ */ defineSchema(() =>
  z.enum(["unattended", "attended", "unattended_by_default"]),
);

export type SessionUnattendedSetting = z.infer<typeof SessionUnattendedSetting>;

/**
 * Whether a session's turns run unattended. A fork is made by a person to
 * continue the work: it keeps an explicit choice (copied with the row) but not
 * the create option or an automation default.
 */
export function resolveSessionUnattended(input: {
  setting: SessionUnattendedSetting | null;
  createdUnattended: boolean;
  forked: boolean;
}): boolean {
  if (input.setting === "unattended") return true;
  if (input.setting === "attended") return false;
  if (input.forked) return false;
  return input.setting === "unattended_by_default" || input.createdUnattended;
}

/** Turn this chat's unattended mode on or off from its next turn. */
export const UpdateSessionUnattendedRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      unattended: primitives.boolean,
    })
    .strict(),
);

export type UpdateSessionUnattendedRequest = z.infer<typeof UpdateSessionUnattendedRequest>;

/**
 * Model-facing result of a call refused in an unattended session because it
 * needs a person's approval. Nothing ran and nothing was approved.
 */
export const UNATTENDED_APPROVAL_REFUSAL_TEXT =
  "Not run: this call needs a person's approval, and this chat is set to work without a person, so no one can give it. Nothing was changed. Continue without it, and list it among the steps left for a person.";

/**
 * Model-facing result of a question or hand-off to a person refused because
 * the chat was switched to work without a person after it started (its tools
 * stay as they were, so the call is refused rather than withheld).
 */
export const UNATTENDED_PERSON_REFUSAL_TEXT =
  "Not sent: this chat is now set to work without a person, so no one will answer until the task ends. Settle open choices with the most conventional option and continue. Do not take anything destructive, outside the workspace or needing authority you were not given; list it, with any step only a person can take, among the steps left for a person.";

/** Surfaces through which a person, not a program, sends a message. */
export const PERSON_MESSAGE_SURFACES: readonly SessionTurnSurface[] = ["web", "slack", "voice"];

/**
 * Whether a person (not an API key, service or agent) sent an accepted
 * message, through the web app, Slack or a voice call. Such a message ends an
 * automation's unattended default (`unattended_by_default`).
 */
export function messageSentByPerson(input: {
  source: "user" | "api";
  surface: SessionTurnSurface | null;
}): boolean {
  return (
    input.source === "user" &&
    input.surface !== null &&
    PERSON_MESSAGE_SURFACES.includes(input.surface)
  );
}

/**
 * The unattended setting of a chat a scheduled task or event trigger starts:
 * the task's explicit `unattended` choice, else unattended by default unless
 * the task sets `approvalTimeoutSeconds` (its owner chose to answer its
 * approvals).
 */
export function scheduledTaskRunUnattendedSetting(config: {
  unattended?: boolean | undefined;
  approvalTimeoutSeconds?: number | undefined;
}): SessionUnattendedSetting | null {
  if (config.unattended !== undefined) return config.unattended ? "unattended" : "attended";
  return config.approvalTimeoutSeconds === undefined ? "unattended_by_default" : null;
}
