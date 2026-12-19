---
"@opengeni/contracts": minor
"@opengeni/db": minor
"@opengeni/sdk": minor
"@opengeni/runtime": minor
"@opengeni/api-router": minor
"@opengeni/worker-bundle": patch
---

Add organization instructions: one versioned instruction text that organization owners and admins set for every agent in every workspace of the organization. It is composed after the platform core prompt and before each workspace's own instructions, frozen per accepted turn like workspace governance, and counted in the same composed size limit. New `GET`/`PUT /v1/organizations/:organizationId/instruction-policy`, `GET .../revisions/:revisionId` and `POST .../rollback` routes with matching SDK methods; agents can read it but never change it.
