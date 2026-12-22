import { AGENT_INSTRUCTIONS_CORE_PLACEHOLDER } from "@opengeni/config";
import { type SessionGoalSnapshot, renderSessionGoalContext } from "@opengeni/contracts";
import {
  type RigInstructionsContext,
  UNATTENDED_SESSION_GUIDANCE,
  type WorkspaceEnvironmentContext,
  rigInstructions,
  workspaceEnvironmentInstructions,
} from "../agent-instructions";
import { KNOWLEDGE_GUIDANCE } from "../agent-instructions/modules/knowledge";
import { CODEMODE_PROGRAMMATIC_DIRECTIVE, GENESIS_TITLE_DIRECTIVE } from "./turn-directives";

/** @deprecated Persistent display metadata is no longer model-visible. */
export type PersistentSessionSettings = {
  titleIsSet: boolean;
};

/** Session-level facts the legacy CORE renders. Omitted keeps today's bytes. */
export type CoreInstructionsSession = {
  /** No person will see or answer a question until the task ends. */
  unattended?: boolean | undefined;
};

/**
 * The non-bypassable CORE of the agent instructions: the goal-loop ownership
 * line (which names the opengeni__goal_* tools and is what keeps a long-running
 * session driving itself) followed by the dynamic workspace-environment block.
 * Returned as ordered lines so the caller joins them with the rest of the
 * instructions by " ", exactly as the historical preamble did.
 *
 * This is the slice a white-labelled persona template must never be able to
 * drop: composeAgentInstructions() substitutes it at the persona template's
 * {{core}} marker, and appends it when the marker is absent.
 */
export function coreInstructions(
  workspaceEnvironment?: WorkspaceEnvironmentContext,
  rig?: RigInstructionsContext,
  session?: CoreInstructionsSession,
): string[] {
  return [
    "If the session has a goal, you own it: keep working until you call opengeni__goal_complete with concrete evidence or opengeni__goal_pause with a rationale; revise it with opengeni__goal_update; create one with opengeni__goal_set when given a long-running objective. Resume a paused goal with opengeni__goal_resume when the user asks you to continue, regardless of who paused it, or when the blocker you paused for has cleared. A question alone is not such a request: answer it and leave the goal paused.",
    "Goal completion records short ledger proof, not the user-facing deliverable. After goal_complete succeeds, finish the same turn with the requested answer, or a concise summary and retained artifact link. Never use evidence as the final reply. A later child result after completion is context to integrate, not a reason to stay silent or restart the completed goal.",
    ...KNOWLEDGE_GUIDANCE,
    ...(workspaceEnvironment ? workspaceEnvironmentInstructions(workspaceEnvironment) : []),
    // Rig doctrine (M3): data-conditional, inside the non-bypassable CORE so a
    // white-label persona template can never drop it. Absent for rig-less sessions.
    ...(rig ? rigInstructions(rig) : []),
    // Unattended sessions (frozen at create): inside the non-bypassable CORE
    // for the same reason. Absent for interactive sessions.
    ...(session?.unattended ? [UNATTENDED_SESSION_GUIDANCE] : []),
  ];
}

/**
 * Composes the final agent instructions from a (possibly white-labelled)
 * persona template and the non-bypassable CORE. The CORE is substituted at the
 * template's {{core}} marker; if the template omits the marker, the CORE is
 * appended after it instead (the non-bypassable fail-safe). The substitution
 * and the append both join by " ", so the DEFAULT_AGENT_INSTRUCTIONS template
 * with an empty environment reproduces the historical preamble byte-for-byte.
 */
export function composeAgentInstructions(
  template: string,
  workspaceEnvironment?: WorkspaceEnvironmentContext,
  rig?: RigInstructionsContext,
  session?: CoreInstructionsSession,
): string {
  const core = coreInstructions(workspaceEnvironment, rig, session).join(" ");
  if (template.includes(AGENT_INSTRUCTIONS_CORE_PLACEHOLDER)) {
    return template.split(AGENT_INSTRUCTIONS_CORE_PLACEHOLDER).join(core);
  }
  return core ? `${template} ${core}` : template;
}

/**
 * Appends the per-session persona instructions to the already-composed
 * (workspace + CORE) instructions, joined by " " — exactly the join used
 * throughout the persona composition. The session slice is intentionally LAST
 * (session-specific refinement of the workspace persona). An absent/blank value
 * is a no-op that returns the composed string byte-for-byte.
 */
export function appendSessionInstructions(composed: string, sessionInstructions?: string): string {
  const trimmed = sessionInstructions?.trim();
  return trimmed ? `${composed} ${trimmed}` : composed;
}

/** @deprecated Goal context now belongs on the accepted turn's durable input item. */
export function appendSessionGoal(composed: string, snapshot?: SessionGoalSnapshot): string {
  const context = renderSessionGoalContext(snapshot);
  return context ? `${composed} ${context}` : composed;
}

/** @deprecated Persistent display metadata must not alter system instructions. */
export function appendPersistentSessionSettings(
  composed: string,
  _settings?: PersistentSessionSettings,
): string {
  return composed;
}

/**
 * Historical prompt-composition compatibility helper. New Knowledge uses
 * retrieval tools; this slot preserves existing embedding/replay inputs only.
 * An absent/blank value returns the composed string byte-for-byte.
 */
export function appendWorkspaceMemory(composed: string, workspaceMemory?: string): string {
  const trimmed = workspaceMemory?.trim();
  return trimmed ? `${composed} ${trimmed}` : composed;
}

/**
 * Appends the generic programmatic-tool-calling (codemode) directive to the
 * composed workspace + CORE instructions, joined by " ". This is GENERIC
 * substrate prompting — the same text for every host, never per-host copy.
 *
 * Included ONLY when `codemodeAvailable` is true. Managed sandboxes derive that
 * from their token-file seed; Connected Machines assert it from the same minted
 * attempt authority while delivering the bearer in each exact child exec. A turn
 * with no minted token must not advertise a capability that is not there. Placed
 * before per-session instructions so host/session specificity still wins.
 */
export function appendCodemodeInstructions(composed: string, codemodeAvailable: boolean): string {
  return codemodeAvailable ? `${composed} ${CODEMODE_PROGRAMMATIC_DIRECTIVE}` : composed;
}

/**
 * Appends the one-shot missing-title directive, joined by " " and always LAST
 * so a white-label persona template or a per-session instruction can't drop it.
 * Retained for compatibility; live execution uses the request-local filter.
 */
export function appendGenesisTitleDirective(instructions: string, titleHint?: boolean): string {
  return titleHint ? `${instructions} ${GENESIS_TITLE_DIRECTIVE}` : instructions;
}
