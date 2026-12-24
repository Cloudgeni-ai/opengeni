import { RunContext } from "@openai/agents";
import { allAgentCapabilities, type ResolvedAgentCapabilities } from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";
import { buildOpenGeniAgent, HUMAN_INPUT_TOOL_NAME } from "../../src/index";

type Options = NonNullable<Parameters<typeof buildOpenGeniAgent>[2]>;

/** An agent configuration with every capability but these. */
const agent = (overrides: Partial<ResolvedAgentCapabilities>): Pick<Options, "agentConfig"> => ({
  agentConfig: {
    version: 1,
    from: "all",
    capabilities: { ...allAgentCapabilities(), ...overrides },
    unavailable: [],
    identity: null,
    renderer: "opengeni",
    source: "request",
  },
});

/** Every shape in which a chat's model is sent the question tool. */
const VARIANTS: Record<string, Options> = {
  "a chat without an agent configuration": {},
  "every capability": agent({}),
  "Skills to read": agent({ skills: "read" }),
  "no secrets": agent({ secrets: false }),
  "no secrets or Skills": agent({ secrets: false, skills: false }),
  "a chat that can't have a parent": { ...agent({}), subSession: false },
  "a sub-session": { ...agent({}), subSession: true },
};

/** The question tool as sent to the model, by variant. */
export async function humanInputVariants(
  extra: Options = {},
): Promise<Record<string, { description: string; parameters: unknown; strict: unknown }>> {
  const sent: Awaited<ReturnType<typeof humanInputVariants>> = {};
  for (const [name, options] of Object.entries(VARIANTS)) {
    const built = buildOpenGeniAgent(testSettings({ sandboxBackend: "none" }), [], {
      ...options,
      ...extra,
      skillCatalog: [],
    });
    const tools = await built.getAllTools(new RunContext());
    const tool = tools.find((each) => each.name === HUMAN_INPUT_TOOL_NAME) as
      | { description: string; parameters: unknown; strict: unknown }
      | undefined;
    if (!tool) throw new Error(`request_human_input is not attached: ${name}`);
    sent[name] = {
      description: tool.description,
      parameters: tool.parameters,
      strict: tool.strict,
    };
  }
  return sent;
}
