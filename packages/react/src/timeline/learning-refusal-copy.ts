import type { LearningRefusal } from "@opengeni/sdk/learning-refusal";
import type { OpenGeniText } from "../messages/runtime";

/**
 * A refusal the timeline tells the person about. Not permitted is left out:
 * nothing the person can do there would let the change through, so only the
 * agent hears of it and mentions it when the person asked for the change.
 */
export type ShownLearningRefusal = LearningRefusal & {
  reason: Exclude<LearningRefusal["reason"], "not_permitted">;
};

export function isShownLearningRefusal(refusal: LearningRefusal): refusal is ShownLearningRefusal {
  return refusal.reason !== "not_permitted";
}

/**
 * Where the notice links. Only Agent learning settings today; the other kinds
 * stay for hosts that already handle them.
 */
export type LearningRefusalPlace =
  | { kind: "skill"; skillId: string }
  | { kind: "skills" }
  | { kind: "instructions" }
  | { kind: "knowledge" }
  | { kind: "learning-settings" };

export function learningRefusalTitle(t: OpenGeniText, refusal: ShownLearningRefusal): string {
  return refusal.destination === "skill"
    ? t("timeline.learningRefusal.notSavedToSkills")
    : refusal.destination === "instruction"
      ? t("timeline.learningRefusal.notSavedToWorkspaceInstructions")
      : t("timeline.learningRefusal.notSavedToKnowledge");
}

/** Why it was not saved and what would make it work, in plain words. */
export function learningRefusalBody(t: OpenGeniText, refusal: ShownLearningRefusal): string {
  if (refusal.reason === "site_agent") return t("timeline.learningRefusal.siteAgent");
  switch (refusal.destination) {
    case "skill":
      return t("timeline.learningRefusal.skillLearningOff");
    case "instruction":
      return t("timeline.learningRefusal.instructionLearningOff");
    case "knowledge":
      return t("timeline.learningRefusal.knowledgeLearningOff");
  }
}

/** The canonical plain-text sentence for consumers without the structured row. */
export function learningRefusalText(t: OpenGeniText, refusal: ShownLearningRefusal): string {
  return `${learningRefusalTitle(t, refusal)}. ${learningRefusalBody(t, refusal)}`;
}

/** The one place the row links to, or null when no person can act on it. */
export function learningRefusalPlace(refusal: ShownLearningRefusal): LearningRefusalPlace | null {
  return refusal.reason === "learning_off" ? { kind: "learning-settings" } : null;
}
