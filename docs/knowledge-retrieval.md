# Who can read a Document

> **After migration 0461:** Agents and people find retained content through canonical Knowledge entries; see [Knowledge and Agent learning](knowledge.md). The Documents search, get and browse projection that used to sit on top of these rules is gone. The rules themselves still decide every read of a stored Document, its chunks and its original file.

Authorization lives in `packages/documents/src/access.ts` and in the database's
row-level security. The immutable initiating human and the exact session attempt
come from the server; no caller argument can replace either. A row is filtered
before it can be ranked or returned.

## Three-scope Document authority

Organization Documents are available throughout their organization. Workspace
Documents are available only in their authority workspace. New personal
Documents use a common organization-user authority: their physical workspace is
immutable ingestion/indexing provenance, while human retrieval follows the
exact owner across that owner's currently accessible workspaces in the same
organization. Losing access to the origin workspace removes its workspace
knowledge but does not remove the owner's personal Document. Legacy personal
Documents remain origin-workspace anchored and are never inferred into the new
authority. Document-scoped original-file reads and downloads atomically resolve
this same effective Document boundary, current owner authority, provider ACL,
and only the immutable origin file; generic file access does not become portable.

Personal ownership is not an agent grant. When an exact turn attempt is
admitted, the database freezes only ready, agent-enabled personal Documents
covered by a matching `document.read` once/session/always grant for the target
workspace, session visibility, and authority epoch. Workspace-shared grants
require the common explicit shared-output acknowledgement. Every later read
rechecks the exact attempt and interruption state, current target-workspace
access, organization membership revision, resource generation, grant generation
and expiry, and Document status. Calls without an exact attempt omit personal
Documents. Revoking any fence removes access immediately; a permission granted
after admission cannot widen the already-running attempt.
The sole compatibility lane is a legacy null-authority personal Document: an
agent may read it only for the exact initiating subject in its origin workspace.
It cannot follow that subject to another workspace, and common-authority
personal Documents never bypass the admitted snapshot.

## Google Drive object authority

Migration `0243_google_drive_object_acl_authority.sql` adds an additional
provider authorization predicate for any file bytes protected by Google Drive.
It is evaluated before search ranking and again on every selected search row,
exact get, browse parent/child, compatibility fetch, and file-byte consumer.
An ordinary Document or another allowed Drive object that shares those bytes
cannot override one denied, expired, stale, disconnected, scope-revoked, or
otherwise invalid Drive object: every historical Drive object protector must
still resolve to its current version and fresh eligible evidence for the exact
initiating subject.

Evidence is append-only and binds the current source/object/version, provider
revision, sync and lifecycle generations, index obligation, and subject-owned
Google connection version. Persisted ACL principals are domain-separated
SHA-256 hashes rather than plaintext permission ids, emails, or domains.
Unsupported group membership fails closed. Starting an ACL refresh clears the
active evidence pointer and agent access before provider I/O, so stale evidence
cannot remain readable while the refresh is incomplete.

An authorized Google Drive record may carry a bounded provider citation with
external object/version/revision facts, Drive id, deep link, ACL revision, and
authorization timestamps. The citation function invokes the same current
authorization predicate and exposes neither connection UUIDs nor principal
identities; denial returns no record rather than a citation without authority.

## Explicit retrieval boundary

The three-scope Document authority makes authorized organization, workspace,
and personal records available through explicit retrieval; it does not turn
normalized scoped claims into standing prompt state, persist Task-tree notes,
or enter the separate governed write/promotion lane. The accepted-logical-turn
Company Brain receipt deliberately does not select or inject Document records:
these tools authorize and fetch on demand, and completed tool results enter
canonical session history. The receipt freezes only bounded legacy
workspace-Memory candidates and composition facts. It cannot change
`knowledge_memories`, structured preferences, company profile, instruction
policy, or prompt composition.

The runtime inserts a bounded Skill name/description index into agent instructions.
The eager `skill_read` tool returns selected files without starting a sandbox;
lazy `skill_checkout` copies files to disk only when needed. Knowledge retrieval
does not duplicate that descriptor catalog.
