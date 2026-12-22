import type { ClientModel } from "@opengeni/sdk";
import { createTextChoiceFetch, OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import type { ModelLevel } from "../../src/model-levels";

/** A runnable catalog model with low/medium/high effort and optional Ultrafast. */
export function levelModel(
  id: string,
  shortLabel: string,
  ultrafast: boolean,
  source = "codex",
): ClientModel {
  return {
    id,
    label: `${shortLabel} Model`,
    shortLabel,
    provider: source,
    providerLabel: source === "codex" ? "Codex" : source,
    source,
    api: "responses",
    capabilities: {
      reasoning: {
        upstream: "supported",
        runnable: true,
        efforts: ["low", "medium", "high"],
        defaultEffort: "medium",
        required: false,
      },
      functionCalling: { upstream: "supported", runnable: true },
      structuredOutput: { upstream: "supported", runnable: true },
      hostedTools: {
        webSearch: { upstream: "unsupported", runnable: false },
        xSearch: { upstream: "unsupported", runnable: false },
        codeExecution: { upstream: "unsupported", runnable: false },
      },
      inputModalities: ["text"],
      outputModalities: ["text"],
      transports: {
        sse: { upstream: "supported", runnable: true },
        responsesWebSocket: { upstream: "unsupported", runnable: false },
        realtimeAudio: { upstream: "unsupported", runnable: false },
      },
      latencyModes: [
        { id: "standard", upstream: "supported", runnable: true },
        ...(ultrafast
          ? [{ id: "ultrafast" as const, upstream: "supported" as const, runnable: true }]
          : []),
      ],
    },
  } as ClientModel;
}

/** Two levels over three models: only "Deep" can run Ultrafast. */
export const LEVEL_MODELS: ClientModel[] = [
  levelModel("codex/everyday", "Everyday", false),
  levelModel("codex/deep", "Deep", true),
  levelModel("codex/small", "Small", false),
];

export const LEVELS: ModelLevel[] = [
  { id: "standard", label: "Standard", model: "codex/everyday", effort: "high" },
  { id: "thorough", label: "Thorough", model: "codex/deep", effort: "high", ultrafast: true },
];

/** What both controls see after a public catalog has crossed the relay. */
export async function publicLevels(rushAvailable = true) {
  const baseUrl = "https://example.test/chat";
  const levels = LEVELS.map((level) => ({ ...level, model: level.id, effort: "low" as const }));
  const client = new OpenGeniBrowserClient({
    baseUrl,
    fetch: createTextChoiceFetch({
      baseUrl,
      speedChoices: [{ levelId: "thorough", choiceId: "rush", speed: "ultrafast" }],
      fetch: async () => Response.json({
        choices: [...levels, { id: "rush", label: "Rush" }].map(({id,label})=>({ id, label, available:id !== "rush" || rushAvailable })),
        defaultChoiceId: "standard",
      }),
    }),
  });
  const { models } = await client.getWorkspaceModelCatalog("11111111-1111-4111-8111-111111111111");
  return { levels, models };
}
