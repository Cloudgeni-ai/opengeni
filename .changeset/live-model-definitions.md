---
"@opengeni/config": minor
"@opengeni/runtime": minor
"@opengeni/contracts": minor
"@opengeni/db": minor
"@opengeni/sdk": minor
"@opengeni/api-router": minor
"@opengeni/worker-bundle": minor
---

Every model can now be fully defined in live configuration, with no code change or deploy. The deployment catalog (database mode) and `OPENGENI_MANAGED_MODELS_JSON` (code mode) take a `modelDefinitions` map, keyed by product model id or by `claude/<upstream id>` for a Claude model on every Claude route, including Amazon Bedrock. A definition sets labels, context window, effective window, automatic compaction limit, tool-output budget, capabilities, reasoning efforts and default effort, price, and for Claude Messages the output limit and wire features (prefix-bound thinking, progress updates, mid-conversation system messages). A live definition wins over the compiled profile, which wins over the generic defaults. The runtime reads a Claude model's profile from the model definition resolved for the turn (turns, compaction and its summarizer, session titles, single model calls), not from a static lookup by id.

Organization and workspace custom models take an optional `definition` when they are created and through new `PUT …/custom-models/:customModelId/definition` routes; the SDK exposes them from `@opengeni/sdk/custom-model-definitions`. Migration 2109 adds a nullable `definition` column to `organization_model_provider_custom_models` and `workspace_gateway_custom_models`. Definitions are validated strictly when written: the catalog upsert and the API refuse an invalid one with the reasons, and the API checks a custom model against its real product id, provider API, base model and the deployment's definitions for it. It refuses only problems the custom model's own definition adds. Code mode refuses invalid definitions at boot; in database mode, boot and catalog reads skip an invalid stored definition with a warning. A new output limit alone keeps a compiled Claude model's compaction trigger while it still fits. A custom model's own definition can switch hosted tools off but never on above what the deployment allows, and a later `capabilities` replaces earlier reasoning patches. Models that no definition names keep exactly their compiled definition, definition version and request bytes, and so does a compiled Claude model whose definition only changes its label, logo or compaction trigger.
