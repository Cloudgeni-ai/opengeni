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
 * follow-up naming `session_queue_message`, and calling Sites apps; `unattended` pins the
 * unattended-session CORE paragraph, which no other case carries. Reviewed
 * instruction changes update their locks; Modular composition must never
 * change legacy bytes as a side effect. The Knowledge retrieval guidance
 * locks record the bytes production already sent before its setting was
 * retired.
 */
const LOCKED: Record<string, { chars: number; sha256: string; layers: string }> = {
  default: {
    chars: 34168,
    sha256: "c93e78eefc91f579b971769ee8adf09de6c8f416dc9e1f3da5be59cb5d84cedc",
    layers: "operational_contract,persona_and_core",
  },
  environment_and_rig: {
    chars: 35042,
    sha256: "6f89a411b90aabb62af76c998887bf3a082c4afe22ec5665a70a1efab13c50e2",
    layers: "operational_contract,persona_and_core",
  },
  custom_template_with_marker: {
    chars: 32758,
    sha256: "f125a73f61e54d7f687863b73b5eef4597969427c217cf5c71a3f8aaaa9d2e6d",
    layers: "operational_contract,persona_and_core",
  },
  custom_template_without_marker: {
    chars: 32758,
    sha256: "f125a73f61e54d7f687863b73b5eef4597969427c217cf5c71a3f8aaaa9d2e6d",
    layers: "operational_contract,persona_and_core",
  },
  extras_without_governance: {
    chars: 38608,
    sha256: "fe74ec78ca4dd93bde4b1284ad743f1e7baf90e3d9bb8aec67266b98c7c85a63",
    layers:
      "operational_contract,persona_and_core,codemode,code_search,git_bindings,workspace_memory,skill_catalog,session_instructions",
  },
  extras_with_governance: {
    chars: 37622,
    sha256: "2538a8a7bcc064bacf71519648b0f86143c3b1d8bb2405d446fb3ff768fc8015",
    layers:
      "operational_contract,persona_and_core,workspace_governance,session_instructions,codemode,code_search,workspace_memory",
  },
  selfhosted_with_bindings: {
    chars: 34168,
    sha256: "c93e78eefc91f579b971769ee8adf09de6c8f416dc9e1f3da5be59cb5d84cedc",
    layers: "operational_contract,persona_and_core",
  },
  unattended: {
    chars: 34706,
    sha256: "c515f7600036d4af2eae72410b8166e6964391d1722b5a6e4423bc0782b67888",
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
