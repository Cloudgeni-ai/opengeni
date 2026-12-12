---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/react": minor
---

Model pickers can show only the newest version of each model. When it is on, a picker leaves out a model while a newer version of it on the same route (from the catalog's `newerVersionOf`) can be chosen. The current choice always stays visible, and nothing changes which models can run or which model is the default. It is off unless turned on: organization owners and admins set the default for their people with `newestModelVersionsOnly` on `PATCH /v1/organizations/:id/model-defaults`, and each person can override it with `GET`/`PUT /v1/me/model-picker` (`null` follows the organization). `GET /v1/workspaces/:id/model-catalog` reports the result as `newestModelVersionsOnly`. `@opengeni/sdk` adds `getModelPickerPreferences` and `updateModelPickerPreferences`. `projectPickerRows` takes a `newestModelVersionsOnly` option, and `@opengeni/react` exports `newestVersionRows`.
