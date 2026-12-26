# Artifact library

The workspace **Artifacts** page and the session's Artifacts panel are views of
the same durable outputs. Sites are one artifact type, alongside documents,
spreadsheets, presentations, images, and published files. Existing Site and
editable-artifact detail links keep their meaning.

## Discovery, not another content store

`GET /v1/workspaces/:workspaceId/artifact-catalog` projects existing domains into
bounded `ArtifactCatalogItem` summaries. `client.listArtifactCatalog(workspaceId,
options)` is the corresponding SDK entry point. It supports title search (`q`),
`kind`, `status`, `sort` (`updated`, `newest`, or `title`), `limit`, an opaque
`cursor`, and optional `sourceSessionId` filtering. Clients use `nextCursor`, not
offsets or scans of conversation history. Use `kind:id` as the list identity;
native artifact IDs are not replaced by catalog IDs.

Pagination is a live keyset traversal, not a transaction snapshot spanning HTTP
requests. Its initial timestamp excludes later creations; titles and update
times can still change between pages. An edited item may move across the cursor
and appear again or only after a refresh. Clients deduplicate by `kind:id` and
restart the listing when refreshing or changing filters. The cursor is scoped to
the viewer and query and expires after one hour. A bounded scan through denied
candidates can return an empty page with `nextCursor`; that is not the end of the
listing.

Pins are persisted, workspace-shared discovery metadata for every catalog kind.
`client.updateArtifactPin(workspaceId, kind, artifactId, pinned)` idempotently sets
the pin through `PUT /v1/workspaces/:workspaceId/artifact-catalog/:kind/:artifactId/pin`
with `{ pinned: boolean }`, returning only `{ kind, artifactId, pinned }`. Await
that response, then refresh the catalog from its first page. `ArtifactCatalogItem.pinned`
is optional for compatibility with older servers; absence means unpinned.
An app has only this pin: reads of one app (`getWorkspaceArtifact` and its
`/current` check) return it as `pinned`, and it shows and changes on the app's
page, in Apps, in the sidebar and on the phone. Pinning an app's chats in the
Sessions list is separate ([Site conversations](site-conversations.md)).

Normal kind, status, title and source-session filters still apply. Pins sort
**globally first**, before the selected sort and `kind:id` tie-breaker, including
subsequent pages and the bounded published-file branch. Pin changes, like title
changes, can move items across a live cursor; refresh to restart traversal.
Legacy unpinned cursor frontiers remain accepted by the new API.

Pinning and unpinning require `artifacts:publish` plus the target's existing
`artifacts:read` or `files:read` authority. Editable targets pass the read-only
application seam, and private files remain owner-filtered. Missing, hidden,
foreign-workspace and kind-mismatched targets are not pin-mutable. A pin never
grants content access or exposes otherwise unreadable items or provenance.
Migration `0610_artifact_catalog_pins.sql` adds only private FORCE-RLS metadata
and fixed-search-path, tenant-scoped EXECUTE capabilities; runtime roles get no
direct pin-table privileges. The original publication capability is unchanged
so pre-pin binaries retain their schema/runtime-posture contract during rollout.
Pin endpoints and pin-aware continuation requests must reach upgraded API
instances; older instances remain safe but cannot serve this additive feature.

The web console keeps loaded catalog views in memory per client, credential
generation, workspace, and filters, so switching tabs or returning to the page
renders at once. A view older than 30 seconds, or one a session's tool output has
marked stale, refetches on revisit or window focus, restarting the listing and
reloading as many pages as were shown. Site archive, restore, and rollback drop
the workspace's cached views; an access denial drops them without keeping rows.

The catalog reuses Site records and versions, editable-artifact records and
authority, generated-image correlation, and explicit sandbox-file publication
metadata. File bytes remain in the existing workspace file domain. It does not
index every uploaded attachment, working file, browser screenshot, or temporary
build output. Publishing an output is deliberate; creating a file in a sandbox
alone does not publish it.

Discovery does not authorize content access or change an editable artifact's
session associations. Existing file and artifact read permissions remain
authoritative. Source-session links are exposed only when that session is
readable. Content is loaded through the existing authenticated artifact APIs;
catalog results contain no storage credentials or temporary download URLs.

Editable catalog projection uses the optional application `readArtifacts` seam
in windows of eight. Core still authorizes each item, then the PostgreSQL store
reads their metadata in one tenant-scoped statement and checks each authorization
revision. Stale items reauthorize through the ordinary single-read retry path.
Embedding applications or stores without the batch seam retain single reads.

Images and other files need `files:read`; Sites, documents, spreadsheets, and
presentations need `artifacts:read`. A viewer holding only one of the two gets
the other kinds silently omitted from the catalog, so the console names the
gap ("Sites and documents are hidden", or "You can't see sites here." on a
hidden kind's tab) instead of reporting "none yet". A Site or editable-artifact
page that the viewer cannot read says the viewer needs artifact access rather
than suggesting the item was removed. The API's 403/404 semantics are
unchanged; the console decides from a 403 or from the viewer's loaded grant.

Creating, publishing, rolling back, archiving, and restoring need
`artifacts:publish`, which the named Member and Admin roles hold (migration
0555). These actions apply to any artifact in the workspace, not only the
caller's own, and are reversible: archive keeps the source and full version
history, restore republishes an archived Site, and rollback restores an earlier
version without discarding the current one.

Documents, spreadsheets and presentations are deleted from their Artifacts
menu (**Delete…**, after a confirmation), which archives them with
`POST /v1/workspaces/:workspaceId/editable-artifacts/:artifactId/archive`
(`client.archiveEditableArtifact`). It needs `artifacts:publish` and the
artifact's `manage` permission; someone else's Only me artifact reads as
missing. An archived artifact is removed: it leaves the Artifacts list and the
chat's artifact panel, a live ticket for it is refused as not found, and it
takes no more edits. Its rows stay in the database, but nothing restores it
(the `editable_artifacts` update guard refuses reactivation). An editor
already open on it keeps its view, and its next change is refused. A goal
report document that is archived can no longer be delivered.
As with a Site, anyone who can manage a shared artifact can delete it, not
only its owner. Agents get the same answer: `editable_artifact_get`, inspect
and export treat a deleted artifact as missing, and so do the item, `versions`,
`materializations` and `visibility` routes.

An ordinary published file or image is deleted from the same menu, with
`DELETE /v1/workspaces/:workspaceId/files/:fileId` (`client.deleteFile`), and
that is final: its row and its stored bytes go (migration 2218). The rights are
those of a document: anyone with `artifacts:publish` deletes a shared file,
only its owner deletes an Only me one, and a file the caller can't see answers
like a missing one, also for an administrator. An agent deletes one only as the
person it acts for, with the app action `deleteFile`: in a chat the person first
confirms a question that names the file and says that it can't be restored, unless
they gave the chat full access. An agent's own token is refused. The catalog
item says `deletable` when the caller may delete a file of that kind. The
database decides the rest in the deleting transaction:

- Refused with `file_not_deletable`, and offered no **Delete…**: generated
  images and videos, kept screenshots, saved tool output, recording excerpts and
  uploads that were never published. They belong to the chat that made them. A
  generated image's row is also the receipt that stops a repeated turn from
  generating it, and charging for it, again.
- Refused with `file_in_use`: a file attached to a chat (each model request reads
  attachments again), a document or its search chunks, the source of an editable
  document, a Knowledge source, a kept browser download, a Slack upload on its
  way, a picture on a decision card that can still be answered, or a file named in
  stored settings, drafts, queued messages or schedules.
- A plain link in a message does not hold a file. The message stays as it was.
  A picture or preview of the file says that it was deleted. A text link becomes
  plain text with "(deleted or not shared with you)": the link lookup answers the
  same for both.

Until a migration after 2218 grants the API that routine, no item is `deletable`
and the route answers `file_deletion_not_available`.

The stored object is recorded in `workspace_deletion_cleanup_outbox` in that
transaction and removed after the commit by the pass that empties it. A
`file.deleted` audit event keeps the file's id, audience and size, not its name.

Sites are shared work too. Since migration 0865 anyone with `artifacts:publish`
who can see a Site manages it like its owner: Site Data and Site SQL,
publication settings, abuse reports, and taking it down or restoring it. Only an
administrator lifts an administrator's takedown, raises resource limits, or
grants a Site assistant extra workspace tools, and only the owner changes who
can see a Site (the whole workspace or "Only me"): from the Site page, with
`PUT /v1/workspaces/:workspaceId/published-artifacts/:artifactId/visibility`,
or through an agent turn acting for them with `sandbox_file_publish` and the
Site's `artifactId`, as for a file. The Site keeps its link.

## App icons

An app can have an icon: an emoji, one of the chat avatars' icons, or one or two
letters, on a hue. It is stored as `workspace_artifacts.avatar` (migration 2270)
and returned as `avatar` by reads of apps, the catalog, the sidebar layout's
`apps` and the Sessions list's app rows; the field is absent when the app has
none, and the app then shows as before. People choose it under **Icon** in the
app's Settings, with the picker chats use. An image can't be an app's icon: it
opens with each viewer's own access and stays in its workspace.

`client.updateWorkspaceArtifactAvatar(workspaceId, artifactId, { avatar })`
(`PUT /v1/workspaces/:workspaceId/published-artifacts/:artifactId/avatar`,
`artifacts:publish`) sets it, and `null` removes it. It makes no version and
leaves `updatedAt` as it is. Creating an app and publishing a version take the
same `avatar`, as do the agents' tools `artifacts_create` and
`artifacts_publish`; a version without it keeps the icon. A duplicate and an
[app package](app-packages.md) carry it.

## Who can open a file

Files have the same two audiences as Sites and chats: **Only me**
(`visibility: "private"`, only its owner can open it) or **Workspace**
(`"workspace"`). A new file follows the chat it comes from, on every path an
agent makes files through (`sandbox_file_publish`, uploads, browser downloads,
generated images and videos): Only me in an Only me chat, otherwise the
workspace. A person's own upload is shared unless they choose Only me. An
explicit choice wins on the owner's behalf: `visibility` on
`sandbox_file_publish`, or `scope` on `POST /files/uploads`. A Personal
workspace follows the same rule; its Workspace audience is only its owner.

The owner changes one finished file with
`PUT /v1/workspaces/:workspaceId/files/:fileId/visibility` and
`{ visibility }` (`client.updateFileVisibility`), from the file's page or its
Artifacts menu, or through their agent with `sandbox_file_publish` and an
`artifactId`. Only a private owner can share a file, only its owner
(`FileAsset.ownerSubjectId`) can limit it again, and the `files` trigger
enforces exactly these two transitions. Each change records a
`file.visibility.changed` audit event. Session screenshots and saved tool
output keep their chat's audience. Existing private files stay private.

### Where an Only me file works

An Only me file works in the workspace that stores it and in its owner's
Personal workspace, plus the other workspaces of the organization its owner
turns it on in. It stays Only me in each: only its owner, and agent turns they
start, can list, open or attach it there. `FileAsset.reachWorkspaceIds` lists
those other workspaces (`null` for all of them); it is returned only for Only me
files. New Only me files start with none; files from before migration
`1186_only_me_reach.sql` keep `null`, so they still work everywhere they did.

The owner changes it from the workspace that stores the file, with
`PUT /v1/workspaces/:workspaceId/files/:fileId/reach` and
`{ reachWorkspaceIds }` (`client.updateFileReach`), or from **Available in…**
in the file page's audience menu while the file is Only me. Every id must be
one of the owner's workspaces in the organization (`400` otherwise); the
Personal workspace is always included and is dropped from the list. Anyone else
gets `404`, as for a file that does not exist, and so does a request from a
workspace that doesn't store the file; a Workspace file gets `409`. Each change
records a `file.reach.changed` audit event. The same rule applies to Only me
meetings ([recordings.md](recordings.md)).

Publish and upload results include `access: { visibility, whoCanOpen }`, one
plain sentence telling the agent who can open the file before it shares a
link. `ArtifactCatalogItem.visibility` and `ownedByViewer` drive the Only me
marker and the owner's share action in the library.

A person who opens someone else's Only me file gets `403` with
`{ available: false, reason: "private" }` and is asked to have its owner share
it; nothing about the file's name or owner is returned. A file that does not
exist is still `404`. Migration `0854_file_visibility.sql` is rolling.

## Who can open a document, spreadsheet or presentation

Documents, spreadsheets and presentations have the same two audiences:
**Only me** (`visibility: "private"`) or **Workspace** (`"workspace"`). A new
one follows where it is made: Only me when an agent makes it in an Only me
chat, or imports it from an Only me file; otherwise the workspace. A person
creating one from the app gets the workspace unless they ask for Only me with
`visibility` on `POST /editable-artifacts` or `POST /editable-artifacts/imports`.
Its owner is the person it was made for: the signed-in person, the person whose
turn made it, or, for a run without a person in an Only me chat (such as a
meeting summary), the chat's owner. Sites made in an Only me chat follow the
same rule. Every document that existed before audiences stays shared with the
workspace and has no owner, so nobody can limit it.

An Only me one opens only for its owner: the owner themselves, or an agent
turn acting for them or running in their own Only me chat, while they have
[access to the workspace](agent-session-authority.md#when-the-person-a-turn-works-for-has-left).
Colleagues,
workspace administrators, keys and services cannot read, edit, export or open
a live session on it, and the artifact library does not list it for them.
This is decided once, in `opengeni_private.authorize_editable_artifact_actor`,
which every read, edit, export, live session and catalog projection already
uses. Opening someone else's Only me document answers like a document that
does not exist.

A file an agent exports from an Only me document is an Only me file for the
document's owner, even when the export runs in a chat shared with the
workspace. Exports of a shared document follow their chat, like every file an
agent makes.

Only the owner changes the audience, from the app:
`PUT /v1/workspaces/:workspaceId/editable-artifacts/:artifactId/visibility`
with `{ visibility }` (`client.updateEditableArtifactVisibility`), or the
document's Artifacts menu. Agents cannot change it. Limiting to Only me needs
Only me to be allowed for the owner, as for chats and Sites. A change advances
the artifact's authorization revision, so open live sessions are decided again
and anyone who lost access is closed out. Responses and catalog items carry
`visibility` and `ownedByViewer`. Migration `1160_editable_artifact_audience.sql`
is rolling.

## Presentation and version semantics

The workspace library opens as a preview gallery: cards with a thumbnail, the
title and one meta line ("Site · updated 3 days ago"), the ⋯ menu on hover or
focus. Images show their own pixels. A Site's card renders its published HTML
(`getWorkspaceArtifactHtml`) as it looks when opened: laid out 1024 px wide and
scaled into the card, from the preview document of `@opengeni/sdk/site-preview`.
The page's own scripts run, so apps drawn by script and styled from a CDN show
up, but only in the HTML frame host's opaque-origin frame with
`sandbox="allow-scripts"` (no same-origin, forms, popups or navigation of the
console), and the document's first element is `HTML_FRAME_PREVIEW_POLICY`:
`connect-src 'none'` (no fetch, XHR, WebSocket or beacon), `frame-src 'none'`,
`form-action 'none'`. Outbound requests are reduced, not prevented: public
scripts, styles, fonts and images load as when the Site is opened, so viewing
the library can reach the hosts a Site uses (never with workspace credentials).
A `<meta>` refresh is removed, and a page that navigates itself away reports
leaving (`pagehide`) and is dropped for the glyph. There is no Site bridge: the Site client
script tag is removed (whatever its attributes; a client loaded any other way
fails harmlessly) and
`createOpenGeniSiteClient` is a stand-in whose calls never settle, so a card
reaches no workspace data, tools, AI or credentials and an app shows its loading
state. The Opengeni look (`/__opengeni/ui.css`) and charts are inlined. Once
loaded and settled the page reports whether it painted anything
(`opengeni.site-preview.painted`); until then, and for a page that stays blank
or never reports (10 s from when the frame mounts), the card keeps its type
glyph. At most three previews load at a time, and a frame is unmounted when its
card leaves the viewport (a version found blank isn't run again). A running
preview is marked in the tab's session storage, so a version that hung the tab
keeps its glyph after a reload instead of hanging the library again. Without a frame
host the same preview document runs in a `srcdoc` frame with the same
`sandbox="allow-scripts"`, as a Site's own viewer does.

Documents, spreadsheets and presentations show a picture of their first page,
sheet or slide: `GET /v1/workspaces/:workspaceId/editable-artifacts/:artifactId/preview`
(`artifacts:read`, authorized like opening it) returns an SVG the API draws from
bounded kernel queries of the current head (`preview-picture.ts` in core). It
holds only shapes and escaped text, is shown as an `<img>`, and is served with
`Content-Security-Policy: default-src 'none'; sandbox`, `nosniff`,
`private, no-cache` (kept, but revalidated on every use, so an edit shows at
once) and `Vary: Authorization, Cookie`. Its `ETag` is the head's state
hash and the drawing's version; a matching `If-None-Match` (weak or in a list)
is answered 304 from the artifact's metadata, before anything is reconstructed.
The URL is stable, so browsers revalidate it, and the web and mobile libraries
request at most four pictures at a time. A card that cannot get one, or gets one that
doesn't draw, keeps its glyph. Other types show their type glyph (and a file's extension).
The mobile app draws Site previews the same way in an isolated web view (incognito on iOS, third-party cookies off on Android), captures
each once per version and theme, and caches the image on the device, replacing
the Site's earlier versions (a page that never reports is tried again later). Sign-out deletes the images, empties the in-memory
page and picture caches, and discards captures still in flight.
Previews load only near the viewport. A Gallery | List toggle in the toolbar
switches to flat rows and is remembered in the browser
(`opengeni:artifact-library:view:v1`). Both views keep the type tabs, title
search, and a Filter menu for archived items and sorting. The session panel
uses the same catalog with a source-session filter. Both open the existing
type-specific viewers. Published files use `/workspaces/:workspaceId/artifacts/files/:artifactId`.

In the session panel a plain click on an image or file opens the artifact
viewer (`artifact-viewer.tsx`): one window-sized dialog that steps through
exactly the artifacts the panel lists, in its order, so search, filters and
sorting carry over. Previous/Next in its header, Left/Right, or a touch swipe
step without wrapping; the header shows "3 of 23", the title, Download for
images and the row's ⋯ menu (whose Open still opens the artifact in the panel);
Escape closes it. Neighbouring images preload through the retained-image
cache. Sites, documents, spreadsheets and presentations keep opening in the
panel on click, and show their embedded preview when the viewer steps onto
them, where arrow keys stay with the content. The workspace library keeps its
URL-based browsing on artifact pages (below). Chat images keep the timeline
lightbox, which already pages through every image in the conversation.
The viewer follows the list as it changes: an artifact that leaves it (archived
or deleted) closes the viewer, and pinning one moves it to the top of the list,
so its position number changes.

Images in the viewer and in the chat lightbox share one zoom surface
(`components/zoom-pan-image.tsx`, geometry in `lib/zoom-pan.ts`). An image
opens fitted to the window, enlarged up to 2x when it is small. Cmd/Ctrl + plus
and minus, Cmd/Ctrl + wheel, a trackpad or touch pinch and the −/+ buttons zoom
around the pointer (or the centre) from actual size or the fitted size,
whichever is smaller, up to 800%, with the percentage between the buttons;
Cmd/Ctrl + 0 or Fit fits again, and a click
toggles fitted and actual size at the click point. A zoomed image pans by
dragging or scrolling. The image is laid out at its zoomed pixel size on whole
pixels, and from 200% its pixels are drawn crisply rather than smoothed. Each
step to another image starts fitted. While an image is on screen the zoom keys
are claimed before the browser or the desktop app's View menu sees them, so
they zoom the image rather than the window; elsewhere window zoom is unchanged.

Workspace-library tabs, search, sorting and archive filters travel in the URL
when opening a viewer. The Artifacts back link and browser Back return to that
same query, with the library's scroll position and loaded pages restored in the
current browser app session. Gallery/List remains the remembered browser choice.
Previous/Next and Left/Right browse that filtered catalog order without wrapping;
Next loads another catalog page when needed. Sibling navigation replaces the
viewer history entry, so browser Back still returns directly to the library.
Cold-cache viewers load cursor pages until the current artifact is found or the
catalog ends. Returning libraries wait for retained pages and successful loads
before restoring their saved scroll position.
Shortcuts leave editors, dialogs, menus and embedded content alone. Direct links
without library context and embedded session viewers do not acquire a workspace
browsing sequence. A full reload preserves URL filters, not in-memory positions.

Images load from retained storage, not the compute filesystem. Image publication
results are primary chat output and reuse the retained-image viewer/lightbox.
Agents should still include `![Description](artifact:<artifactId>)` in their
answer when presenting an image. The reference pins the published bytes: changing
or deleting the source file does not change the delivered image. Repeating the
same sandbox path/content publication reuses its identity; changed bytes produce
a distinct immutable output.

`sandbox_file_publish` reads from the active session filesystem, not a fixed
managed-sandbox alias. The session's own agent, and any caller allowed the
session's terminal (`terminal:attach`), publishes any file that session's shell
can read: an absolute path as given (for example scratch output in `/tmp`), or a
relative path from the resolved root (`/workspace` on managed sandboxes, or the
actual host-native root on a Connected Machine, including Windows drive/UNC
roots). The file is read through the box's own shell on a managed sandbox and
at its host path on a Connected Machine, so publication never reaches more than
that shell already can. Other callers, who cannot run the shell, keep the
workspace scope of their file reads: traversal and paths outside the active
root are rejected. The receipt preserves the canonical source path. A file
inside the root keeps its root-relative identity whichever way it is named, so
existing publication identities remain unchanged. Older clients
whose receipt validator assumes `/workspace` need the matching contract update
to recognize native-path receipts.

Published-file links use `[Open file](artifact:<artifactId>)`; the console resolves
them to the authenticated file page and opens the session artifact panel. Inline
`![Preview](artifact:<artifactId>)` selects image, video, audio or PDF presentation
from retained metadata. Other formats show file details/download through the same
artifact link. HTML files remain non-executable. Source navigation continues to
use `sandbox:` and the workspace inspector; it does not publish a file.

The console permits validated `fromSession` return context when opening canonical
artifact links in the panel. Version-specific, foreign-workspace and unknown
query parameters keep their full-page behavior. Embedded `SessionConversation`
hosts can supply `renderMessageText` with `Markdown.artifactHref` and `renderImage`
to connect their own navigation and media surfaces.

New MP4/WebM/OGV and MP3/M4A/OGG/WAV/FLAC sandbox publications carry media MIME
types under a separate media identity namespace. Older binary-typed publications
retain their original metadata and remain downloadable. The retained-file panel and inline chat
also preview these older audio/video files using their saved media filename;
it passes the original receipt to the authorized playback path unchanged.
Inline chat retrieves filename metadata only for generic binary files, checks
workspace and artifact identity, and never infers media from the message label.
Existing non-media publication identities and receipts are unchanged.

Image classification follows the retained file's authoritative content type.
This rolling change preserves the sandbox publisher's existing PNG/JPEG/WebP
format mapping. GIF, AVIF, and SVG are viewable when already retained with a
supported image content type, but binary-typed sandbox publications remain files.
The catalog does not infer a different media type from a filename or rewrite an
immutable publication's metadata.

Library browsing never invokes workspace tools, reaches the Site bridge or wakes
compute; a Site's own JavaScript runs only in the isolated preview described
above. Images have real image previews. Types without a preview, and previews
that fail or stay blank, use a clearly identified type glyph fallback. Existing editable viewers open the current head;
saved Site chat embeds can select an exact version.

Ordinary HTML files remain downloadable files, not executable Site previews.
The existing explicit `opengeni-html` and `opengeni-site` chat blocks continue
through the shared isolated HTML frame and tool bridge. Message-owned inline
HTML is not automatically copied into the library. Publish a Site when that
visualization needs independent discovery and a durable version lifecycle.

Chat previews reserve their display space before loading. Retained chat images
and executable HTML/Site previews start loading near the visible timeline, not
for every offscreen message in the loaded history window. Once activated, they
stay mounted while scrolling so interactive state is preserved. A manual Load
action remains available, and browsers without intersection observation load
normally. Site and inline-HTML chat viewports have bounded fixed heights; larger
content scrolls inside the preview or opens with the full-screen control. Late
content resize messages do not resize the conversation. Loading, failure, and
retry states retain the same chat slot. The Artifacts image detail viewer uses
the available page width and a viewport-height limit instead of the fixed chat
image slot, while preserving the image aspect ratio and expand action.

## Serving user content from the API origin

Every API response that streams user- or agent-controlled bytes (retained
file/image/video and screenshot `/content` ranges, browser and computer frames,
editable-artifact export downloads, and the Company Brain and workspace-state
exports) uses the shared headers in `apps/api/src/http/user-content.ts`:

- `Content-Security-Policy: default-src 'none'; ...; sandbox`, so a directly
  opened file is a sandboxed document with no script, form, popup, or network
  capability. Audio and video use `sandbox allow-same-origin` (never
  `allow-scripts`) so the browser's media player can re-fetch its own URL.
- `Cross-Origin-Resource-Policy: same-origin` and `X-Content-Type-Options: nosniff`.
- `Content-Disposition: attachment` only for active markup types (HTML, XML
  dialects including SVG, multipart), so opening one downloads it instead of
  rendering attacker-authored markup on the app origin. Images, media, PDF and
  text stay inline (a directly opened PDF still renders in Chrome's viewer
  under the bare `sandbox` policy). The filename carries an ASCII fallback plus
  an RFC 6266 `filename*` for names the fallback would change.

The console never navigates to these routes; its previews read bytes through
the SDK and render them in app-owned elements, so the headers do not change
in-app viewing. Site `/html` responses keep their own `sandbox allow-scripts`
policy (an opaque origin), add the same CORP and `nosniff` headers, and are
attachments: clients fetch the HTML and render it in their own frame, so a raw
`/html` URL never runs a publisher page at an app-origin URL. A new route that
returns stored bytes must use the same helper;
`apps/api/test/user-content-headers.test.ts` fails until a new raw route body is
classified.

Signed object-storage GET URLs follow the same rule through
`userContentSignedGetUrlOptions`: for active markup (file and document
downloads, Knowledge originals, the files MCP, and Site HTML downloads) the URL
carries a signed `Content-Disposition: attachment` response override
(`response-content-disposition` on S3-compatible and GCS, `rscd` on Azure).
The storage endpoint is not always a separate site: local development serves
Garage from loopback, and a preview may route the bucket path on the app
origin. URLs that only a machine fetches (browser-controller file authorities,
workspace capture manifests and files stored as JSON or octet-stream) are
unchanged.

## Boundaries and compatibility

- No new image storage provider or second HTML execution path.
- No migration of editable content into a universal artifact table.
- No change to existing Site, editable-artifact, or retained-content API URLs.
- Historical unassociated sandbox files are not recovered by parsing storage
  keys or replaying tool history. Republishing a still-available source file
  establishes its publication metadata.
- Retained content retrieval failures remain explicit; the UI does not silently
  fall back to starting a sandbox.

See [architecture](architecture.md), [artifact engine](artifact-engine.md),
[artifact collaboration](artifact-collaboration.md), and
[inline HTML and chat previews](embedding-authority-internals.md#inline-html-and-chat-previews).
