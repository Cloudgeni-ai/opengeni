import type { Sql } from "postgres";

// A deployment that reads its model catalog from the database (as hosted
// production does), with the shape that broke organization model pricing:
// the process environment's model registry only supplies the catalog's host
// transports and still carries a retired `bedrock` provider whose model has
// the alias `claude-opus-5-5`, while `anthropic` lists the same alias and
// `bedrock/claude-opus-5-5` as its own. The catalog itself is valid and never
// lists `bedrock`. Read as a catalog, the environment's registry fails
// ("alias claude-opus-5-5 ... collides with model/provider
// bedrock/claude-opus-5-5"), so anything that prices a model from it fails.

const anthropicTransport = {
  kind: "api-key",
  id: "anthropic",
  label: "Anthropic",
  api: "anthropic-messages",
  wireProfile: "openai",
  baseUrl: "https://api.anthropic.com/v1",
  anthropic: { auth: "api-key", cacheTtl: "5m", maxOutputTokens: 128000 },
} as const;

const opus = {
  id: "anthropic/claude-opus-5-5",
  upstreamModelId: "claude-opus-5-5",
  aliases: ["claude-opus-5-5", "bedrock/claude-opus-5-5"],
  label: "Claude Opus 5.5",
  reasoningEffort: true,
  hostedWebSearch: false,
};

/** OPENGENI_MODEL_PROVIDERS_JSON as the environment sets it. */
export const hostModelProvidersJson = JSON.stringify([
  {
    kind: "api-key",
    id: "bedrock",
    label: "Amazon Bedrock",
    api: "anthropic-messages",
    wireProfile: "openai",
    baseUrl: "https://bedrock-bridge.example.test/anthropic/v1",
    apiKey: "bedrock-bridge-test-key",
    anthropic: { auth: "api-key", cacheTtl: "5m", maxOutputTokens: 128000 },
    models: [
      {
        id: "bedrock/claude-opus-5-5",
        upstreamModelId: "claude-opus-5-5",
        aliases: ["claude-opus-5-5"],
        label: "Claude Opus 5.5 (Bedrock)",
      },
    ],
  },
  { ...anthropicTransport, apiKey: "anthropic-test-key", models: [opus] },
]);

/** The deployment catalog document the database holds. */
export const databaseCatalogDocument = {
  schemaVersion: 1,
  defaultModel: "gpt-6-luna",
  builtInModels: ["gpt-6-luna"],
  registryProviders: [{ ...anthropicTransport, models: [opus] }],
};

/** Settings for such a deployment. */
export const databaseCatalogSettings = {
  modelCatalogSource: "database",
  modelProvidersJson: hostModelProvidersJson,
} as const;

/**
 * Install the catalog document in an isolated test database for `use`, then
 * put back whatever row was there.
 */
export async function withDatabaseModelCatalog<T>(admin: Sql, use: () => Promise<T>): Promise<T> {
  const prior = await admin<{ document: unknown }[]>`
    select document from deployment_model_catalog where singleton = true`;
  await admin`
    insert into deployment_model_catalog (singleton, document)
    values (true, ${admin.json(databaseCatalogDocument)})
    on conflict (singleton) do update set document = excluded.document,
      version = deployment_model_catalog.version + 1`;
  try {
    return await use();
  } finally {
    if (prior[0])
      await admin`update deployment_model_catalog
        set document = ${admin.json(prior[0].document as never)}, version = version + 1
        where singleton = true`;
    else await admin`delete from deployment_model_catalog where singleton = true`;
  }
}
