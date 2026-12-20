---
"@opengeni/db": patch
---

Recording excerpts a chat's agent fetched are now hidden by the database from releases that predate the read-only-through-the-chat rule. A row-security policy on `files` admits an excerpt only to transactions that declare they apply the rule, which this release's tenant scope does, so an earlier API or worker, during a rolling upgrade, after a rollback or in a self-hosted rolling upgrade, never lists or serves one to a workspace member who cannot read the chat. Earlier releases answer 404 for an excerpt until the current release runs again. Excerpts are kept only once the policy exists. No setting or flag is involved.
