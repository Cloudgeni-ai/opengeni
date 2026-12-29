import { describe, expect, test } from "bun:test";
import { allowedFirstPartyMcpToolsForSession } from "@opengeni/config";
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  allAgentCapabilities,
  resolveAgentToolFamilies,
  type FirstPartyMcpToolName,
  type Permission,
  type ResolvedAgentConfig,
} from "@opengeni/contracts";
import { inspectPersistentAgentInstructions, type BuildAgentOptions } from "@opengeni/runtime";
import { testSettings } from "@opengeni/testing/settings";
import { promptToolAvailabilityForTurn } from "../src/activities/agent-turn/prompt-tool-availability";
import { sessionTitleToolPlan } from "../src/activities/agent-turn/session-title";
import { linkedTurnFirstPartyPermissions } from "../src/activities/agent-turn/tool-environment/policy";

// Tool search on for every transport, so each can install the search router.
const settings = testSettings({
  sandboxBackend: "docker",
  lazyToolSearchEnabled: true,
  codexToolSearchEnabled: true,
});

const agentConfig: ResolvedAgentConfig = {
  version: 1,
  from: "all",
  capabilities: allAgentCapabilities(),
  unavailable: [],
  identity: null,
  renderer: "opengeni",
  source: "request",
};

const GOAL_AND_KNOWLEDGE_TOOLS = [
  "goal_set",
  "goal_update",
  "goal_progress",
  "goal_complete",
  "goal_pause",
  "goal_resume",
  "knowledge_search",
  "knowledge_prepare_save",
  "knowledge_get",
  "knowledge_browse",
  "knowledge_save",
  "knowledge_retain_file",
  "knowledge_retain_message",
  "knowledge_archive",
  "instruction_policy_save",
  "instruction_policy_get",
] as const satisfies readonly FirstPartyMcpToolName[];

/** The worker's selection: deployment ceiling, then capability gating, as in tool-environment. */
function selectionFor(stored: readonly FirstPartyMcpToolName[] | null): FirstPartyMcpToolName[] {
  return resolveAgentToolFamilies(agentConfig, { sandboxAttached: true }).firstPartyTools(
    allowedFirstPartyMcpToolsForSession(settings, stored),
  );
}

function instructions(options: Partial<BuildAgentOptions> = {}): string {
  return inspectPersistentAgentInstructions(settings, {
    agentConfig,
    codemodeAvailable: true,
    ...options,
  }).composed;
}

function promptFor(
  stored: readonly FirstPartyMcpToolName[] | null,
  permissions: readonly Permission[] | null,
  options: Partial<BuildAgentOptions> = {},
): string {
  const availability = promptToolAvailabilityForTurn({
    agentConfig,
    selectedFirstPartyMcpTools: selectionFor(stored),
    firstPartyPermissions: permissions,
  });
  return instructions({
    ...options,
    ...(availability ? { agentPromptToolAvailability: availability } : {}),
  });
}

describe("worker prompt tool availability", () => {
  test("a session without an agent configuration receives no availability view", () => {
    for (const config of [null, undefined]) {
      expect(
        promptToolAvailabilityForTurn({
          agentConfig: config,
          selectedFirstPartyMcpTools: [],
          firstPartyPermissions: [],
        }),
      ).toBeUndefined();
    }
  });

  test("the default selection and ceiling keep today's configured prompt bytes", () => {
    expect(promptFor(null, null)).toBe(instructions());
  });

  test("the session's frozen nesting depth reaches the view: exhausted hides spawning", () => {
    const view = (nestedAgentDepth: number, effectiveMaxNestedAgentDepth: number) =>
      promptToolAvailabilityForTurn({
        agentConfig,
        selectedFirstPartyMcpTools: selectionFor(null),
        firstPartyPermissions: null,
        nestedAgentDepth,
        effectiveMaxNestedAgentDepth,
      })!;
    const exhausted = view(2, 2);
    expect(exhausted.unavailable).toContain("session_create");
    expect(exhausted.childSessionsImpossible).toBe(true);
    const leaf = instructions({ agentPromptToolAvailability: exhausted });
    expect(leaf).not.toContain("Create a child worker only for a concrete, bounded subtask");
    expect(leaf).not.toContain("After spawning, keep each child id and event cursor.");
    const below = view(1, 2);
    expect(below.unavailable).not.toContain("session_create");
    expect(below).not.toHaveProperty("childSessionsImpossible");
    expect(instructions({ agentPromptToolAvailability: below })).toBe(instructions());
    // Learning Off adds refused tools without dropping the depth fact.
    const exhaustedLearningOff = promptToolAvailabilityForTurn({
      agentConfig,
      selectedFirstPartyMcpTools: selectionFor(null),
      firstPartyPermissions: null,
      nestedAgentDepth: 2,
      effectiveMaxNestedAgentDepth: 2,
      learning: { knowledge: "off", instructions: "off", skills: "off" },
    })!;
    expect(exhaustedLearningOff.childSessionsImpossible).toBe(true);
    expect(exhaustedLearningOff.unavailable).toContain("session_create");
    expect(exhaustedLearningOff.unavailable).toContain("knowledge_save");
  });

  test("learning Off omits only that category's authoring clauses; other modes change nothing", () => {
    const withLearning = (
      learning: Parameters<typeof promptToolAvailabilityForTurn>[0]["learning"],
    ) => {
      const availability = promptToolAvailabilityForTurn({
        agentConfig,
        selectedFirstPartyMcpTools: selectionFor(null),
        firstPartyPermissions: null,
        learning,
      })!;
      return instructions({ agentPromptToolAvailability: availability });
    };
    const baseline = instructions();
    for (const mode of ["automatic", "review_first"] as const)
      expect(withLearning({ knowledge: mode, instructions: mode, skills: mode })).toBe(baseline);
    expect(withLearning(undefined)).toBe(baseline);

    const knowledgeOff = withLearning({
      knowledge: "off",
      instructions: "automatic",
      skills: "automatic",
    });
    for (const tool of ["knowledge_save", "knowledge_prepare_save", "knowledge_retain_message"])
      expect(knowledgeOff).not.toContain(tool);
    // Retrieval, grounding, the learning-mode rule and instruction changes stay.
    expect(knowledgeOff).toContain(
      "Use knowledge_search and knowledge_get before answering about this workspace",
    );
    expect(knowledgeOff).toContain("Follow the accepted learning modes and scope:");
    expect(knowledgeOff).toContain("instruction_policy_save");
    expect(knowledgeOff).toContain("task_note_save");
    expect(knowledgeOff.length).toBeLessThan(baseline.length);

    const allOff = withLearning({ knowledge: "off", instructions: "off", skills: "off" });
    expect(allOff).not.toContain("instruction_policy_save");
    expect(allOff).not.toContain("knowledge_save");
    expect(allOff).not.toContain("skill_save");
    expect(allOff).toContain("# Knowledge and durable storage");
    // Skills learning Off does not disable installed Skills: reading guidance stays.
    expect(allOff).toContain("# Using skills");

    // With Skills and Instructions learning Off, a personal preference is
    // reported as not saved instead of widened into a workspace rule.
    expect(allOff).toContain("standing preference; report it as not saved.");
    // A personal preference is a personal instruction: the Instructions
    // learning mode decides it, not Skills learning.
    const skillsOff = withLearning({
      knowledge: "automatic",
      instructions: "automatic",
      skills: "off",
    });
    expect(skillsOff).not.toContain("skill_save");
    expect(skillsOff).toContain(
      'save it in the same turn with instruction_policy_save, target "personal" for the person\'s own preference, without asking first',
    );
    expect(skillsOff).toContain("knowledge_save");
    // Instructions learning Off refuses personal preferences outright; they
    // never fall back to a Skill.
    const instructionsOff = withLearning({
      knowledge: "automatic",
      instructions: "off",
      skills: "automatic",
    });
    expect(instructionsOff).toContain("standing preference; report it as not saved.");
    expect(instructionsOff).not.toContain("standing preference: save it in the same turn");
  });

  test("a selection excluding goal and Knowledge functions stops naming them", () => {
    const stored = DEFAULT_FIRST_PARTY_MCP_TOOLS.filter(
      (tool) => !(GOAL_AND_KNOWLEDGE_TOOLS as readonly string[]).includes(tool),
    );
    const unknown = instructions();
    const narrowed = promptFor(stored, null);
    expect(unknown).toContain("opengeni__goal_complete");
    expect(unknown).toContain("knowledge_save");
    for (const tool of GOAL_AND_KNOWLEDGE_TOOLS) expect(narrowed).not.toContain(tool);
    // Capabilities stay on: the general goal and learning obligations remain.
    expect(narrowed).toContain("# Goals");
    expect(narrowed).toContain("If the session has a goal, you own it");
    expect(narrowed).toContain("# Knowledge and durable storage");
    expect(narrowed).toContain("Follow the accepted learning modes and scope:");
  });

  test("a permission ceiling without goals:manage or documents:search stops naming their tools", () => {
    const ceiling = DEFAULT_FIRST_PARTY_MCP_PERMISSIONS.filter(
      (permission) => permission !== "goals:manage" && permission !== "documents:search",
    );
    const narrowed = promptFor(null, ceiling);
    for (const tool of GOAL_AND_KNOWLEDGE_TOOLS) expect(narrowed).not.toContain(tool);
    // Tools under other permissions keep their guidance.
    expect(narrowed).toContain("task_note_save");
    expect(narrowed).toContain("`wait_for_input`");
  });

  test("a partial Knowledge family keeps only the admitted tools", () => {
    const stored = DEFAULT_FIRST_PARTY_MCP_TOOLS.filter(
      (tool) => tool !== "knowledge_save" && tool !== "knowledge_prepare_save",
    );
    const narrowed = promptFor(stored, null);
    expect(narrowed).toContain(
      "Use knowledge_search and knowledge_get before answering about this workspace",
    );
    expect(narrowed).not.toContain("knowledge_save");
    expect(narrowed).not.toContain("knowledge_prepare_save");
  });

  test("child narrowing removes only the child's omitted tools", () => {
    const parentStored = [...DEFAULT_FIRST_PARTY_MCP_TOOLS];
    // A non-delegating leaf without Knowledge writes, created from that parent.
    const childStored = parentStored.filter(
      (tool) => tool !== "session_create" && tool !== "knowledge_save",
    );
    const parent = promptFor(parentStored, null);
    const child = promptFor(childStored, null);
    expect(parent).toBe(instructions());
    expect(parent).toContain("knowledge_save");
    expect(child).not.toContain("knowledge_save");
    expect(child).toContain("knowledge_search");
    // A linked turn narrows the child's ceiling further through the same helper.
    const linked = linkedTurnFirstPartyPermissions(null, {
      permissions: DEFAULT_FIRST_PARTY_MCP_PERMISSIONS.filter(
        (permission) => permission !== "goals:manage",
      ),
    });
    const linkedChild = promptFor(childStored, linked);
    expect(linkedChild).not.toContain("opengeni__goal_");
    expect(linkedChild).not.toContain("knowledge_save");
  });

  test("generic and Codex-native transports render the same frozen view", () => {
    const stored = DEFAULT_FIRST_PARTY_MCP_TOOLS.filter((tool) => tool !== "goal_set");
    const generic = promptFor(stored, null, { lazyToolTransport: "generic_dispatch" });
    const codex = promptFor(stored, null, { lazyToolTransport: "codex_native" });
    const openai = promptFor(stored, null, { lazyToolTransport: "openai_native" });
    expect(codex).toBe(generic);
    expect(openai).toBe(generic);
    expect(generic).not.toContain("opengeni__goal_set");
    // Deferred tools are not absent: discovery guidance remains on every transport.
    expect(codex).toContain("## Tool discovery");
    expect(codex).toContain("opengeni__goal_complete");
  });

  test("recovery and later turns with the same selection keep an identical prefix", () => {
    const stored = DEFAULT_FIRST_PARTY_MCP_TOOLS.filter((tool) => tool !== "session_events");
    const first = promptFor(stored, null, { sessionInstructions: "turn 1" });
    const recovered = promptFor([...stored].reverse(), null, { sessionInstructions: "turn 2" });
    const contract = (text: string) => text.slice(0, text.indexOf("# Session instructions"));
    expect(contract(recovered)).toBe(contract(first));
  });

  test("a linked turn's narrower ceiling changes the contract only while that authority differs", () => {
    // Linked authority is a per-turn snapshot, so a session mixing linked and
    // unlinked turns renders different contracts. That is expected: the real
    // first-party permissions differ on those turns too.
    const contract = (text: string) => text.slice(0, text.indexOf("# Session instructions"));
    const linkedAuthority = {
      permissions: DEFAULT_FIRST_PARTY_MCP_PERMISSIONS.filter(
        (permission) => permission !== "goals:manage",
      ),
    };
    const unlinked = promptFor(null, linkedTurnFirstPartyPermissions(null, null), {
      sessionInstructions: "turn 1",
    });
    const linked = promptFor(null, linkedTurnFirstPartyPermissions(null, linkedAuthority), {
      sessionInstructions: "turn 2",
    });
    const linkedAgain = promptFor(null, linkedTurnFirstPartyPermissions(null, linkedAuthority), {
      sessionInstructions: "turn 3",
    });
    expect(contract(linked)).not.toBe(contract(unlinked));
    expect(contract(linkedAgain)).toBe(contract(linked));
  });

  test("the delegated token's first-party tools are never proven absent by the selection", () => {
    // The worker signs titleToolPlan.remoteFirstPartyMcpTools into the
    // delegated token; the prompt view derives from the selection it filters.
    // A `workspace:admin` ceiling admits every registration, isolating
    // selection-based absence (ceiling-based absence mirrors API admission).
    const stores: (readonly FirstPartyMcpToolName[] | null)[] = [
      null,
      [...DEFAULT_FIRST_PARTY_MCP_TOOLS],
      DEFAULT_FIRST_PARTY_MCP_TOOLS.filter((tool) => tool !== "set_session_title"),
      DEFAULT_FIRST_PARTY_MCP_TOOLS.filter(
        (tool) => !(GOAL_AND_KNOWLEDGE_TOOLS as readonly string[]).includes(tool),
      ),
    ];
    for (const stored of stores) {
      const selected = selectionFor(stored);
      const availability = promptToolAvailabilityForTurn({
        agentConfig,
        selectedFirstPartyMcpTools: selected,
        firstPartyPermissions: ["workspace:admin"],
      });
      for (const shouldRequestTitle of [false, true]) {
        for (const parallelGenerationAvailable of [false, true]) {
          const plan = sessionTitleToolPlan({
            tools: [],
            agentConfig,
            selectedFirstPartyMcpTools: selected,
            shouldRequestTitle,
            parallelGenerationAvailable,
            routeAllowsTitleRequests: true,
          });
          expect(plan.remoteFirstPartyMcpTools.filter((tool) => !selected.includes(tool))).toEqual(
            [],
          );
          expect(
            plan.remoteFirstPartyMcpTools.filter((tool) =>
              availability?.unavailable.includes(tool),
            ),
          ).toEqual([]);
        }
      }
    }
  });
});
