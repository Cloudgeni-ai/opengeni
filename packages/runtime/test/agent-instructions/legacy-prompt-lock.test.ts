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
    chars: 34226,
    sha256: "95b1e30bf0046fdebafea8b67318e9c9f37150400110e119c21dba229a788f9f",
    layers: "operational_contract,persona_and_core",
  },
  environment_and_rig: {
    chars: 35100,
    sha256: "1afcf13f934ea0971014958a8570507411dd2b1bbe51d83d1ec9b40410aba75b",
    layers: "operational_contract,persona_and_core",
  },
  custom_template_with_marker: {
    chars: 32816,
    sha256: "87abfb4e497686c43f0f2dcdc337fcfa1d2f9e3951283af792799fbae6cf708f",
    layers: "operational_contract,persona_and_core",
  },
  custom_template_without_marker: {
    chars: 32816,
    sha256: "87abfb4e497686c43f0f2dcdc337fcfa1d2f9e3951283af792799fbae6cf708f",
    layers: "operational_contract,persona_and_core",
  },
  extras_without_governance: {
    chars: 38666,
    sha256: "5755c6bf4239d5b42945e34fbad73b0afd03b44807f8da4b66074a426e987227",
    layers:
      "operational_contract,persona_and_core,codemode,code_search,git_bindings,workspace_memory,skill_catalog,session_instructions",
  },
  extras_with_governance: {
    chars: 37680,
    sha256: "dc2e0bff66e33bff34bdc106a2bd97efbf17fcebb54cd9eb595fdb5673a32093",
    layers:
      "operational_contract,persona_and_core,workspace_governance,session_instructions,codemode,code_search,workspace_memory",
  },
  selfhosted_with_bindings: {
    chars: 34226,
    sha256: "95b1e30bf0046fdebafea8b67318e9c9f37150400110e119c21dba229a788f9f",
    layers: "operational_contract,persona_and_core",
  },
  unattended: {
    chars: 34764,
    sha256: "74df8dc98f63b6f3730fe2860dc3bd50e37ebfdfb18ee9315a63076ae7db6530",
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
