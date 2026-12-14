---
"@opengeni/api-router": patch
"@opengeni/config": patch
---

Organization and workspace model routes, and the embeddings endpoint, now use the deployment's resolved model catalog. On deployments that read their catalog from the database, adding or listing an OpenAI-compatible endpoint, OpenAI or Azure OpenAI custom models, or workspace model keys, and embeddings on an organization embedding model, could fail with a model alias collision from the environment's model registry, even after the change was saved.

A workspace's or organization's own connected model now owns the ids under its provider namespace: a catalog model or alias that names such an id yields to it while that connection is present, instead of making every model lookup fail.
