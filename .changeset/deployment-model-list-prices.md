---
"@opengeni/config": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/contracts": minor
"@opengeni/sdk": minor
---

Let an organization owner or admin price the models a deployment configures itself when the deployment gives them no price, such as Azure OpenAI deployments a self-hosted deployment serves by deployment name. `GET /v1/organizations/:id/deployment-models` lists them with `listPrice`, `listPriceKnown` and `deploymentPriced`, and `PUT /v1/organizations/:id/deployment-models/:modelId/list-price` with `{ expectedVersion, listPrice }` sets a base model (with an Azure deployment type) or the organization's own rate, the same shape as connected models. The price feeds usage estimates, Insights, task limits and allowances counting unbilled usage for that organization only. An operator `OPENGENI_MODEL_PRICING_JSON` entry, a registry or catalogue rate always comes first; the price never becomes debit authority or part of a model's definition, and usage already recorded keeps its cost. New SDK methods `listOrganizationDeploymentModels` and `setOrganizationDeploymentModelListPrice`. The console's price dialog also gains an optional cache-write rate, so every rate the price accepts can be set.
