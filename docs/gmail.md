# Gmail

Opengeni's reviewed Gmail bridge calls the Gmail REST API through the native
connection broker. The historical `https://gmailmcp.googleapis.com/mcp/v1`
identity selects this bridge; Google's hosted MCP preview is not contacted.
Connections remain personal, scoped to the accepted initiating human and selected
account, with live authority checks for every physical provider request.

The reviewed tools use three Google scopes, `gmail.readonly`, `gmail.compose` and
`gmail.modify`, asked for one step at a time (incremental consent):

- A first connection asks Google only for `gmail.readonly`, so the person sees
  "View your email messages and settings" and nothing about sending.
- Every tool stays in the model's tool list. When a tool needs access the
  account does not have yet (`gmail.compose` to draft or send, `gmail.modify` to
  organize, trash or import), the bridge stops before any provider request and
  before any approval, publishes an `insufficient_scope` auth notice naming the
  missing scope, and returns a not-run tool error. The chat shows "Give Gmail more
  access" with an Allow button.
- Allow reconnects the same account and asks Google for the base scope, the
  account's current Gmail grants and the requested scope, bounded by the three
  reviewed scopes. Broader access, such as `https://mail.google.com/`, is never
  requested. A plain reconnect keeps exactly what the account already holds.
- The callback requires `gmail.readonly`. If the person unticks the extra
  permission on Google's screen, the account keeps what it had and the next
  call asks again.
- After Allow, the chat asks to continue through the existing capability
  continuation (`POST .../capability-continuations` with `{ connectionId }`).
  When the account is active and holds every scope the card asked for, the
  agent gets the usual "finished setting up" update and carries on by itself,
  at most once per card. The person does not need to send a new message.

Accounts connected before this change keep all three scopes. Tools by area:

| Area | Tools |
| --- | --- |
| Search/read | `search_threads`, `search_messages`, `get_thread`, `get_message`, `get_profile` |
| Original bytes | `download_attachment`, `download_message` |
| Drafts/send | `create_draft`, `list_drafts`, `get_draft`, `update_draft`, `delete_draft`, `send_message`, `send_draft` |
| Labels | `list_labels`, `get_label`, `create_label`, `update_label`, `delete_label` |
| Organization | `label_message`, `unlabel_message`, `label_thread`, `unlabel_thread`, `modify_message`, `modify_thread`, `batch_modify_messages` |
| Trash | `trash_message`, `restore_message`, `trash_thread`, `restore_thread` |
| Import | `import_message`, `insert_message` |
| Changes | `get_history`, `watch_mailbox`, `stop_watch` |
| Settings reads | `get_settings`, `list_settings` |

Message search returns matching individual emails; thread search returns matching
conversations, including messages within them that did not match the query.
`search_messages` supports `messageFormat: "IDS_ONLY"`; `search_threads` supports
`view: "IDS_ONLY"`. These return IDs and cursors without fetching each message.
Collect every page and save the distinct selection before changing mail. Split
batches at 1,000 IDs, with a separate durable operation per batch. A successful
batch response acknowledges submission; it does not verify every message state.
The Codemode package provides bounded collection and frozen batch-plan helpers.

Search/draft/history pages are bounded to 50 entries; follow the returned opaque
page token. Label listing defaults to user labels; `includeSystem: true` also
includes system labels. Label updates default to PATCH, preserving omitted fields.
The replacement form uses `replace: true` and requires a complete name.

Atomic label changes express archive (`removeLabelIds: ["INBOX"]`), read/unread
(`UNREAD`), star (`STARRED`), importance (`IMPORTANT`) and spam (`SPAM`). Trash uses
dedicated operations or `addLabelIds: ["TRASH"]`; batch changes use the latter. User label deletion does not delete messages. Draft deletion
permanently removes that unsent draft; permanent deletion of messages/threads is
not exposed because it requires the broader full-mail scope.

## Model-visible results

Codemode and every programmatic caller receive the exact
results described on this page. A model call receives a compact copy from the
bridge's `projectModelToolResult` hook
(`packages/runtime/src/gmail-model-projection.ts`), applied at the per-caller
seam before the model's inline-size check:

- `search_messages`, `search_threads`, `get_thread` and `list_drafts` return
  one card per message: `id`, `threadId` (and `draftId`/`messageId` for
  drafts), `sender`, `replyTo` when the root Reply-To header names an address
  the sender does not, non-empty `toRecipients`/`ccRecipients`/`bccRecipients`,
  `dateTime` (or the raw `date` when unparseable), `subject`, `labelIds` and
  attachment file names. Full-content views add `plaintextBody`: the plain-text
  part, or text extracted from the HTML part when there is none
  (`bodyFromHtml: true`), with whitespace and invisible preheader padding
  collapsed. Bodies are cut so the whole result fits the current model's
  tool-output budget (`modelToolOutputTruncationTokens`, 10,000 tokens or
  about 47 KB of text by default), so the generic middle truncation never
  drops whole messages: bodies share what the other fields leave, short bodies
  give their unused share to long ones, and each body keeps between 200 and
  4,000 characters. `contentTruncated` is true when this cut or the bridge's
  256 Ki cap shortened it.
  Gmail's `snippet` is kept only without a plain-text body. The raw root
  header array, MIME parts, HTML body, attachment tokens, size and history
  fields are dropped, and `readWith: "get_message"` names the complete read.
  A realistic 50-message `FULL_CONTENT` page measures about 3.5 MB exact and
  about 47 KB of model-visible text (about 580 body characters per message);
  a 6-message thread keeps up to 4,000 per message.
- `get_message` keeps everything (root headers, MIME parts, the full bounded
  plain-text body) except the HTML body when a plain-text body exists
  (`htmlBodyOmitted: true`). A message with only HTML keeps its markup while
  the result fits the budget; a larger one carries the HTML's readable text
  instead (`bodyFromHtml: true`, `htmlBodyOmitted: true`). A body still longer
  than the budget is middle-truncated by the generic tool-output policy.

Errors and unrecognized result shapes are returned unchanged.

## Files and composing

`get_message` preserves all root headers and MIME part metadata, including
`partId`, charset/disposition headers, attachment IDs and Content-ID. External
text body parts are retrieved. Gmail converts text to UTF-8 but keeps the
original charset header, so bodies are read as UTF-8 first and in their declared
charset only when they aren't. An unreadable byte becomes U+FFFD. Body text
projections are bounded to 256 Ki characters each and explicitly report
`contentTruncated` and `decodingErrors`. Download the original message or a body
part when exact or omitted data is needed.

`download_attachment` prefers a stable `partId`, resolving an exact leaf in the
selected message and preserving MIME metadata. It takes precedence over an
attachment token. An `attachmentId` alone is retrieved directly from the selected
message's attachment endpoint: tokens can change between metadata reads. Pass
`fileName` from the original metadata to preserve its name; otherwise this route
uses a generated binary filename and `application/octet-stream`. Both
external Gmail attachments and inline bytes are supported, including empty files.
`download_message` returns a complete original RFC 5322 `.eml`. Downloads are
bounded to 50 MiB per file. Worker-owned temporary byte staging feeds the existing
transactional filesystem importer, verifies size/hash, then cleans up the transfer
object. The model receives only a file receipt; it never receives a credential,
signed source URL or attachment byte dump. No document processing is prescribed.
Idempotent cleanup retries are bounded; persistent failure is reported to the
operator without discarding a verified receipt or masking import uncertainty.
An unavailable filesystem returns an error, never a successful delivery receipt.

Composing supports To/Cc/Bcc, formatted recipient names, UTF-8 subject/body,
verified From aliases, Reply-To, threading and inline Content-ID attachments.
Cc-only/Bcc-only messages are valid. Attachment sources are base64 `content` or
a workspace `file: { path, sha256 }`; an exact hash protects approval against
later file changes. Files are read through workspace-confined filesystem access.
The combined attachment input is bounded to 25 MiB; encoded messages to 35 MiB.
`raw` (base64url) or `rawFile: { path, sha256 }` accepts a complete message as an
alternative to composing fields. It preserves any MIME structure the caller
supplies. Import/insert do not send mail; import defaults Calendar processing off.

`get_draft` reads one raw snapshot, derives its review content and returns
`contentSha256`. `send_draft` requires that hash, reads the current draft and
rejects stale content. Its final provider request includes the exact reviewed raw
bytes, preventing intervening edits from changing the approved send content.
`update_draft` replaces the complete saved content, retaining the draft ID; an
optional expected hash guards against replacing an independently edited draft.

Every tool uses the selected account’s Allow / Ask first / Block choice.
Catalog recommendations apply only when no choice exists. Already prepared
reviews retain their original decision; ordinary new calls use the next attempt’s snapshot.
No mutation is retried automatically after submission or an uncertain response.
Read requests can refresh once after a provider 401; destination redirects are
rejected. Cancellation propagates to requests and filesystem authority checks.

## History, notifications and settings

Obtain an initial history cursor with `get_profile`. Consume every history page
before advancing a saved cursor. Expired cursors return `resyncRequired: true`;
perform a full search and take a fresh profile cursor. History IDs are opaque
decimal strings, never JavaScript numbers.

`watch_mailbox` uses only `OPENGENI_GMAIL_WATCH_TOPIC_NAME`, an operator-owned
`projects/.../topics/...` value. Agents cannot choose another destination.
Configure the topic in the OAuth application's Cloud project and grant
`gmail-api-push@system.gserviceaccount.com` publish access. The operator owns
notification ingress/dispatch; this tool does not silently create a schedule or
promise an automatic agent wakeup. Renew watches before expiration, deduplicate
notifications using history and retain polling reconciliation. `stop_watch`
stops the account's current watch, including any existing watch.

Automations do not need a watch. A Gmail event source (`createEventSource({ kind:
"gmail" })`) reads the owner's mailbox history about once a minute, only while
an enabled automation listens to it, and turns each new inbox message into a
`message.received` event with headers and a snippet, never the full body. The source
is private to the person who connected the mailbox. No Pub/Sub topic is
required.

Settings reads include language, vacation, POP/IMAP, auto-forwarding, filters,
send-as aliases and forwarding addresses. Delegation reads require service-account
domain-wide authority and are excluded from the connected-user bridge. S/MIME and client-side
encryption metadata is also readable when the account is eligible; ordinary
personal Gmail may reject those resources. The bridge does not change settings,
forwarding, delegation, or encryption and does not decrypt protected content.

Runtime descriptors and scope classification live in `gmail-rest-tools.ts` and
`gmail-rest-mcp.ts`; the curated catalog pins the allowed tools and approval
recommendations. Existing explicit session/schedule selections remain ceilings. Update a
selection deliberately when its old allowed tool list excludes new tools; adding
implementation does not widen accepted historical authority.
