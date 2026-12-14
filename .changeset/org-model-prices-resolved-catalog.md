---
"@opengeni/api-router": patch
---

Organization and workspace model routes now price connected models against the deployment's resolved model catalog. On deployments that read their catalog from the database, adding or listing an OpenAI-compatible endpoint, OpenAI or Azure OpenAI custom models, or workspace model keys could fail with a model alias collision from the environment's model registry, even after the change was saved.
