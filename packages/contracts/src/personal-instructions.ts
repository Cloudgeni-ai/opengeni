import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";

/**
 * Personal instructions: one person's own short standing instruction text in
 * one workspace (Knowledge > Instructions > Personal). Only that person reads
 * or changes it; it joins the workspace governance of the turns they start,
 * after the workspace's own instructions, which win on conflict.
 */
export const PERSONAL_INSTRUCTIONS_MAX_CHARS = 8_000;
export const PersonalInstructionRevisionSource = /* @__PURE__ */ defineSchema(() =>
  z.enum(["human", "agent", "undo"]),
);
export type PersonalInstructionRevisionSource = z.infer<typeof PersonalInstructionRevisionSource>;

/**
 * applied: the text became current when saved or applied. pending: an agent
 * suggestion under Review first. dismissed: a declined suggestion.
 */
export const PersonalInstructionRevisionStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["applied", "pending", "dismissed"]),
);
export type PersonalInstructionRevisionStatus = z.infer<typeof PersonalInstructionRevisionStatus>;

export const PersonalInstructionRevision = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    content: primitives.string,
    source: PersonalInstructionRevisionSource,
    status: PersonalInstructionRevisionStatus,
    baseRevisionId: primitives.uuid.nullable(),
    sessionId: primitives.uuid.nullable(),
    reason: primitives.string.nullable(),
    createdAt: primitives.string,
    decidedAt: primitives.string.nullable(),
    /** An Undo an agent made for the person, not the person themselves. */
    undoneByAgent: z.boolean().optional(),
  }),
);
export type PersonalInstructionRevision = z.infer<typeof PersonalInstructionRevision>;

export const PersonalInstructions = /* @__PURE__ */ defineSchema(() =>
  z.object({
    content: primitives.string,
    /** Current revision; null before the first save. */
    revisionId: primitives.uuid.nullable(),
    /** Compare-and-set version for the next save. */
    version: primitives.nonnegativeInteger,
    changedAt: primitives.string.nullable(),
    /** Agent suggestions waiting for Apply or Dismiss, newest first. */
    pending: z.array(PersonalInstructionRevision),
  }),
);
export type PersonalInstructions = z.infer<typeof PersonalInstructions>;

export const PersonalInstructionsSaveRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      content: primitives.string.max(PERSONAL_INSTRUCTIONS_MAX_CHARS),
      expectedVersion: primitives.nonnegativeInteger,
    })
    .strict(),
);
export type PersonalInstructionsSaveRequest = z.infer<typeof PersonalInstructionsSaveRequest>;

export const PersonalInstructionHistory = /* @__PURE__ */ defineSchema(() =>
  z.object({
    currentRevisionId: primitives.uuid.nullable(),
    revisions: z.array(PersonalInstructionRevision),
  }),
);
export type PersonalInstructionHistory = z.infer<typeof PersonalInstructionHistory>;

/**
 * One change as its chat receipt shows it: applied (current), pending,
 * dismissed, undone (a later Undo restored what it replaced) or superseded (a
 * later change replaced it).
 */
export const PersonalInstructionChangeState = /* @__PURE__ */ defineSchema(() =>
  z.enum(["applied", "pending", "dismissed", "undone", "superseded"]),
);
export type PersonalInstructionChangeState = z.infer<typeof PersonalInstructionChangeState>;

export const PersonalInstructionChange = /* @__PURE__ */ defineSchema(() =>
  z.object({
    revision: PersonalInstructionRevision,
    state: PersonalInstructionChangeState,
    /** The text this change replaced (or would replace, while pending). */
    previousContent: primitives.string,
  }),
);
export type PersonalInstructionChange = z.infer<typeof PersonalInstructionChange>;

/** The agent's instruction_policy_save receipt for target "personal". */
export const PersonalInstructionAgentReceipt = /* @__PURE__ */ defineSchema(() =>
  z.object({
    target: z.literal("personal"),
    operationId: primitives.uuid,
    revisionId: primitives.uuid,
    outcome: z.enum(["published", "pending"]),
    replayed: primitives.boolean,
  }),
);
export type PersonalInstructionAgentReceipt = z.infer<typeof PersonalInstructionAgentReceipt>;

/** What a change added and removed, for its one-line receipt. */
export function personalInstructionChangeText(
  previous: string,
  next: string,
): { added: string; removed: string } {
  let start = 0;
  while (start < previous.length && start < next.length && previous[start] === next[start])
    start += 1;
  let end = 0;
  while (
    end < previous.length - start &&
    end < next.length - start &&
    previous[previous.length - 1 - end] === next[next.length - 1 - end]
  )
    end += 1;
  // Whole lines read better than a changed fragment.
  // A pure append or prepend keeps its exact boundaries.
  if (start < previous.length && start < next.length)
    start = Math.max(0, previous.lastIndexOf("\n", start - 1) + 1);
  const tail = (text: string) => {
    const from = text.length - end;
    if (end === 0 || from <= start) return from;
    const newline = text.indexOf("\n", from);
    return newline < 0 ? text.length : newline;
  };
  return {
    added: next.slice(start, Math.max(start, tail(next))).trim(),
    removed: previous.slice(start, Math.max(start, tail(previous))).trim(),
  };
}
