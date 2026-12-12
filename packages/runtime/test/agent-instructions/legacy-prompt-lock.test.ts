import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { FIRST_PARTY_MCP_TOOL_NAMES } from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";
import { inspectPersistentAgentInstructions } from "../../src/index";
import { LEGACY_PROMPT_CASES } from "./legacy-cases";

/**
 * D19/AC1: a session without an agent configuration keeps byte-identical
 * system instructions. These digests track the reviewed upstream legacy
 * composition, including goal-completion, child-answer delivery and durable
 * Codemode approval guidance and the secrets overhaul's removal of the retired
 * variable_set_list / variableSetIds wording, and proceeding past blocked
 * routine, reversible steps, the Skill index reading Skills by name, and
 * answering privacy questions from `privacy_facts`, and the shorter Codemode
 * directive and its background-process credential lifetime, and the search
 * rule that no longer assumes `rg`, and the wait rules
 * that the `wait_for_input` description now states once, and the delegation
 * follow-up naming `session_queue_message`, and calling Sites apps, and saving
 * a person's lasting preferences to their personal instructions; `unattended` pins the
 * unattended-session CORE paragraph, which no other case carries. Reviewed
 * instruction changes update their locks; Modular composition must never
 * change legacy bytes as a side effect. The Knowledge retrieval guidance
 * locks record the bytes production already sent before its setting was
 * retired.
 */
const LOCKED: Record<string, { chars: number; sha256: string; layers: string }> = {
  default: {
    chars: 34519,
    sha256: "f15207ea89fc7cf6dbc76c4c7f427ab355b3a79c3a691fbdc2824fb9e36b1c22",
    layers: "operational_contract,persona_and_core",
  },
  environment_and_rig: {
    chars: 35393,
    sha256: "a9f4470cd1056bcb5aa3fe3867695e15c4ecd1e7c6d61445764c2ca20d113541",
    layers: "operational_contract,persona_and_core",
  },
  custom_template_with_marker: {
    chars: 33109,
    sha256: "117704af0744d41e39c21dcdd8af85259f20e0a08ddac1cd14140b27d0991d2d",
    layers: "operational_contract,persona_and_core",
  },
  custom_template_without_marker: {
    chars: 33109,
    sha256: "117704af0744d41e39c21dcdd8af85259f20e0a08ddac1cd14140b27d0991d2d",
    layers: "operational_contract,persona_and_core",
  },
  extras_without_governance: {
    chars: 38959,
    sha256: "c13519a945b34ca78f8b8439bc22cdcf63a18768d1a14313ce72330d4837fc91",
    layers:
      "operational_contract,persona_and_core,codemode,code_search,git_bindings,workspace_memory,skill_catalog,session_instructions",
  },
  extras_with_governance: {
    chars: 37973,
    sha256: "37ffbd53f0bb0d70b63915ca1749afab877cf78bfc2f80cacea20929587d685b",
    layers:
      "operational_contract,persona_and_core,workspace_governance,session_instructions,codemode,code_search,workspace_memory",
  },
  selfhosted_with_bindings: {
    chars: 34519,
    sha256: "f15207ea89fc7cf6dbc76c4c7f427ab355b3a79c3a691fbdc2824fb9e36b1c22",
    layers: "operational_contract,persona_and_core",
  },
  unattended: {
    chars: 35057,
    sha256: "247ee6aa47464a30c65b16d5d921710ee5d70b9d0c29be0f3efc3a794afc87d7",
    layers: "operational_contract,persona_and_core",
  },
};

describe("legacy prompt bytes (null agent configuration)", () => {
  const settings = testSettings();
  for (const [name, options] of Object.entries(LEGACY_PROMPT_CASES)) {
    for (const agentConfig of [undefined, null] as const) {
      test(`${name} (${agentConfig === undefined ? "omitted" : "null"} config)`, () => {
        const inspection = inspectPersistentAgentInstructions(settings, {
          ...options,
          ...(agentConfig === null ? { agentConfig } : {}),
        });
        const locked = LOCKED[name]!;
        expect(inspection.composed.length).toBe(locked.chars);
        expect(createHash("sha256").update(inspection.composed).digest("hex")).toBe(locked.sha256);
        expect(inspection.layers.map((layer) => layer.id).join(",")).toBe(locked.layers);
      });
    }
  }

  // Tool availability is a modular-only rendering input: even a view proving
  // every first-party tool absent leaves the legacy bytes untouched.
  for (const [name, options] of Object.entries(LEGACY_PROMPT_CASES)) {
    test(`${name} ignores tool availability`, () => {
      const inspection = inspectPersistentAgentInstructions(settings, {
        ...options,
        agentPromptToolAvailability: { unavailable: [...FIRST_PARTY_MCP_TOOL_NAMES] },
      });
      const locked = LOCKED[name]!;
      expect(inspection.composed.length).toBe(locked.chars);
      expect(createHash("sha256").update(inspection.composed).digest("hex")).toBe(locked.sha256);
      expect(inspection.layers.map((layer) => layer.id).join(",")).toBe(locked.layers);
    });
  }
});
