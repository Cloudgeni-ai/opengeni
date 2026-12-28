import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { SessionOperationKey } from "./control";
import { SessionEventType } from "./event-types";

export const SessionEvent = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    workspaceId: primitives.uuid,
    sessionId: primitives.uuid,
    sequence: primitives.positiveInteger,
    /**
     * Server-owned durable high-water mark of a compact read: the last sequence a
     * merged event stands for, or the end of a gap where storage holds nothing.
     */
    coveredThrough: z.number().int().positive().optional(),
    type: SessionEventType,
    payload: z.unknown().default({}),
    occurredAt: primitives.string,
    clientEventId: SessionOperationKey.nullable().optional(),
    turnId: z.string().uuid().nullable().optional(),
    turnGeneration: z.number().int().nonnegative().nullable().optional(),
    turnAttemptId: z.string().uuid().nullable().optional(),
    turnAssociation: z.enum(["current", "late_rejected", "duplicate"]).nullable().optional(),
    duplicateOfEventId: z.string().uuid().nullable().optional(),
    duplicateReason: z.string().min(1).max(1024).nullable().optional(),
  }),
);

export type SessionEvent = z.infer<typeof SessionEvent>;
