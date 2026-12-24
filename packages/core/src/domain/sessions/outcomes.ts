import type { CreateSessionResponse } from "@opengeni/contracts";

export type CreateSessionOutcome = {
  session: CreateSessionResponse;
  /** The committed create/start effect represented by this request. */
  outcome: "created" | "repaired" | "replayed";
  /** Backward-compatible replay flag for existing entity-oriented callers. */
  replay: boolean;
  /** True when the request created/repaired start state or committed a new wake revision. */
  changed: boolean;
};

export type CreateSessionRequestOutcome = CreateSessionOutcome & {
  /** Billing telemetry is recorded after the committed session start. */
  usageRecording: "recorded" | "failed";
};
