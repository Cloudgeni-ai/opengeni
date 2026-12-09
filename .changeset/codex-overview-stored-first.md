---
"@opengeni/api-router": minor
"@opengeni/db": patch
"@opengeni/sdk": minor
---

Codex usage boxes appear at once. The workspace overview (`GET /v1/workspaces/:workspaceId/codex/overview`) and an organization account's overview (`GET /v1/organizations/:organizationId/codex/accounts/:accountId/overview`) accept `?source=stored`, which answers from each account's last saved usage reading and reset count with no provider call; the default live read is unchanged in shape. `codexOverview(workspaceId, { source: "stored" })` in `@opengeni/sdk` reads it. The Models pages show the saved reading first and replace it when the live read lands.

- Accounts no longer wait for each other. The four-reads-per-organization provider budget is gone, the workspace overview reads every account at once, and one caller's concurrent live reads of the same account share a single provider read while it runs.
- An organization administrator's account reads take the organization membership fence shared instead of exclusive, so reads of different accounts never queue behind each other (membership writers still exclude them).
- An organization account's usage check no longer holds a transaction or lock across the provider request: a short transaction admits the exact credential, the GET runs outside any transaction, and a second short transaction re-checks authority and generation before recording the reading. A disconnect no longer waits for an in-flight check; that check then records and returns nothing.
