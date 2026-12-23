// ── The agent-turn provided-session contract (@openai/agents-core) ──────────
// When the routing proxy resolves a selfhosted ACTIVE backend, the @openai/agents
// agent loop binds its filesystem/shell/skills capabilities to THIS session and
// calls a richer method set than the Channel-A structural surface: `createEditor`
// + `viewImage` (filesystem), `execCommand` + `supportsPty` (shell), `pathExists`
// + `listDir` + `materializeEntry` + `readFile` (skills). The session must present
// all of them or the turn crashes (e.g. "Filesystem sandbox sessions must provide
// createEditor()"). These run over the SAME NATS exec/fs primitives; the machine
// owns its filesystem so source materialization is a no-op.

/** The V4A-diff applier the SDK's apply_patch editor uses. The leaf cannot import
 *  `@openai/agents`'s `applyDiff` (the agent-loop root the leaf forbids), so the
 *  agent side (`packages/runtime/src/agent/capabilities.ts`, which DOES import that root)
 *  injects it via `setSelfhostedApplyDiff` at module load. Until injected,
 *  `createEditor()` surfaces a clear error rather than a silent wrong-edit. */
export type SelfhostedApplyDiff = (
  input: string,
  diff: string,
  mode?: "default" | "create",
) => string;

export let injectedApplyDiff: SelfhostedApplyDiff | undefined;

/** Register the SDK's `applyDiff` so `SelfhostedSession.createEditor()` can apply
 *  V4A diffs over the NATS fs ops. Called once by the runtime barrel. */
export function setSelfhostedApplyDiff(fn: SelfhostedApplyDiff): void {
  injectedApplyDiff = fn;
}
