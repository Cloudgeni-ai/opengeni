import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

// Operator context controls (slash-command palette: /clear, /compact). These
// are session/operator actions, NOT a structured way to talk to the agent —
// the human↔agent channel stays plain chat. Both require `sessions:control`.

/**
 * Clear a session's conversation context. `confirm` must be the literal `true`
 * so an accidental/empty POST cannot wipe context — the destructive intent is
 * explicit on the wire, mirroring the client-side confirm affordance.
 */
export const ClearSessionContextRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    confirm: z.literal(true),
  }),
);

export type ClearSessionContextRequest = z.infer<typeof ClearSessionContextRequest>;

/**
 * What a `requires_action` pause stores as its run state. It holds no state: a
 * resume runs the open calls on `session_pending_tool_calls` beside the paired
 * history.
 */
export const OPEN_SUFFIX_RUN_STATE_BLOB = JSON.stringify({ $opengeniOpenSuffix: true });

/** Trigger conversation compaction now. No body fields today (forward-room). */
export const CompactSessionContextRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({}).strict(),
);

export type CompactSessionContextRequest = z.infer<typeof CompactSessionContextRequest>;

/** Outcome of a manual /compact trigger. */
export const CompactSessionContextResult = /* @__PURE__ */ defineSchema(() =>
  z.object({
    // pending: an active/paused session will compact at its next safe boundary.
    // completed: an idle compaction-only activity completed synchronously.
    // noop: there is no active history to compact.
    status: z.enum(["pending", "completed", "noop"]),
    message: primitives.string,
  }),
);

export type CompactSessionContextResult = z.infer<typeof CompactSessionContextResult>;
