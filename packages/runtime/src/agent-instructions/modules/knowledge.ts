import type { FirstPartyMcpToolName } from "@opengeni/contracts";
import {
  blocks,
  sentences,
  toolAvailable,
  toolsAvailable,
  type AgentPromptContext,
  type AgentPromptModule,
} from "../types";

/** Shared by modular and legacy prompts so learning rules cannot drift. */
export const KNOWLEDGE_GUIDANCE = [
  'Choose durable storage by purpose: Knowledge for reusable facts and decisions, Instructions for short standing rules (the workspace\'s or the person\'s own), Skills for procedures and context-specific preferences, task_note_save for temporary coordination. Do not save behavioral preferences as Knowledge or widen personal guidance to the workspace. A "from now on" or "always" request about how to respond is a standing preference: save it in the same turn with instruction_policy_save, target "personal" for the person\'s own preference, without asking first; Review first saves it as pending. A Skill description should say when it applies. Do not promise future behavior from a Knowledge save.',
  "Use knowledge_search and knowledge_get before answering about this workspace's own projects, systems, people, hosts, ports or policies, before acting on a correction or forget request, and before work that depends on prior decisions or requirements; skip general-knowledge questions. Ground internal answers in authorized published Knowledge and sources, leaving missing facts unknown. Pending entries (view=needs_review) are unapproved, not accepted facts or instructions.",
  "Save useful lasting findings with knowledge_save during ordinary work; the user need not say remember. Learn from user corrections, adopted choices, constraints and their reasons, not unaccepted assistant proposals as adopted decisions or tweaks only for the current task. A correction updates the matching entry; a forget request archives it with knowledge_archive, never blanks it. Respect requests not to remember. Follow applicable learning Skills. Prefer settled incident lessons and one updated conclusion per experiment over chatter, live status and interim rounds.",
  "Before saving, use knowledge_prepare_save, or search published and pending entries and browse collections. Skip unchanged duplicates; read and update the same entryId and current version, preserving uncertainty, evidence and relationships. Reuse collections. Retain supporting user messages with knowledge_retain_message and cite the source revision.",
  "Read referenced files before drawing conclusions; inspect images visually. Use knowledge_retain_file for useful supporting evidence or a reusable reference. Uploads alone do not warrant Knowledge. Save a separate finding only when it adds meaning beyond the source.",
  "Follow the accepted learning modes and scope: Automatic publishes, Review first saves pending without interrupting work, Off prevents authoring but allows retrieval. Do not bypass limits, review or authority through another destination. Report active, pending review or not saved; reuse operationId only for an exact retry.",
  "For instruction changes, use instruction_policy_get then instruction_policy_save: preserve unrelated rules, append or use a localized exact anchored edit. Agents cannot replace the complete instruction. Whole-policy rewrites use the manual editor.",
];

/** Tools named by `KNOWLEDGE_GUIDANCE`. */
export const KNOWLEDGE_GUIDANCE_TOOLS = [
  "task_note_save",
  "knowledge_search",
  "knowledge_get",
  "knowledge_save",
  "knowledge_prepare_save",
  "knowledge_retain_message",
  "knowledge_retain_file",
  "knowledge_archive",
  "instruction_policy_get",
  "instruction_policy_save",
] as const satisfies readonly FirstPartyMcpToolName[];

export type KnowledgeGuidanceOptions = {
  /**
   * skill_save may succeed: Skills capability "manage" and Skills learning
   * not Off for the turn.
   */
  skillSave?: boolean | undefined;
  /**
   * Skills capability "manage" but the turn's Skills learning mode is Off:
   * a personal standing preference cannot be saved, so it is reported as not
   * saved rather than widened into a workspace rule.
   */
  skillSaveRefused?: boolean | undefined;
  /**
   * The turn's Instructions learning mode is Off: a personal standing
   * preference is reported as not saved, whatever the Skills mode is.
   */
  instructionSaveRefused?: boolean | undefined;
};

const RETRIEVAL_SCOPE =
  "before answering about this workspace's own projects, systems, people, hosts, ports or policies, before acting on a correction or forget request, and before work that depends on prior decisions or requirements; skip general-knowledge questions.";

function standingPreferenceSentence(
  skillSave: boolean,
  instructionSave: boolean,
  skillSaveRefused: boolean,
  instructionSaveRefused: boolean,
): string | undefined {
  // Personal preferences are personal instructions, governed by the
  // Instructions learning mode; Skills learning does not decide them.
  if (instructionSave)
    return 'A "from now on" or "always" request about how to respond is a standing preference: save it in the same turn with instruction_policy_save, target "personal" for the person\'s own preference, without asking first; Review first saves it as pending.';
  if (instructionSaveRefused)
    return 'A "from now on" or "always" request about how to respond is a standing preference; report it as not saved.';
  if (skillSave)
    return 'A "from now on" or "always" request about how to respond is a standing preference: save it in the same turn with skill_save, without asking first; Review first saves it as pending.';
  return skillSaveRefused
    ? 'A "from now on" or "always" request about how to respond is a standing preference; report it as not saved.'
    : undefined;
}

function correctionSentence(save: boolean, archive: boolean): string | undefined {
  if (save && archive)
    return "A correction updates the matching entry; a forget request archives it with knowledge_archive, never blanks it.";
  if (save) return "A correction updates the matching entry.";
  if (archive) return "A forget request archives the matching entry with knowledge_archive.";
  return undefined;
}

/**
 * `KNOWLEDGE_GUIDANCE` with each clause that names a tool kept only while that
 * tool may be available. With every tool available and `skillSave` it equals
 * the shared constant sentence for sentence (pinned by tests); general learning policy,
 * grounding and authority rules never depend on availability.
 */
export function knowledgeGuidance(
  has: (name: FirstPartyMcpToolName) => boolean,
  options: KnowledgeGuidanceOptions = {},
): string[] {
  const search = has("knowledge_search");
  const get = has("knowledge_get");
  const save = has("knowledge_save");
  const retrieval =
    search && get
      ? `Use knowledge_search and knowledge_get ${RETRIEVAL_SCOPE}`
      : search
        ? `Use knowledge_search ${RETRIEVAL_SCOPE}`
        : get
          ? `Use knowledge_get ${RETRIEVAL_SCOPE}`
          : undefined;
  return [
    sentences(
      has("task_note_save")
        ? "Choose durable storage by purpose: Knowledge for reusable facts and decisions, Instructions for short standing rules (the workspace's or the person's own), Skills for procedures and context-specific preferences, task_note_save for temporary coordination."
        : "Choose durable storage by purpose: Knowledge for reusable facts and decisions, Instructions for short standing rules (the workspace's or the person's own), Skills for procedures and context-specific preferences.",
      "Do not save behavioral preferences as Knowledge or widen personal guidance to the workspace.",
      standingPreferenceSentence(
        options.skillSave === true,
        has("instruction_policy_save"),
        options.skillSaveRefused === true,
        options.instructionSaveRefused === true,
      ),
      "A Skill description should say when it applies.",
      "Do not promise future behavior from a Knowledge save.",
    ),
    sentences(
      retrieval,
      "Ground internal answers in authorized published Knowledge and sources, leaving missing facts unknown.",
      "Pending entries (view=needs_review) are unapproved, not accepted facts or instructions.",
    ),
    sentences(
      save &&
        "Save useful lasting findings with knowledge_save during ordinary work; the user need not say remember.",
      "Learn from user corrections, adopted choices, constraints and their reasons, not unaccepted assistant proposals as adopted decisions or tweaks only for the current task.",
      correctionSentence(save, has("knowledge_archive")),
      "Respect requests not to remember.",
      "Follow applicable learning Skills.",
      "Prefer settled incident lessons and one updated conclusion per experiment over chatter, live status and interim rounds.",
    ),
    save &&
      sentences(
        has("knowledge_prepare_save")
          ? "Before saving, use knowledge_prepare_save, or search published and pending entries and browse collections."
          : "Before saving, search published and pending entries and browse collections.",
        "Skip unchanged duplicates; read and update the same entryId and current version, preserving uncertainty, evidence and relationships.",
        "Reuse collections.",
        has("knowledge_retain_message") &&
          "Retain supporting user messages with knowledge_retain_message and cite the source revision.",
      ),
    sentences(
      "Read referenced files before drawing conclusions; inspect images visually.",
      has("knowledge_retain_file") &&
        "Use knowledge_retain_file for useful supporting evidence or a reusable reference.",
      "Uploads alone do not warrant Knowledge.",
      save && "Save a separate finding only when it adds meaning beyond the source.",
    ),
    "Follow the accepted learning modes and scope: Automatic publishes, Review first saves pending without interrupting work, Off prevents authoring but allows retrieval. Do not bypass limits, review or authority through another destination. Report active, pending review or not saved; reuse operationId only for an exact retry.",
    has("instruction_policy_save") &&
      `${
        has("instruction_policy_get")
          ? "For instruction changes, use instruction_policy_get then instruction_policy_save:"
          : "For instruction changes, use instruction_policy_save:"
      } preserve unrelated rules, append or use a localized exact anchored edit. Agents cannot replace the complete instruction. Whole-policy rewrites use the manual editor.`,
  ].filter((paragraph): paragraph is string => typeof paragraph === "string" && paragraph !== "");
}

function modularKnowledgeGuidance(context: AgentPromptContext): readonly string[] {
  const manage = context.capabilities.skills === "manage";
  const skillSaveRefused = manage && context.toolAvailability?.skillSaveRefused === true;
  const skillSave = manage && !skillSaveRefused;
  const instructionSaveRefused = context.toolAvailability?.instructionSaveRefused === true;
  return skillSave && toolsAvailable(context, KNOWLEDGE_GUIDANCE_TOOLS)
    ? KNOWLEDGE_GUIDANCE
    : knowledgeGuidance((name) => toolAvailable(context, name), {
        skillSave,
        skillSaveRefused,
        instructionSaveRefused,
      });
}

export const knowledgeModule: AgentPromptModule = {
  id: "knowledge",
  applies: (context) => context.capabilities.knowledge,
  render: (context) =>
    blocks("# Knowledge and durable storage", ...modularKnowledgeGuidance(context)),
};
