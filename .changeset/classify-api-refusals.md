---
"@opengeni/api-router": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/observability": patch
---

API refusals that used to be logged and counted as `rejectionReason=unclassified` now name the rule that refused them, without changing any response a client receives. Workspace-access refusals carry a typed reason (`workspace_grant_missing`, `organization_key_workspace_out_of_scope`, `external_workspace_grant_missing` and others), a non-member archiving or pinning a session reads `workspace_membership_required`, and routes that rethrow a domain refusal as an `HTTPException` pass it as `cause` so the domain error names the reason. Bodies without a reason fall back to the error the route threw, its class name for a 4xx, a status that explains itself (405, 413, 415, 429), and only then `unclassified`. The `HTTP request completed` log line for a refusal also carries `rejectionTargetKey` and `rejectionWorkspaceKey`, one-way keys of the request path and workspace, so a bulk script can be told from a retry loop; `bun run scripts/rejection-target-key.ts` computes them for a known target.

Archiving and restoring a chat now needs only session control. A workspace or organization API key with `sessions:control` can archive and unarchive any chat in its workspace, as it can already message, pause or cancel one; before, archive also required a workspace membership, so service keys were always refused with 403 and service-only workspaces could not archive anything before the idle archive. A Personal workspace still takes its owner's verified proof, and pins and read state keep their membership check.
