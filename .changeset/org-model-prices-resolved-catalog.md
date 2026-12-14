---
"@opengeni/api-router": patch
---

Organization and workspace model routes, and the embeddings endpoint, now use the deployment's resolved model catalog. On deployments that read their catalog from the database, adding or listing an OpenAI-compatible endpoint, OpenAI or Azure OpenAI custom models, or workspace model keys, and embeddings on an organization embedding model, could fail with a model alias collision from the environment's model registry, even after the change was saved.
