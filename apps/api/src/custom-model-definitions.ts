import {
  customModelDefinitionProblems,
  ModelDefinitionSchema,
  type ModelProviderApi,
  type Settings,
} from "@opengeni/config";
import type { CustomModelDefinition } from "@opengeni/contracts";
import { HTTPException } from "hono/http-exception";

/** The wire API a custom model of this provider kind is served with. */
function customModelApi(providerKind: string): ModelProviderApi {
  if (providerKind === "anthropic" || providerKind === "claude_subscription")
    return "anthropic-messages";
  if (providerKind === "openai" || providerKind === "azure_openai") return "responses";
  return "chat";
}

/**
 * The definition to store for a custom model, checked as the model will
 * resolve it: on its compiled (or generic) definition, under the
 * deployment's definitions of the same model. Null clears it. A definition
 * the runtime could not use is refused with 422 and the reasons, never
 * stored to be skipped later.
 */
export function acceptedCustomModelDefinition(
  settings: Settings,
  model: {
    providerKind: string;
    upstreamModelId: string;
    kind?: "chat" | "embedding" | undefined;
  },
  definition: CustomModelDefinition | null,
): Record<string, unknown> | null {
  if (definition === null) return null;
  if (model.kind === "embedding")
    throw new HTTPException(422, {
      message: "Embedding models have no model definition; definitions apply to chat models.",
    });
  const parsed = ModelDefinitionSchema.safeParse(definition);
  if (!parsed.success)
    throw new HTTPException(422, {
      message: `Invalid model definition: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    });
  const problems = customModelDefinitionProblems(settings, {
    api: customModelApi(model.providerKind),
    upstreamModelId: model.upstreamModelId,
    definition: parsed.data,
  });
  if (problems.length > 0)
    throw new HTTPException(422, {
      message: `Invalid model definition: ${problems.join("; ")}`,
    });
  return Object.keys(parsed.data).length > 0 ? parsed.data : null;
}
