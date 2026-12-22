import { z } from "zod";
import { defineSchema } from "../define-schema";

export const SessionTurnStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "queued",
    "running",
    "requires_action",
    "recovering",
    "waiting_capacity",
    "completed",
    "failed",
    "cancelled",
    "superseded",
    "withdrawn_for_edit",
  ]),
);

export type SessionTurnStatus = z.infer<typeof SessionTurnStatus>;

export const SessionTurnSource = /* @__PURE__ */ defineSchema(() =>
  z.enum(["user", "scheduled_task", "api", "goal", "system", "compaction"]),
);

export type SessionTurnSource = z.infer<typeof SessionTurnSource>;

export const SessionControlState = /* @__PURE__ */ defineSchema(() => z.enum(["active", "paused"]));

export type SessionControlState = z.infer<typeof SessionControlState>;

export const WorkspaceInferenceState = /* @__PURE__ */ defineSchema(() =>
  z.enum(["active", "paused"]),
);

export type WorkspaceInferenceState = z.infer<typeof WorkspaceInferenceState>;
