import {
  AUTOMATIC_SESSION_TITLE_FALLBACK,
  type GoalSpec,
  type Session,
  type TurnInitiatorContext,
  normalizeAutomaticSessionTitle,
} from "@opengeni/contracts";

export type AgentChildSessionCreatePresentation = {
  /** Model-authored title candidate from the first-party `session_create` tool.
   * This is deliberately separate from the public REST request contract. */
  automaticTitleCandidate?: string | null;
};

const AGENT_CHILD_AUTOMATIC_TITLE_CONTEXT_KEY = "agentChildAutomaticTitle" as const;

/** @internal Exported for the keyed-create repair regression. */
export function freezeAgentChildAutomaticTitleInCreatorContext(
  context: TurnInitiatorContext | undefined,
  title: string | null | undefined,
): TurnInitiatorContext | undefined {
  return title ? { ...(context ?? {}), [AGENT_CHILD_AUTOMATIC_TITLE_CONTEXT_KEY]: title } : context;
}

/** @internal Keyed repair must use the committed winner, not the retry payload. */
export function initialAutomaticTitleForSessionStart(
  session: Pick<Session, "createdByContext">,
  requestedTitle: string | null | undefined,
): string | null {
  const frozenTitle = session.createdByContext[AGENT_CHILD_AUTOMATIC_TITLE_CONTEXT_KEY];
  return typeof frozenTitle === "string" ? frozenTitle : (requestedTitle ?? null);
}

export function automaticTitleForAgentChildCreate(
  presentation: AgentChildSessionCreatePresentation,
  goal: GoalSpec | null | undefined,
  initialMessage: string | null | undefined,
): string | null {
  for (const candidate of [presentation.automaticTitleCandidate, goal?.text, initialMessage]) {
    if (typeof candidate !== "string") continue;
    const normalized = normalizeAutomaticSessionTitle(candidate);
    if (normalized && normalized !== AUTOMATIC_SESSION_TITLE_FALLBACK) return normalized;
  }
  return null;
}
