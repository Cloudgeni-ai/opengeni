import type { Settings } from "../settings/schema";
import { withClaudeConnectionCatalog } from "./claude-connections";
import { configuredModels, deriveConfiguredModels } from "./configured-models";
import { collectingLiveDefinitionProblems, configuredModelDefinitions } from "./live-definitions";
import {
  CLAUDE_MODEL_DEFINITION_KEY_PREFIX,
  type ModelDefinition,
  ModelDefinitionSchema,
} from "./model-definitions";
import {
  withOrganizationDirectCatalogProvider,
  withOrganizationGatewayCatalogProvider,
  withOrganizationOpenRouterCatalogProvider,
} from "./organization-providers";
import {
  withOrganizationOpperCatalogProvider,
  withWorkspaceGatewayCatalogProvider,
  withWorkspaceOpenRouterCatalogProvider,
  withWorkspaceOpperCatalogProvider,
} from "./workspace-providers";

/**
 * Every problem of the deployment's live definitions, as `<model id>:
 * <problem>`: each definition that applies to a model of the configured
 * catalog, and each `claude/<upstream id>` definition on its own (a Claude
 * connection may add that model later). Catalog upserts and boot refuse a
 * catalog with any.
 */
export function modelDefinitionProblems(settings: Settings): string[] {
  const { problems } = collectingLiveDefinitionProblems(() =>
    // Not the shared catalog: only building it reports what it leaves out.
    deriveConfiguredModels(settings),
  );
  for (const key of Object.keys(configuredModelDefinitions(settings))) {
    if (!key.startsWith(CLAUDE_MODEL_DEFINITION_KEY_PREFIX)) continue;
    const upstreamModelId = key.slice(CLAUDE_MODEL_DEFINITION_KEY_PREFIX.length);
    problems.push(
      ...catalogRouteDefinitionProblems(settings, {
        scope: "organization",
        providerKind: "anthropic",
        upstreamModelId,
      }).map((problem) => `${key}: ${problem}`),
    );
  }
  return [...new Set(problems)];
}

/** Custom-model providers whose models take a live definition. */
export type DefinableCustomModelProviderKind =
  | "anthropic"
  | "claude_subscription"
  | "vercel_gateway"
  | "openrouter"
  | "opper"
  | "openai"
  | "azure_openai";

/** The catalog a scope's custom models of one provider produce, as tenant overlays build it. */
function withCustomModelRows(
  settings: Settings,
  scope: "workspace" | "organization",
  providerKind: DefinableCustomModelProviderKind,
  rows: readonly { upstreamModelId: string; definition?: unknown }[],
): Settings {
  switch (providerKind) {
    case "anthropic":
    case "claude_subscription":
      return withClaudeConnectionCatalog(
        settings,
        { [providerKind]: { active: true, models: rows } },
        scope,
      );
    case "vercel_gateway":
      return scope === "workspace"
        ? withWorkspaceGatewayCatalogProvider(settings, rows)
        : withOrganizationGatewayCatalogProvider(settings, rows);
    case "openrouter":
      return scope === "workspace"
        ? withWorkspaceOpenRouterCatalogProvider(settings, rows)
        : withOrganizationOpenRouterCatalogProvider(settings, rows);
    case "opper":
      return scope === "workspace"
        ? withWorkspaceOpperCatalogProvider(settings, rows)
        : withOrganizationOpperCatalogProvider(settings, rows);
    case "openai":
    case "azure_openai":
      // Organization-only. The Azure resource doesn't change a model's
      // definition; any valid resource builds the same route.
      return scope === "organization"
        ? withOrganizationDirectCatalogProvider(settings, providerKind, {
            endpoint:
              providerKind === "azure_openai" ? "https://definition-check.openai.azure.com" : null,
            models: rows,
          })
        : settings;
  }
}

/**
 * The problems a custom model's definition adds, found exactly as reading
 * the catalog would: the model is added to its scope's catalog with the
 * definition, under the deployment's definitions of the same product and
 * upstream model, with its real product id, wire API and base model.
 * Problems the deployment's own definitions already have without it (which
 * boot reports as warnings) are not the tenant's and are left out. Empty
 * when it adds none, or when the catalog wouldn't serve the model (a
 * deployment model with the same identity wins). Custom-model writes refuse
 * a definition with any problem.
 */
export function customModelDefinitionProblems(
  settings: Settings,
  model: {
    scope: "workspace" | "organization";
    providerKind: DefinableCustomModelProviderKind;
    upstreamModelId: string;
    definition?: ModelDefinition | undefined;
  },
): string[] {
  const problems = catalogRouteDefinitionProblems(settings, model);
  if (problems.length === 0 || model.definition === undefined) return problems;
  const operatorOnly = new Set(
    catalogRouteDefinitionProblems(settings, { ...model, definition: undefined }),
  );
  return problems.filter((problem) => !operatorOnly.has(problem));
}

/**
 * Every problem of a model's merged definition on its scope's catalog
 * route: the deployment's definitions of that model with `definition`, if
 * any, over them.
 */
function catalogRouteDefinitionProblems(
  settings: Settings,
  model: {
    scope: "workspace" | "organization";
    providerKind: DefinableCustomModelProviderKind;
    upstreamModelId: string;
    definition?: ModelDefinition | undefined;
  },
): string[] {
  if (model.definition !== undefined) {
    const parsed = ModelDefinitionSchema.safeParse(model.definition);
    if (!parsed.success) {
      return parsed.error.issues.map(
        (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
      );
    }
  }
  const existing = new Set(
    configuredModels(withCustomModelRows(settings, model.scope, model.providerKind, [])).map(
      (configured) => configured.id,
    ),
  );
  const candidate = withCustomModelRows(settings, model.scope, model.providerKind, [
    {
      upstreamModelId: model.upstreamModelId,
      ...(model.definition ? { definition: model.definition } : {}),
    },
  ]);
  const { result: added, problems } = collectingLiveDefinitionProblems(() =>
    // Built here for the same reason as in modelDefinitionProblems.
    deriveConfiguredModels(candidate)
      .map((configured) => configured.id)
      .filter((id) => !existing.has(id)),
  );
  return problems.flatMap((problem) => {
    const id = added.find((candidateId) => problem.startsWith(`${candidateId}: `));
    return id === undefined ? [] : [problem.slice(id.length + 2)];
  });
}
