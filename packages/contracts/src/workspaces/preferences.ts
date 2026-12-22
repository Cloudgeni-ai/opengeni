import { z } from "zod";
import { defineSchema } from "../define-schema";

/** Per-session / workspace Codex compaction strategy. */
export const CodexCompactionMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["remote_v2", "portable"]),
);

export type CodexCompactionMode = z.infer<typeof CodexCompactionMode>;

/**
 * @deprecated No longer has any effect: chats always keep every earlier
 * turn's tool output. Still accepted so existing callers keep working.
 */
export const EarlierTurnToolOutputMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["keep", "clear"]),
);

export type EarlierTurnToolOutputMode = z.infer<typeof EarlierTurnToolOutputMode>;

// Memory V1's standing prompt block is retired, but the enum deliberately still
// ACCEPTS `legacy_standing`. `.passthrough()` only preserves unknown keys - it
// does not rescue a known key holding a value the enum rejects - so collapsing
// this to one value would fail the whole settings parse for any workspace that
// opted in. Every resolver here is "parse the bag, fall back on failure", so
// that single rejection would silently revert memoryEnabled,
// agentHumanInputEnabled, codexCompactionDefault, voiceInput and Slack summon
// to their defaults. The value is accepted and then ignored: see
// resolveWorkspaceMemoryPromptMode.
export const WorkspaceMemoryPromptMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["legacy_standing", "retrieval_only"]),
);

export type WorkspaceMemoryPromptMode = z.infer<typeof WorkspaceMemoryPromptMode>;

/**
 * What an already-accepted turn recorded. Snapshots and receipts are immutable,
 * so turns accepted before the standing block was retired still read back
 * `legacy_standing`. That is a fact about history, not a mode anyone can pick -
 * keep the two apart so retiring the setting never rewrites the record.
 */
export const HistoricalMemoryPromptMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["legacy_standing", "retrieval_only"]),
);

export type HistoricalMemoryPromptMode = z.infer<typeof HistoricalMemoryPromptMode>;

/**
 * What an ordinary Send does while the agent is working. `queue` runs the
 * message after the current turn; `steer` has the agent read it at its next
 * model step, after the current step's tool calls finish.
 */
export const WorkspaceBusySend = /* @__PURE__ */ defineSchema(() => z.enum(["queue", "steer"]));

export type WorkspaceBusySend = z.infer<typeof WorkspaceBusySend>;
