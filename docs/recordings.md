# Recordings

A recording is a captured conversation, such as a meeting, an interview or a
site walk. It has one or more audio tracks, immutable transcript versions,
editable speakers and a people directory. The Opengeni app shows recordings
as Meetings; products can present them however they like.

Recording is bot-free: the person's own device captures the audio. Nothing
joins a call.

## Visibility

A recording is either `private` (Only me) or `workspace` (everyone in the
workspace), with the same rules as private and shared chats. New recordings
are `private` unless the workspace sets `settings.recordings.defaultVisibility`,
and a product may always pass `visibility` explicitly. Anyone who can see a
recording in the workspace that stores it may rename it, edit speakers and
text, re-run its transcript and switch the shown version. Only the person who
recorded it may upload, finish, share, unshare or delete it.

A person's own meeting stored in their Personal workspace can be shared with
one of their team workspaces of the same organization:
`PATCH …/recordings/:recordingId` with
`{ visibility: "workspace", sharedWorkspaceId }`, from any workspace where the
meeting works for them. The target must be a non-personal workspace where they
can start chats (400 otherwise); a meeting stored in a team workspace can be
shared only with that workspace (409 for another). The meeting stays stored,
billed and retained in the Personal workspace; `sharedWorkspaceId` on the
recording names the workspace it is shared with. Everyone in that workspace
lists and opens it (transcript, notes, speakers, Ask about it) and agents
there find it with `meetings_search`, read only: changes return 403 for anyone
but the owner. Like any meeting shared with that workspace, whoever may read
its shared meetings (an API key, a delegated token or an app's own users)
reads it too. A workspace id in `sharedWorkspaceId` implies
`visibility: "workspace"`, and `{ visibility: "private" }` unshares it;
sharing it again names the workspace. Deleting the meeting removes the
share. While the owner is not a member of the workspace it is shared with, it
isn't shared there (their Share menu shows Only me); it is again if they
rejoin, unless they chose Only me. Chats that wrote its notes stay the owner's. In
the React Meetings page this is the **Share** menu ("Only me" or one of the
owner's team workspaces where they can start chats), when the host passes
`reachWorkspaces`.

A recording is stored in the workspace it was recorded in, and a shared one
stays there. A signed-in person's (`user:`) own Only me meetings are theirs
across their organization, where they turn them on. An Only me meeting always
works in the workspace that stores it and in its owner's Personal workspace;
`reachWorkspaceIds` lists the owner's other workspaces of the same
organization where it also works, and `null` means every workspace they
belong to, new ones included. A new meeting starts with an empty list;
meetings recorded before the list existed are `null`, so they keep showing
everywhere they did. Only the owner changes it, with
`PATCH …/recordings/:recordingId` and `{ reachWorkspaceIds }`, from any
workspace where they can change the meeting; each id must be a workspace of
the organization they belong to (400 otherwise), and the storing workspace and
their Personal workspace are dropped from the stored list. In the React
Meetings page this is **Available in…** in the meeting's menu, when the host
passes `reachWorkspaces`. Turning it on somewhere never shares it: there too,
only its owner and agent turns they start can use it. Shared meetings ignore
the list.

Every workspace where a person's Only me meeting works lists it in
`GET …/recordings` (and agents acting for them find it with
`meetings_search`), marked with `sourceWorkspace` (`{ id, name }`, the
storing workspace; `recordedIn` for agents). It opens in place: every
`…/recordings/:recordingId` route reads and changes them in the storing
workspace, as the person, so transcript, notes, speakers and re-runs work from
any of those workspaces, and the React Meetings pages label them with where
they were recorded. The request must hold the same access in the storing
workspace that the route needs (the person's role there, and an API key's or
delegated token's workspace scope); without it the meeting is not found.
Re-runs are billed and checked against the allowance of the storing workspace.
Sharing one in its storing workspace (`visibility: "workspace"` without
`sharedWorkspaceId`) is done in the storing workspace and returns 409
elsewhere. An app's own users (external users) keep their meetings
in the workspace that stores them, and `externalRef` lists only this
workspace. Nobody else's Only me meetings and no shared ones cross
workspaces except a meeting shared with a team workspace as above, nothing
crosses organizations, and a person who leaves the storing workspace or the
organization no longer sees them elsewhere.

## Language

A meeting is transcribed in `transcription.language` when the create request
names one, else in the workspace's `settings.recordings.language`; `null`
asks the model to detect it even when the workspace names one. Leave the
language out to use the workspace's. `GET …/recording-models` returns the
workspace's as `language` (null detects), and the React recorder starts on it
unless the host passes `defaultLanguage`. Naming the language matters for
close languages: without it, Norwegian can come back as Danish or Swedish.

## Names

Nobody has to name a meeting. Each recording keeps where its `title` came
from as `titleSource`, and a title from a better source replaces one from a
weaker source, in this order:

1. `person`: someone typed or chose it, at start (`title` on create) or by
   renaming it (`PATCH …/recordings/:recordingId`). Nothing replaces it.
2. `calendar`: the event on the owner's own connected calendar that the
   recording is of, read from the owner's personal Google Calendar
   connection (when the deployment enables Google Calendar) and Outlook
   Calendar (Microsoft Graph with a `Calendars.Read` or `Calendars.ReadWrite`
   grant) when no person named it. It skips all-day, out-of-office,
   focus-time and working-location events, ones the owner declined or that
   were cancelled, and private or confidential ones, whose names must not
   reach a meeting others may see. It is decided twice:
   - When the recording is created: an event under way, the one that started
     last, but only when no other event starts within ten minutes. The
     recorder shows the name once the server has it (`serverTitle` in the
     upload status). Capture runs before the server has the recording, so
     this never delays recording.
   - When it is finalized, if nothing named it yet: the event at least half
     of the recording fell in, or one that began within ten minutes of its
     start and at least half of which it covered (a short meeting joined
     early that ran over); the one it overlapped most. So a meeting joined a
     few minutes early gets its event's name, and a quick call that ended
     before the next meeting began never does.

   With `callApp` on create (the app the call is in, such as "Slack" or
   "Zoom"; the desktop app sends it for call apps but not browsers), an
   event whose links all join other services (Google Meet, Zoom, Microsoft
   Teams or Webex) never names the meeting: a Slack huddle during a Google
   Meet meeting stays a Slack huddle. Each lookup is bounded to three
   seconds and any failure leaves the title as it was. A create request with
   `calendarEvent` (`{ provider: "google" | "microsoft", id }`), such as a
   meeting joined from the desktop app's reminder, prefers that event when
   it is on the calendar then (a private one names nothing, never another
   meeting). Opengeni keeps `calendarEvent` in the recording's `metadata`,
   and both with the recording, apart from its metadata, so a product
   replacing its metadata never changes how the meeting is named. Only the
   finalize that ends capture names it, and only with the recorder's
   `endedAt`; the name is saved together with the end of capture, so the
   transcript and notes start under it. A repeated finalize, one without
   `endedAt`, or a recording created by an earlier release leaves the name
   alone.
3. `conversation`: written with the meeting's notes. The built-in summary
   (below) passes a short name to `meeting_notes_save` as `title`, in the
   meeting's language; it is kept only while the title is from a weaker
   source. Any agent saving notes may pass one under the same rule.
4. `app`: a guess by the recording app, such as "Zoom meeting" from the
   desktop app's call detection (`titleSource: "app"` on create).
5. `default`: none was given. The server stores `Recording 2026-10-30 13:51
   UTC`, and the React pages show it as the viewer's local "Meeting, 30 Oct,
   13:51".

Rows from before `titleSource` existed (migration 1132) are `person`, so
nothing renames them. Meeting window and browser tab titles are not read:
on macOS that needs the Screen Recording or Accessibility permission, which
the recorder otherwise never asks for, and most call apps' titles don't name
the meeting.

## Capture contract

Clients record locally first, so a dropped connection, a reload or a crash
never loses audio.

1. `POST /v1/workspaces/:workspaceId/recordings` with a client-generated
   `recordingId` and its tracks. Repeating the call returns the same recording.
   Track sources are `microphone`, `system` (computer audio), `mixed` and
   `upload`. Audio is Opus in WebM (about 32 kbps per track) or AAC in MP4.
2. While recording, cut each track into chunks (a `MediaRecorder` timeslice
   of a few seconds works well) and keep them on the device until uploaded.
   For each batch of up to 50 chunks, `POST …/recordings/:recordingId/uploads`
   with each chunk's number, size, SHA-256, start time and duration. The
   answer gives a presigned `PUT` URL and headers per chunk, or
   `uploaded: true` when the server already has it.
3. `PUT` each chunk's bytes straight to storage, then
   `POST …/recordings/:recordingId/chunks/complete`. The server checks each
   object and answers which chunks are uploaded and which are still missing.
4. When capture ends, `POST …/recordings/:recordingId/finalize` with every
   track's chunk count. Finishing again is harmless. Finishing always ends
   capture, even when the transcript can't be paid for: when the workspace
   picked no model and the automatic one would be refused for credits, a
   model that costs the payer nothing (a connected subscription or the
   workspace's own key) transcribes it instead; otherwise version 1 fails at
   once with the refusal's code (`insufficient_credits`,
   `allowance_exhausted` or `monthly_model_cost_limit`), and
   the meeting can be transcribed again once that is fixed.

The SDK's `RecordingUploader` keeps a recording's chunks on the device until
the server has them, and resumes on the next start of the app, or when a
page creates the uploader again. A failure retrying can't fix stays in its
status as `failed`, with the chunks kept; `retry(recordingId)` tries it again,
and the React recorder offers that as **Try again** on the meeting's page.
Storage refusing the upload (an HTTP error from the presigned `PUT`, or a
cross-origin refusal, which reaches the page as a failed fetch) is retried
the same way and never drops a chunk. While it retries, the status's
`retryingWhileOnline` says whether anything answered: true for an HTTP error,
or for storage that couldn't be reached right after the API answered; false
when nothing did. `uploadWait` in `@opengeni/react/recordings` turns that and
the browser's `navigator.onLine` into `offline` or `blocked`, so the recorder
says Offline only when the device is, and "Can't upload right now" (the audio
is kept on this device and keeps retrying) otherwise.

Chunk start times are milliseconds from the recording's start. A new capture
session on the same track (after a reload, say) simply continues the chunk
numbering; the worker places each session at its own start time.

A track's `unrecorded` lists the stretches of the recording it has no audio
for, worked out from those start times when the recording is finalized:
before its first chunk, between capture sessions (a microphone unplugged
and plugged back in), and after its last chunk while another track went on
(tab sharing ended), with `endMilliseconds: null` for one that runs to the
end. Stretches under two seconds are left out. Meetings finalized before this
existed get theirs when they are next transcribed. The transcript shows each
as a line where it starts ("Ingrid's microphone wasn't recording from 17:39 to
45:35"), naming the person when the track carries one named voice. Where every
track is silent at once it says "Nothing was recorded", and no turn runs across
a stretch, so a missing voice doesn't read as words the model missed.

### When the device never comes back

A recording stays `capturing` until the device recording it finalizes it, so
a phone that was lost, wiped or signed out leaves it capturing. After seven
days with no new audio, the retention sweep ends it. A dictation is deleted
with its audio. A meeting keeps, per track, the uploaded chunks from the first
up to the first one missing, drops the rest, and becomes `failed` with
`errorCode` `capture_interrupted`, or `no_audio_received` when no audio
arrived. It gets no transcript on its own: its owner can transcribe the part
that arrived with the usual re-run (the meeting page offers it as **Transcribe
what arrived**); one with no audio answers 409 `no_audio_received`. If the
device does come back later, its uploads answer 409 `not_capturing` and its
finalize 409 `already_finalized`; the SDK's uploader takes either as finished
and lets its local copy go.

## Importing a transcript

A meeting can also start from a transcript that already exists, for example
one exported from another meeting tool, or a fixture for tests: no audio, no
upload and nothing to pay for transcription.

`POST /v1/workspaces/:workspaceId/recordings/import-transcript` takes the
same permission as creating a meeting (`sessions:create`) and needs the
person's consent to share with AI providers, since the meeting's notes are
written from it. It makes meetings only, never dictations.

```json
{
  "recordingId": "8b2f…",
  "title": "Planning call",
  "startedAt": "2026-03-02T09:00:00.000Z",
  "visibility": "workspace",
  "externalRef": "other-tool:42",
  "metadata": {},
  "language": "en",
  "segments": [
    { "startMilliseconds": 0, "endMilliseconds": 3500, "speaker": "Ana", "text": "Morning, everyone." },
    { "startMilliseconds": 4000, "speaker": "Ben", "text": "Then we ship on Friday." }
  ]
}
```

- Everything but `segments` is optional. `visibility` defaults to the
  workspace's recording setting, as for a new meeting; without a `title` the
  meeting is named after when it started; `language` is an ISO 639-1 or
  639-3 code.
- `segments` holds 1 to 20,000 segments, each with a whole
  `startMilliseconds` from the meeting's start, an optional
  `endMilliseconds` no earlier than it, an optional `speaker` name (1 to 200
  characters) and its `text` (1 to 10,000 characters). Together the texts may
  be at most 2 MB; a larger transcript is refused with a 400. A segment
  without an end ends where the next one starts, and the last one after
  about as long as its words take to say (400 ms a word).
- Pass a `recordingId`: importing the same id again returns the existing
  meeting with `200` instead of `201`, so a retry never makes a second one.
  An id another recording already uses is a `409` (`recording_id_taken`).

The meeting is `ready` at once, lasts until its last segment ends, and has no
tracks. Its one transcript version is complete and current, with
`providerId: "import"` and `model: "text"`: that pair is how clients tell an
imported meeting apart (`recordingTranscriptImported` in
`@opengeni/contracts`), showing "Imported transcript" where a model's name
would be, and no player. Each distinct speaker name becomes one speaker,
labelled `imported:1`, `imported:2`, … in order of first appearance and
named as given, as a person would name them; a segment without a speaker
has none. Names, speakers and segment text can be corrected as in any other
meeting. The import sends `recording.started`, `recording.finished` and
`recording.transcript.ready` (see [Events](#events)), and its notes are
written as a recorded meeting's are (see [Built-in summary](#built-in-summary)).

An imported meeting has no audio, so it can't be transcribed again:
`POST …/transcripts` answers `409` with the code `no_audio`.

In the SDK it is
`new OpenGeniRecordingsClient(client).importRecordingTranscript(workspaceId, body)`.

## Embedding

Products do not need to implement the capture contract by hand.

`@opengeni/sdk/recordings` is the headless layer for any JavaScript host:

- `OpenGeniRecordingsClient` wraps every recordings route:
  `new OpenGeniRecordingsClient(client).listRecordings(workspaceId)`.
- `RecordingUploader` stores each chunk in a local `RecordingChunkStore`
  before anything else, uploads it straight to storage, confirms it, and
  finalizes once capture stops. It retries through network loss with backoff,
  re-reserves expired or refused URLs, and `resume()` finishes recordings an
  earlier page or app run left behind. A cross-tab Web Lock keeps it from
  finishing a recording another tab is still capturing.
- `createIndexedDbRecordingChunkStore()` is the browser store (it asks the
  browser to persist it); `createMemoryRecordingChunkStore()` is for tests.
  Other hosts implement the small `RecordingChunkStore` interface over their
  own storage, for example a React Native file system.
- `createBrowserRecorder()` captures the microphone and, where the browser
  can share it (Chromium on desktop), a tab's or the system's audio, each as
  its own track, with `MediaRecorder` chunks every 5 seconds, input levels for
  a meter, pause and resume, a screen wake lock on phones and an extra flush
  when the page is hidden. A microphone whose device goes away is opened
  again and records on in the same track. So is one whose `MediaRecorder`
  fails (`error`) or hands over no audio for six timeslices (30 seconds by
  default) without any event saying so: its input is let go first, and a
  recorder that does not report stopped within 5 seconds is given up on.

`@opengeni/react/recordings` builds on it with hooks: `useRecorder` (capture
plus background upload; recovers leftovers on mount), `useRecordings` (list
with paging; polls while any is processing), `useRecording` (one recording
and its versions, with rename, share, re-run, switch version and delete),
`useTranscript` (every segment of a version, with speaker naming, moving a
segment to another speaker and text edits), `useRecordingPeople` and
`useRecordingModels`. The hooks use the provider's SDK client, or an explicit
`recordings` client such as a host proxy that implements only the methods the
mounted hooks call.

A host that serves the API from its own origin with
`createSessionProxyHandler` forwards the recordings routes as they are. A
custom proxy, or a test double of one, must answer them with the API's own
shapes or with an error: `GET …/recordings` (including
`?purpose=dictation`, which every composer with voice input reads to offer
saved dictations) answers `{ recordings: [...], nextBefore }`, so a stub with
no recordings answers `{ "recordings": [], "nextBefore": null }`.
`listRecordings` rejects any other success body (another route's body,
`{ items }`, `{}`) with `OpenGeniApiError` code `invalid_response`: a
meetings list shows its error, and the composer simply offers no saved
dictation.

`@opengeni/react/meetings` is the ready-made UI on those hooks, the same one
the console uses:

- `MeetingRecorderProvider`: mount it once above the routes, and above
  anything that unmounts when the person switches workspace, so a recording
  keeps going while the person moves around. A recording stays with the
  workspace it started in until it stops, even when `workspaceId` changes or
  is null for a while; then the recorder moves to the workspace shown. In
  the desktop app it also carries out the choices on the app's call card
  ("Record this meeting?"); pass `onOpenMeetings` and `onOpenMeeting` to say
  where those open. `onOpenMeeting` gets the meeting's workspace, which may not be the
  one shown, and `MeetingsListPage` uses it to open a recording made in
  another workspace after Stop. A host that mounts it above sign-in passes
  `scope`, such as the signed-in person's id: a new value ends a recording
  at once, and `scope={null}` (nobody signed in) records nothing. A host
  without an `OpenGeniProvider` above its routes passes its SDK `client`,
  and `workspaceId={null}` until it knows the workspace.
- `MeetingsListPage`: the recorder plus the searchable list. Pass
  `externalRef` to show only the meetings that belong to something of yours,
  such as a project, and to give new recordings started there the same id;
  `notice` for a line shown before every start, such as a reminder to tell
  the people present; `liveTranscript={false}` to not offer the live preview
  even when a live model is connected; `recordingOff` to show why this person
  can't record here instead of the recorder, such as a setting an
  administrator has to turn on, while the meetings stay listed; and
  `header={false}` when the list sits inside a page of your own. To make the
  list's empty and error states match your other lists, pass
  `renderEmpty({ query, recordingOff })` and
  `renderError({ error, retry })`; without them the page shows its own.
- `MeetingDetailPage`: one meeting, with its player, speaker naming,
  versions and sharing, and Summary · Transcript · Notepad tabs under the
  title. It opens on Summary when the meeting has written `notes`, otherwise
  on Transcript, whose turns read as speaker bubbles. `details` adds your own
  lines beside the transcript, such as the project it belongs to. `onAsk`
  adds "Ask about this meeting" under Summary and Transcript and receives the
  meeting id and the question; the console starts a chat with the meeting
  attached and the question as its first message. While this device records
  the meeting (Take notes opens it), the page has no tabs: it shows the
  recording's clock with Pause and Stop, the notepad and the live preview;
  after Stop it reads Transcribing. Audio uploads while it
  records, so neither page says Uploading: a meeting still being recorded
  elsewhere reads In progress, and only a lost connection or a refused upload
  is called out. `meetingHereStatus` in `@opengeni/react/recordings` is that
  rule for a host's own pages.
- `MeetingDefaultsView`: the workspace's meeting settings over plain values
  and an `onSave`.
- The smaller pieces they are built from: `RecorderPanel`,
  `MeetingTranscript`, `MeetingPlayer` and `LiveTranscript`.

To keep the names of transcription models and their providers from the people
who use your meetings, pass `showTranscriptionModels={false}` to
`MeetingsListPage`, `MeetingDetailPage`, `MeetingDefaultsView` and
`RecorderPanel`, and `showTranscriptionModels: false` to `useMeetingView` and
`MeetingsList` in `@opengeni/react-native/meetings`. It is `true` by default.
With `false`:

- a transcript version shows its number, date and language, or that it was
  imported, never a model's name or id;
- Transcribe again asks only for the language and the number of speakers and
  sends no model, so the server uses the workspace's default;
- transcription, upload and recorder errors say what to do without naming a
  model or suggesting another one, and don't quote the server or provider;
- the settings leave out the choice of model. What the workspace chose stays.

It only changes what these components show. The recordings API still returns
the names. When a page can't load, `renderError` and the built-in error's
technical details still get the original error.

The pages navigate through callbacks (`onOpen`, `meetingHref`, `onBack`), so
any router works. `@opengeni/react/testing/meetings` has an in-memory
recordings client with meetings in every state, for previews and tests.

### In your own desktop app

A browser records other people in a call only from a shared tab. A desktop
app can record everything the computer plays, which includes the call, as its
own track and without a prompt. The Opengeni desktop app does this, and so can
any Electron app that shows Opengeni's meetings, with `@opengeni/desktop`:

- Bundle the helper that records it. Each Opengeni desktop release
  (`desktop-v*` on GitHub) attaches it per platform, for example
  `opengeni-audio-capture-mac-arm64` and
  `opengeni-audio-capture-win-x64.exe`. `SHA256SUMS` lists their checksums,
  so pin them in your build. Ship it as an extra resource (electron-builder's
  `extraResources`); on macOS your app signs it with the rest of the bundle.
- In the main process, start the captures and answer the preload's calls:

  ```ts
  import {
    handleSystemAudioIpc,
    SystemAudioCaptures,
    systemAudioHelperName,
    systemAudioUsable,
  } from "@opengeni/desktop/system-audio";

  const helperPath = join(process.resourcesPath, "audio-capture", systemAudioHelperName());
  const captures = new SystemAudioCaptures({
    helperPath,
    excludePid: process.pid, // leaves your app's own sounds out
    excludeBundlePrefix: "com.example.app", // and, on macOS, its helpers'
  });
  handleSystemAudioIpc({ ipcMain, captures, allow: (event) => assertYourWebApp(event) });
  // Pass systemAudioUsable(helperPath) to the preload, for example as an argument.
  ```

- In the preload of your web app's window, when the main process says it is
  usable, call `exposeSystemAudio()` from `@opengeni/desktop/preload/system-audio`.
  It defines `window.opengeniSystemAudio`, and the meeting recorder then
  records computer audio there instead of offering a tab's.
- On macOS (14.2 and later) add `NSAudioCaptureUsageDescription` to the app's
  `Info.plist`; the person allows it once, under Screen & System Audio
  Recording. Windows needs version 10 2004 or later, and Linux a PulseAudio or
  PipeWire sound server.

Inside an Electron app that doesn't, the recorder offers no tab audio, because
Electron shows no share picker of its own.

The same app can offer to record calls, as the Opengeni desktop app does.
When Zoom, Teams, Slack, Webex, FaceTime, Discord or a browser starts using
the microphone, a small card in the top right corner of the screen asks
"Record this meeting?"; when the call being recorded ends, it asks whether to
stop. The card is the app's own window, above full-screen apps and without
taking the keyboard, so Focus and Do Not Disturb don't hide it the way they
hide notifications. A question to record goes away after 45 seconds, unless
the pointer is on it. It uses the same helper, which tells which apps use the
microphone without asking for any permission:

```ts
import {
  createMeetingDetection,
  handleMeetingDetectionIpc,
} from "@opengeni/desktop/meeting-detection";

const meetings = createMeetingDetection({
  helperPath, // the same helper as above
  appId: "com.example.app", // so your app's own microphone isn't a call
  dataDir: app.getPath("userData"), // where the person's on/off switch is kept
  logDir: app.getPath("logs"), // meeting-detection.log: what it asked and when
  iconPath: join(process.resourcesPath, "icon.png"), // shown on the card
  words: () => cardWordsIn(currentLanguage()), // English by default
  reveal: () => showYourWindow(), // the person chose Record or Stop
});
handleMeetingDetectionIpc({ ipcMain, detection: meetings, allow: (event) => assertYourWebApp(event) });
app.whenReady().then(() => meetings.start());
app.on("will-quit", () => meetings.stop());
```

In the preload, call `exposeMeetingDetection()` from
`@opengeni/desktop/preload/meeting-detection` next to `exposeSystemAudio()`.
It defines `window.opengeniMeetingDetection`: `MeetingRecorderProvider`
starts recording when the person chooses Record and stops when they choose
Stop recording, and your settings can show the switch with
`getDesktopMeetingDetection()` from `@opengeni/sdk/desktop-bridge` (its
`status()` and `update({ enabled })`).

The app asks only once a page that can record has said so: the provider
takes the card's choices while someone is signed in and it has a
`workspaceId` (or a recording is going). So an app nobody can record in yet,
such as one signed out or for an account without meetings, never shows the
card. The app remembers the answer, so after a restart it asks before any
window has loaded; a page that closes doesn't change it, because Record opens
the window again.

It can also remind the person before a calendar meeting, the way a notetaker
does. Pass `calendar` to `createMeetingDetection`:

```ts
calendar: {
  account: () => activeAccount(), // { id } of the signed-in account, or null
  // The account's own workspace; null (or a throw) when it can't be read now.
  upcoming: (accountId) =>
    new OpenGeniRecordingsClient(clientFor(accountId)).listUpcomingMeetings(workspaceOf(accountId)),
  openUrl: (url) => void shell.openExternal(url), // an https join link
},
```

`GET /v1/workspaces/:workspaceId/upcoming-meetings` returns the caller's own
meetings from their connected Google Calendar or Outlook Calendar that start
within twenty minutes (or started up to fifteen minutes ago) and have a Google
Meet, Zoom, Microsoft Teams or Webex link, skipping declined, cancelled and
all-day events: `{ calendar: "connected" | "none", complete, unread?, meetings: [{ id,
provider, title, private, startsAt, endsAt, joinUrl, service, unanswered, source? }] }`.
`complete` is false when a calendar couldn't be read in time, so the list may
miss meetings, and `unread` names those calendars, the way each meeting's
`source` names the calendar it came from; the desktop then keeps the ones it
knew from them. 30 seconds before
one starts, the card says "<title> · Starting now · Google Meet" (a private
event's title is "Private meeting": the card may float over a shared screen) with Join
and start recording and Not now. The card waits for a person who joins a few
minutes in: its line becomes "Started 3 min ago", and it stays until they
choose, a call starts, or the meeting is fifteen minutes under way or ends.
Join opens the link and starts a recording
with that `calendarEvent`, named after it (after the service for a
private event). While another meeting is being recorded the button is Join
and record this one, which stops and keeps that recording first; a recording
started up to ten minutes before the meeting counts as joining it, so there is
no card. Each meeting is offered once, only for the active account, and a
reminder never covers a question to record a call that just started. A
reminder that gives way to the question about the call before it (that call
ended), or to another account, comes back while it can still be used, unless
the person is back in a call by then. The
person turns reminders off with `update({ calendarReminders: false })`;
`status()` also says whether a calendar is connected (`calendar`), so
settings can offer to connect one.

On a phone, `@opengeni/react-native/meetings` has the same pieces for React
Native screens:

- `MeetingRecorderProvider`: mount it once above the screens. It keeps one
  recorder going while the person moves around the app and, with the native
  module, while the phone is locked or another app is in front. Audio is
  written to the phone as it is captured and uploaded in the background. Pass
  a `storeScope` per signed-in account, so unsent audio is only ever uploaded
  with that account's credential; a new `storeScope` ends a recording at
  once. A recording stays with the workspace it started in until it stops,
  even when `workspaceId` changes. A host without an `OpenGeniProvider` above
  its screens passes its SDK `client`, and `workspaceId={null}` until it
  knows the workspace.
- `MeetingsList`: the recorder plus the list. Like `MeetingsListPage` it
  takes `renderEmpty({ recordingOff })` and `renderError({ error, retry })`
  for your own empty and error states; `retry` reloads the list and calls
  `onRefresh`, as pulling the list does. `useMeetingView`: one meeting's
  transcript, player and actions, for a screen of your own.
- Meetings from audio recorded elsewhere. A phone app can't record the other
  side of a phone call, but the phone's own call recording can be brought in:
  on iPhone the Phone app's record button saves the call to Notes, and on
  Android the phone app saves it as a file. The person shares that recording
  (or a voice memo, or any M4A, AAC, WebM or Ogg file) to the app, and it
  becomes a meeting with a transcript and notes. It is saved on the phone first
  and uploaded in the background, like a recording made in the app, and it is
  placed at the time the file says it was recorded. To set it up:
  - Add `audioImport: true` to the config plugin's options. On iOS the app
    then accepts audio documents, so the share sheet offers it. On Android it
    shows under "Open with" for audio files.
  - Mount `useSharedAudioImport({ onImported, onError })` once inside
    `MeetingRecorderProvider`. It takes the file the app was opened with,
    files shared while it runs, and any file iOS left in the app's
    Documents/Inbox before the app could take it.
  - With expo-router, return `sharedAudioRedirect(path) ?? path` from
    `redirectSystemPath` in `app/+native-intent.tsx`. That way a shared file
    opens Meetings rather than an unknown screen.

  `MeetingsList` also has an Import a recording button that does the same
  with a picked file. `useRecorder().importAudio` (React) and
  `uploadRecordingAudio` (SDK) are the same step for a host's own UI.

The SDK client uses the web platform's `crypto` (request ids and upload
checksums), which Hermes doesn't have. Mount the recorder inside
`OpenGeniReactNativeProvider`, or call `installOpenGeniReactNativeEnvironment`
yourself for as long as it is mounted. Otherwise listing and uploading fail
with "Property 'crypto' doesn't exist".

## Live transcript preview

While a meeting is recorded, each track can also be streamed to a live speech
model, so the person recording (and anyone watching the meeting from another
device) can read along. It is a preview: it has no speakers told apart beyond
the tracks, and the recording's transcript replaces it when it is ready. The
recording itself never depends on it; if the preview can't start or drops,
capture and upload carry on unchanged.

`settings.recordings.liveTranscript: true` turns it on by default for the
workspace's recorders; the person recording can still turn it off. It needs a
model with the `live` capability (`GET …/recording-models` lists them; today
ElevenLabs Scribe v2 Realtime at $0.39 an hour of streamed audio, and
gpt-4o-transcribe or gpt-4o-mini-transcribe on OpenAI or Azure OpenAI, and
Amazon Transcribe streaming, billed by the provider on top of the transcript
itself).

A recorder that names no model streams to the deployment's live model:
`OPENGENI_RECORDING_LIVE_TRANSCRIPTION` (`provider/model`, such as
`azure-openai/gpt-4o-transcribe`), else Amazon Transcribe streaming where its
region offers it, else ElevenLabs Scribe v2 Realtime. Boot fails if the
named model is not configured or can't stream. OpenAI Realtime
sends text a stretch at a time, when the speaker pauses, rather than word by
word.

The audio goes straight from the device to the provider, never through
Opengeni, and the workspace's provider key never reaches the device:

1. `POST …/recordings/:id/live-session` with `{ trackNumber }` returns a
   short-lived grant for one track: the `protocol`, where to connect, the
   audio format to send (16-bit mono PCM at `audio.sampleRate`) and
   `expiresAt`. Only the person recording can ask, and only while the
   recording is `capturing`. It answers 409 `credential_unavailable` when the
   workspace has no key for the model; a deployment's own account needs none.
   The optional `?protocols=` query lists the protocols the client speaks,
   comma-separated (`@opengeni/sdk` sends all three). Without it the server
   assumes `elevenlabs.scribe_realtime,openai.realtime`. When the live
   model's protocol isn't listed it answers 409 `not_supported`, not
   retryable, asking for an app update.
   - `elevenlabs.scribe_realtime`: `url` holds a single-use token.
   - `openai.realtime`: a transcription session already set up, with `token`,
     a client secret sent as `Authorization: Bearer`. A browser posts its
     WebRTC offer to `webrtcUrl` and sends the track itself; a client whose
     WebSocket takes headers (React Native) opens `url` and sends PCM.
   - `aws.transcribe_streaming`: `url` is presigned with the deployment's AWS
     identity for one minute. The device sends PCM in binary AWS event-stream
     `AudioEvent` frames and reads `TranscriptEvent` frames back
     ([Amazon Transcribe](./amazon-transcribe.md)).
2. The device connects and sends audio in tenths of a second. A dropped
   connection asks for a new grant; up to 15 seconds of audio is held
   meanwhile and sent once it is back (not over WebRTC, which streams the
   track live).
3. Finished stretches of text are saved with `POST …/live-segments`
   (`{ trackNumber, streamedMilliseconds, segments }`, at most 100 per call).
   A segment number sent again keeps its first copy, and the streamed time
   (only ever raised) prices the track's `live.costUsd` at list price.
4. Other viewers read them with `GET …/live-segments?after=<sequence>`, which
   returns the new segments, the `after` to pass next time, and `ended` once
   the transcript is ready. The saved live text is deleted then.

### Live transcripts charged in credits

A live model the deployment pays for (OpenAI or Azure OpenAI Realtime on the
deployment's key) costs credits while credit billing is active. The payer is
admitted before the grant is minted, so without credits `live-session`
answers 402 ("Live transcript needs credits. Add credits to continue."), a
usage limit 402 or 429, and credits turned off or an unidentified payer 403
`policy_blocked`; the recorder stops asking. A live model with no credit
price is listed `available: false` with `unavailableReason: "unpriced"`, and
`live-session` answers 503 `model_unavailable` with `retryable: false`.
Accounts on legacy billing (`OPENGENI_BILLING_LEGACY_ACCOUNT_IDS`) are
neither admitted nor charged, and see no price for live-only models.

Each `live-segments` save charges the track's audio from its charged mark
(`recording_tracks.live_charged_milliseconds`) to its stored streamed total,
at the model's voice price, as one unit named by both ends. The unit's usage
receipt is recorded and the mark moved in the save's own transaction, with
the text: overlapping saves (a retry after a lost response) wait on the
recording's lock and charge only what the one before left, and a receipt
that fails fails the save, which the recorder retries. The credit debit
follows the commit with the same idempotency key; one that fails is applied
from its receipt when the meeting is finalized, or by the workspace's next
voice admission (dictation, voice input or another live session), within 3
days. When the recorder stops, its last save is retried a few times, so the
end of a meeting is charged too.

`live.costUsd` is the list price of everything streamed, and
`live_charged_cost_usd_micros` the list price of the part charged in credits;
a usage allowance that prices unbilled use counts only the rest, so charged
audio never counts twice (also when a track switches to a model not charged
in credits). Audio streamed to a model not charged in credits moves the mark
too.

The audio goes from the device straight to the provider, so the charged
duration is the recorder's own `streamedMilliseconds`, not something the
server measured. The ledger records it with basis `client_reported_duration`.
The server only lets the total grow, so retries and late saves never charge
twice. The recorder reports its total about every minute while streaming
(text or silence), when it pauses and resumes, and before asking for another
session. A track charged in credits is bounded by those reports, with time
measured between them so a pause never counts:

- Of the time up to a report of more audio, at most that audio plus a minute
  counts against the track (and at most 3 minutes), so a pause the recorder
  didn't report doesn't count either; the time up to a report of no more
  audio (a pause, or a session that never connected) doesn't, and a session
  never reported on before the next request counts all its time up to that
  request.
- A track gets no more sessions once that time is ahead of its reported
  audio by more than 10 minutes plus a quarter of it, once 4 of its sessions
  went unreported, or after 20 sessions plus one for every 5 minutes it
  reported (at most 100).
- A provider session runs at most an hour (OpenAI and Azure end it then), so
  time counts only within an hour of the latest session's start, and the
  recorder asks for no new session while paused: a long pause counts at most
  what is left of that hour, however long it lasts.
- A session counts all it could run (its hour) up front against the
  person's day. Each report, or the next request, swaps that for the time
  the session actually left unaccounted plus what it could still run, so a
  session nobody reports on, or one abandoned with a new recording, costs its
  whole hour; a refusal leaves it counted, and a session the provider never
  started gives it back. When a meeting ends, what its sessions could still
  run stays counted, as the server can't tell a stopped recorder from one
  still streaming.
- The rest of the time between reports, which no reported audio accounts
  for (pauses, sessions never reported on, and every minute beyond the
  audio reported: the minute of slack is the track's alone, so a recorder
  reporting a trickle of audio doesn't cover the time), adds up per person
  and workspace, by the hour. A session is granted only if the person's
  time in the last 24 hours, with the new session's hour counted, stays
  within 4 hours plus six times the live audio charged in credits in those
  hours; otherwise none of their tracks gets another session until older
  hours drop out of the day. The charged audio keeps an honest day of
  meetings going: a 10-minute meeting on two tracks leaves about 100
  minutes of its sessions counted and charges 20 minutes, which allow 120
  more, so meetings of about 9 minutes or longer never use the day up.
  Session requests of the same person and workspace are handled one at a
  time (as are saves on a session a previous release started, which has no
  hour counted up front), so requests at the same moment can't run over the
  bound. New
  recordings don't reset it. The person is the human behind the request; a
  personal API key or a delegated session acts as them. Organization and
  workspace API keys record no person, so all of a workspace's keys share
  one bound and a new key doesn't reset it (an integration that records for
  its users should act as each user to get each their own). Pauses inside a session count, as the server can't tell
  a pause from audio nobody reported while the provider session is open, so
  a day with more of such pauses than the bound allows (for example a dozen
  20-minute pauses, each shorter than the session's hour, with little audio
  between them) loses the live preview for the rest of it; the recordings
  and their transcripts are unaffected.

A refused grant is a 409 (`live_grant_limit` or `live_streamed_behind`, "The
live transcript stopped for this track. The recording continues and is
transcribed when it ends."); the recording carries on. A session the
provider fails to start isn't counted. An honest recorder isn't refused for
silence, pauses (up to the daily bound) or quick pause and resume cycles.
Accounts on legacy billing, and workspaces with credit billing off, aren't
bounded.

Residual risk, accepted for now: each grant still opens one provider
session (up to the provider's hour) whose audio is only as metered as the
recorder reports.

- A modified client that reports its audio as paused (no more audio) while it
  streams gets at most 4 hours of unpaid audio a day per person and
  workspace (plus six times any audio it paid for) before the daily bound
  stops it.
- The bound is per person and workspace, not per billing account: other
  people of the account (including each external user an organization key
  acts as), and the same person's other workspaces, each have their own 4
  hours, about $1.44 a day each at 6000 µ$ a minute. An account-wide sum
  needs a SECURITY DEFINER database function, which a later release can add
  (granting a new definer function to the runtime takes two releases).
- Pauses inside an open session (shorter than its hour) count, as the server
  can't tell them from audio nobody reported: a day with more of them than
  the bound allows, for example a dozen 20-minute pauses with little audio
  between them, loses the live preview; the recordings and their
  transcripts are unaffected.
- A client that asks for a new session while its earlier ones still run keeps
  each running up to the provider's hour, counted only until the next
  request, so parallel sessions are bounded only by a track's session limits
  (20, plus one per 5 minutes reported).
- The day grows by six times the audio charged in credits, so a client that
  pays for some audio gets six times as much unaccounted: free provider time
  is at most 4 hours plus six times what was paid. Meetings shorter than
  about 9 minutes still leave more of their sessions counted than their
  charged audio allows (a 5-minute meeting on two tracks nets about 50
  minutes), so a day of many very short live meetings can still lose the
  live preview.
- Only time of tracks charged in credits is stored per hour. A session's
  time stays in the hour it began in, so a report or request a day later
  adds nothing to today for it, and a session that runs into the next hour
  leaves the 24-hour window up to an hour early (slightly looser than
  counting each minute in its own hour). Hours older than two days are removed on the
  person's next write in that workspace (skipped while another request holds
  them), not otherwise; they no longer count after a day either way.

Telling an honest pause from a fake one needs a meter the client doesn't
control, for example the server holding each provider session (and hanging
it up on a pause or a new request) or reading the provider's own usage; that
is follow-up work. A modified client that reports invented audio is charged
for it. A save whose receipt never commits, after the recorder's last
retries, leaves that last stretch unpaid, and a debit not reconciled within
3 days stays a receipt without a ledger entry.

Rollout: while pods of the previous release still serve during a deploy,
a live save they handle stores the track's list-price total without moving
the charged mark, so a usage allowance counts that audio at list price, and
the next save on the new release charges it in credits as well. The overlap
is limited to audio saved through old pods during the rollout.

With a `system` track, the microphone's live text is under the recording
owner's name (the person recording sees their own; others see the owner's
person in the speaker directory, which starting such a recording adds them
to, or "Microphone" while no name is known) and the system track's text is
under "Others". A microphone alone is
named by its source, as are tracks of a recording without a `system` track.
The owner's name is the one Opengeni has for them (their profile name or
membership label). An app's own users often have none there, so the app can
send `ownerName` when it creates the recording (`createBrowserRecorder` and
`useRecorder` take `ownerName`; the React recorder sends its `viewerName`);
it names them only while Opengeni has no name and they aren't in the
speaker directory yet. The same name labels their microphone in the
transcript.
Without headphones the microphone also hears the others from the speakers.
The live text leaves out a microphone line when at least two of its words,
and 70% of them, were heard in the system track's text at the same moment
(within two seconds); `withoutLiveMicrophoneEchoes` in
`@opengeni/react/recordings` does this for any live view. The transcript
does it word by word once the recording is done (see Processing).

`createBrowserRecorder({ liveTranscript: true })` and
`useRecorder({ liveTranscript: true })` do all of this and expose the text as
it arrives in `snapshot.live`: per track, its `state` (`connecting`, `live`,
`reconnecting`, `unavailable` or `closed`), the finished `segments` and the
`partial` words still being heard. `createLiveTranscriber` is the same engine
for any other capture source: push 16-bit PCM to it. `useLiveTranscript`
follows a recording from another device.

## Processing

All processing runs in the background worker. It joins each track's chunks
into one seekable file (kept for playback and re-runs), transcribes each
track and stores transcript version 1.

Each transcript has a time budget, counted from when it was asked for and
including waiting and retries: half an hour plus three times the audio's
length, at most twelve hours. Past it the version fails as `timed_out`
rather than staying in progress, and can be transcribed again.
The recording's owner, or whoever asked for the version, can transcribe again
while it is still being made, for example with a faster model: the pending
version fails as `superseded` at once and its worker stops at its next lease
check (every 15 seconds), saving and charging nothing. Anyone else gets
`409 transcript_pending`, as does a replace that lands while the version is
being charged and saved (the worker marks the version `finishing_at` right
before it charges, so a charged version is always kept).
A transcript that is already made and being charged and saved when the
budget runs out is still saved, and a brief database error while saving it
is retried at once.

A track whose speakers don't come from the model (our diarizer finds them,
or the model doesn't diarize) is sent in pieces of at most 20 minutes, four
at a time, even when the model takes hours in one request: a long request is
one long wait, and lost whole when it fails. Each cut falls in the middle of
the longest pause (half a second of quiet or more) in the last quarter of its
window, found in the same pass that finds the track's quiet stretches; with
no pause there, the window is cut at its full length. Pieces overlap by ten
seconds and each word is kept from the one piece it starts in. A track whose
speakers come from the model is still sent whole, since its speakers don't
carry across pieces.

Provider requests are sent again on the provider's own schedule (Azure
Speech: five more times after 2 to 32 seconds). When a piece still times
out after that, the version fails as `provider_timeout` at once, since the
same audio times out the same way; other transient failures (no connection,
server errors, rate limits) are retried by the job a few more times. Each
provider request is bounded by its own timeout only: on Bun, the runtime's
own idle timeout (about five minutes, reported as
`TimeoutError: The operation timed out.`) is turned off with
`timeout: false`, so a slow answer isn't cut off early and misreported as a
network failure.

A retry never pays the provider twice for the same audio. Each piece of a
track is kept with its version the moment the provider answers, before a
text-only model's words are placed, keyed by what was asked: the model, the
language, speaker and vocabulary options, the piece and a hash of the audio.
When a worker is lost (a deploy, a crash) and the version is retried, every
piece already answered is reused, and only the rest are asked for. Kept
pieces are removed when the version completes or fails.

Every track is diarized. When a recording has computer or tab audio (a
`system` track), the microphone is the person recording's, but someone in
the room with them may be on it too. One voice on the microphone is the
person recording. With several, theirs is the voice that matches their
remembered voice when the workspace recognizes voices, else the voice that
spoke the most; the other voices on the microphone are told apart like on
any other track. A microphone alone (a phone, or the web without tab audio)
may hear a whole room, so nobody on it is assumed.
Diarized speakers are numbered across the whole recording, by track and
then by first appearance (`speaker_0`, `speaker_1`, …). Versions made before
this numbered each track on its own, prefixed with the track
(`t1_speaker_0`) when several tracks were diarized.
Without headphones the microphone also hears the others from the speakers,
so the transcript leaves out microphone words that were said at the same
moment in the system track: runs of at least two words that match within
1.5 seconds, with at most two misheard words in a row between them. What the
person recording says, even right after someone else, stays. This happens
before the person recording's voice is picked, so the call's echo never
counts as theirs.
When the chosen model can tell speakers apart, its diarization is used.
Otherwise, or when the request or `settings.recordings.diarizer` says
`ours`, Opengeni tells the speakers apart itself, on the worker's CPU.

### Opengeni's speaker diarization

`apps/worker/speakers` is a small Rust executable, `opengeni-speakers`, that
runs open ONNX models through ONNX Runtime, in two steps.

1. NVIDIA's Nemotron 3 Diarization, a Streaming Sortformer for up to eight
   speakers (OpenMDW-1.1), gives each speaker's probability of talking in
   every 10 ms. Opengeni runs an fp32 ONNX export of one streaming step
   (`sortformer.onnx`, pinned to a revision of a public export of the NeMo
   checkpoint) in the model's offline profile: 27.2 s chunks with 3.2 s of
   what follows, and the model's memory of the recording so far, a speaker
   cache of the frames that best stand for each voice and a queue of the
   latest ones. The mel features and the update of that memory between
   steps (NeMo's asynchronous cache update and compression, with the
   checkpoint's filterbank and learned silence embedding) are reimplemented
   in Rust. Because the model remembers voices across the whole recording,
   there is no separate clustering step that has to guess how many people
   spoke.
2. 3D-Speaker CAM++ "common advanced" (Apache-2.0, about 200,000 speakers)
   embeds each speaker's clean speech, where the model is sure that speaker
   talks alone (above 0.7 while everyone else is at most 0.3, for at least a
   second), up to five minutes per speaker taken evenly from across the
   recording. Over a long meeting the model sometimes starts a second
   speaker for a voice it already knows, so speakers whose voices are alike
   (cosine above 0.8) are joined, unless the request gives the number of
   speakers. With `speakers` or `maxSpeakers`, the likest voices are joined
   until that many are left, speakers with no clean speech first. Each 10 ms
   then goes to the likeliest speaker when it is likelier than not to be
   talking, and the frames become turns. A speaker never clean for a second
   gets its voice from its longest turns.

The CAM++ vectors are also the voice vectors that recognise people in later
recordings: that model tells voices apart best on our phone and laptop
meetings (below), and voiceprints stay in its space, so existing voiceprints
keep matching. The worker image ships the executable in
`/opt/opengeni/speakers`; the models and their licenses are pinned by
checksum and fetched by the control worker (below). Elsewhere, set
`OPENGENI_RECORDING_SPEAKERS_BINARY_PATH` and
`OPENGENI_RECORDING_SPEAKER_MODELS_DIR`; without them only the model's own
diarization is available.

While a meeting is recorded, the control worker scans each track as audio
arrives (a minute at a time, up to five minutes apart in long meetings).
The model goes through only the chunks whose following 3.2 s, and a second
more, have arrived, and the scan keeps its state beside the track's audio
(`scan.bin`, about 0.7 MB: the model's memory and the probabilities so far,
one byte each). The next scan and the final transcript carry on from it, so
after stop only the last few minutes are left. A track scanned in parts
gets exactly the same speakers as one scanned at once. Each scan still
decodes the track from its start, which is cheap next to the model.

A scan checks every five seconds that its meeting is still being recorded.
When the meeting ends mid-scan, the scan stops and keeps nothing: the final
transcript goes through what is left itself, and a scan finishing beside it
would only compete for the CPU. A scan that ends just as the meeting does
deletes what it wrote, since the transcript may already have used and
deleted the scan, and voice features are not kept beside the audio. A
transcript drops the scans once it is settled, made or failed; a re-run
goes through the audio afresh.

The worker logs where each meeting track's time went. The scan line
("scanned a meeting's speakers while it records") and the transcript's
per-track line ("transcribed a meeting track") carry `recordingKey` and
`decodeMilliseconds` or `prepareMilliseconds`, `soundMilliseconds`,
`transcribeMilliseconds` and `diarizeMilliseconds`. They also carry, from
the speaker models' own report, `speakerReusedMilliseconds` (the audio an
earlier scan had gone through), `speakerModelChunks`,
`speakerWaitedMilliseconds` (waiting for memory) and
`speakerRanMilliseconds`.

#### Speaker models in the worker image

The worker image leaves the 794 MB of models out (about 490 MB of each
compressed image, pulled by every turn worker that never uses them). The
release workflows publish the pinned files as one OCI artifact,
`ghcr.io/cloudgeni-ai/opengeni-speaker-models@sha256:<manifest digest>`
(`OPENGENI_RECORDING_SPEAKER_MODELS_ARTIFACT`, defaulting to the pinned
digest; the files are listed in `apps/worker/src/speaker-models/artifact.ts`).
A control worker whose models directory lacks them fetches that digest in the
background at startup, rejects any file whose sha256 or size differs from its
pin, and moves the complete copy into
`OPENGENI_RECORDING_SPEAKER_MODELS_CACHE_DIR` (`/var/cache/opengeni/speaker-models`
in the image) in one rename. The chart mounts a size-limited volume there
(`worker.control.speakerModelsCache`, 2 GiB, with the same ephemeral-storage
request), so a restarted container reuses its copy; copies of other digests
that no running worker has used for a day are removed (a worker marks its copy
hourly). A failed fetch retries with growing, jittered delays and never stops
the worker. Meanwhile a meeting transcript that would use the models (our
speaker detection, voiceprints, or a text-only model's word timings) waits for
them, up to ten minutes per attempt, and is then retried by Temporal, perhaps
on a worker that has them: it never quietly loses our speakers or its word
timings. When too little of its time budget is left for another retry, it
fails as `speaker_models_unavailable`, which the person sees and can retry.
Meetings whose model tells speakers apart and times its words go ahead at
once, as do dictations. Live speaker scans skip their rounds until then. The worker logs each
failure and counts it in
`opengeni_recording_speaker_models_fetches_total`, and
`opengeni_recording_speaker_models_available` says whether the models are
baked, fetched or missing; `OpenGeniRecordingSpeakerModelsUnavailable` fires
when a control worker has had none for 30 minutes. A baked copy always wins,
and turn workers never fetch.

To bake the models into the image again (for a cluster that can't reach any
registry, or to roll back), build with
`--build-arg OPENGENI_WORKER_SPEAKER_MODELS=baked`, or change that argument's
default in `docker/opengeni.Dockerfile`. With `networkPolicy.egress` on, the
chart lets control workers reach GitHub's published addresses for ghcr.io and
pkg-containers.githubusercontent.com on port 443
(`worker.control.speakerModelsEgress`); replace them for a mirror.

Workers pull anonymously, so the ghcr package `opengeni-speaker-models` must
be public (the publish job fails while it is not). For a cluster without
internet access, copy the artifact into your own registry with
`oras copy ghcr.io/cloudgeni-ai/opengeni-speaker-models@sha256:<digest> <registry>/<repository>`
and point the setting at `<registry>/<repository>@sha256:<digest>`: the
digest does not change, and the files are still checked against their pins.
A copy found in the cache directory at startup is hashed again before use.

It runs alongside transcription and only replaces the speakers on the words.
If it fails, the transcript keeps the model's speakers and the worker logs a
warning. The transcript version records `diarization: "ours"` when it was
used.

The voice model was chosen on real Norwegian meetings recorded on a phone
and a laptop, with ElevenLabs Scribe v2 and MAI-Transcribe-2 diarization as
the reference where both agree. Over about 45,000 pairs of 1.5 to 6 second
speech pieces from four meetings, the equal error rate (how often the same
voice and two different voices can't be told apart) was:

| Voice model | Equal error rate |
|---|---|
| 3D-Speaker CAM++ common advanced (Chinese and English, 200k speakers) | 12 % |
| 3D-Speaker ERes2NetV2 common (Chinese, 200k speakers) | 14 % |
| 3D-Speaker CAM++ VoxCeleb (the earlier model) | 22 % |
| 3D-Speaker ERes2Net VoxCeleb | 24 % |
| WeSpeaker ResNet34, ResNet293 and CAM++ (VoxCeleb) | 20 to 29 % |

Models trained only on VoxCeleb, celebrity interviews, generalize worse to a
phone in the middle of a table than models trained on many more speakers
and recording conditions. Speaker attribution of the words in those meetings
went from 15.8 to 12.4 percent wrong, and the meeting with three people no
longer gets a fourth. On AMI the two models score the same (16.4 percent
either way over eight meetings), and voices across meetings stay as
distinct (the same person 0.83 median, different people at most 0.46).
NeMo TitaNet takes other features and is not supported.

Telling the speakers apart was measured on 17 tracks of 12 real meetings
(remote calls and meetings in a room with up to four people, eight minutes
to over two hours each), scored against ElevenLabs
Scribe v2's speakers, word by word and weighted by letters, with the same
labelling the worker uses:

| Diarizer | Words on the wrong speaker (mean) |
|---|---|
| pyannote segmentation 3.0 with VBx clustering of ResNet34-LM vectors (before) | 12.1 % |
| Nemotron 3 Diarization alone, its own speakers | 10.2 % |
| Nemotron 3 Diarization with CAM++ joining of alike voices (now) | 9.3 % |

It got better or stayed the same on 15 of the 17 tracks. The largest gains
were in rooms where people talk over each other: an eight-minute meeting of
four people went from 50.5 to 31.7 percent, as the clustering had heard
only two of them, and an 84-minute one from 21.4 to 14.5 percent. Two
tracks got worse, by 10.6 and 3.2 points; on the first it found four
speakers where there were two. Single tracks move by a few points with the
slightest change to the audio, as the model's memory of the voices settles
a little differently, but the mean held at 9.3 percent across such runs.
The joining threshold was chosen where it changed little: between
0.75 and 0.9 it joins the same split voices, and below 0.7 it starts to join
different people.

It runs on 4 threads unless the worker sets `threads`. A two-hour track took
about 8.5 CPU minutes (3 minutes on 4 threads of a busy machine), about 4.2
CPU minutes per hour of audio instead of the 7 VBx took, and most of it is
done while the meeting is still being recorded. Memory is about 650 MB for
an eight-minute track and 890 MB for a two-hour one: the model itself takes
about 600 MB, and the audio, held as 16-bit floats, about 2 MB a minute.
(16-bit integers would flatten the quiet stretches the model reads the
energy of; with them the mean rose to 9.7 percent.) Each thread embeds one
piece of speech at a time.

`opengeni-speakers diarize` reads 16 kHz mono f32 audio on stdin or from
`--input` and prints `{turns, speakers}` JSON, each speaker with its total
speech and averaged voice vector. `--speakers N` or `--max-speakers N` limit
the speakers; `--scan-only true --cache-out FILE` goes through what has
arrived of a growing recording and keeps its state, and `--cache-in FILE`
carries on from it. `opengeni-speakers embed --segments FILE`
prints the averaged voice vector of each labelled set of segments.
`cargo run --release --example der -- REF.rttm REF.uem HYP.json` scores
output against a reference.

### One speech-to-text system

Meetings and dictation share one set of speech-to-text providers. Each model
says what it can do (word timings, speakers, live, languages, audio formats)
and who pays for it, its `funding`:

- `workspace_key`: the workspace's own provider key, or its organization's
  (ElevenLabs Scribe).
- `workspace_subscription`: a subscription the workspace connected (ChatGPT
  dictation through Codex, Grok speech to text through Grok). Never debited.
- `deployment`: an account the deployment runs (Azure Speech, OpenAI, Azure
  OpenAI). Charged as credits when credit billing is on.

A meeting needs every word placed in time, because speakers, playback and
the transcript's turns are built from word timings. Scribe and
MAI-Transcribe-2 time their own words. Models that return only text (the
subscription models, OpenAI and Azure OpenAI) get theirs from Opengeni's
word aligner, below, where the deployment runs it
(`OPENGENI_RECORDING_WORD_ALIGNMENT=true`, which the stock images set);
without it they serve dictation only, `GET …/recording-models` does not
offer them for meetings and a meeting that names one is refused. Any model
can serve dictation; each provider uses one model for it.

### Opengeni's word aligner

A text-only model hears each track whole, or in the largest overlapping
pieces it accepts, so it keeps the conversation's context. `opengeni-speakers
align` then places the returned words on the same audio (forced alignment):
Meta's Omnilingual ASR CTC 300M model (Apache-2.0, about 1,600 languages, as
exported to int8 ONNX by sherpa-onnx, 365 MB) scores every 20 ms of audio
against its characters, and the transcript's words are laid along the most
likely path. Speakers come from Opengeni's diarizer as for any other model.

Long audio is never aligned in one piece. The model's own quick reading of
the audio is matched word for word against the transcript, and runs of
agreeing words become fixed points that cut the recording into short blocks,
each aligned exactly; a block still too long is cut again at looser
agreement. Speech the transcript left out is skipped rather than forced onto
nearby words. The audio streams through window by window, so memory does
not grow with the recording.

The model only hears audio with sound in it. A stretch of 1.5 s or more
below −55 dBFS (a microphone while its person listens, a call while nobody
on it talks) is taken out but for half a second on either side, and the rest
is joined up and scored as usual; the frames taken out read as silence, so
no word can land in them. A pause inside a word also costs a little for
each frame, so a word stays in one piece instead of starting on a sound long
before the rest of it; pauses between words stay free. On 10 minutes of the
AMI meeting corpus, aligned on one thread and scored against its manual word
times:

| Track | Words | CPU before → now | Starts within 100 ms | Within 500 ms | Words placed over 2 s |
| --- | --- | --- | --- | --- | --- |
| One person's headset, quiet 90% of the time | 161 | 184 s → 56 s | 67.7% → 76.4% | 78.9% → 90.1% | 9 → 0 |
| The other three people mixed, as a call track | 945 | 172 s → 147 s | 84.3% → 84.8% | 96.9% → 97.6% | 8 → 0 |
| The room mix, everyone | 1,106 | 180 s → 156 s | 76.9% → 81.4% | 88.7% → 96.1% | 14 → 0 |

The worker image ships the model as `alignment.onnx` and
`alignment-tokens.txt` (with its license) next to the speaker models,
pinned by checksum.

Measured against ElevenLabs Scribe v2's own word timings, on a 16-core
desktop CPU with 8 threads:

| Audio | Words | Starts within 100 ms | Within 200 ms | Median start error |
| --- | --- | --- | --- | --- |
| English meeting, 5 min | 412 | 91.0% | 92.7% | 20 ms |
| Norwegian read speech, 7 min | 649 | 99.4% | 99.8% | 20 ms |
| English meeting, 36 min, much crosstalk | 7,094 | 76.9% | 82.6% | 24 ms |
| English meeting, 1 h 55 min | 19,618 | 89.9% | 93.3% | 20 ms |

Words spoken over another speaker align worst (63% within 100 ms on the
36-minute meeting, against 89% for the rest), mostly where the transcript
leaves the crosstalk out; their low `score` marks them. Alignment takes
about 0.6 CPU-seconds per second of sounding audio on 8 threads and 0.3 on
one (about 70 or 36 CPU-minutes for two hours with no quiet stretches), and
about 0.95 GB of memory whatever the length.

Alignment runs on the control worker with one thread for each CPU its limit
allows but one, which stays free for the worker's own workflow tasks, and
the aligner and speaker detection run at a lower CPU priority (`nice` 10) so
those tasks get the CPU first. Work nobody is waiting for runs lower still
(`nice` 19): live speaker scans with their decoding, and the encoding of a
track's compact kept copy (most of a CPU-minute for an hour). On a busy
machine they never slow down the transcript of a meeting that just ended.

A meeting track's decoded speech audio (16 kHz PCM, about 115 MB an hour) is
written to a file in the worker's temporary directory while its transcript is
made or its speakers are scanned, and deleted when that attempt ends. The
speaker models read it from the file, and each piece sent to a model is read
from it on its own, so the worker's memory doesn't grow with the meeting's
length; give the worker's temporary directory room for its tracks.
Alignment's time falls almost in step with the
threads. On a 2.8 GHz Xeon, 16 minutes of read speech took 632 s on one
thread, 326 s on two and
about 200 s on four, for 630 to 800 CPU-seconds either way, with the same
word timings and about 815 MB of memory each time. The chart therefore lets
the control worker use up to 4 CPUs (`worker.control.resources.limits.cpu`)
while requesting only 250m, so the aligner gets 3 threads; with a limit of
one CPU an hour-long text-only meeting would take about 40 minutes to align
(extrapolated from the 16 minutes). Speaker detection on that worker gets
its default 4 threads under the same limit. A namespace `ResourceQuota` or
`LimitRange` must allow 4 CPUs (`limits.cpu`) and 2Gi (`limits.memory`) per
control worker pod, and the control worker's optional CPU autoscaler counts
a long alignment as high use of its 250m request.
The control worker's memory limit is 2Gi in the default and small profiles:
the worker keeps about 640 MiB for itself and the loaded aligner peaks near
900 MiB, so a 1Gi limit would stop the worker for running out of memory
during an alignment.

`opengeni-speakers align --words FILE` reads a JSON array of words and 16
kHz mono f32 audio on stdin or from `--input`, and prints each word's
`startMs`, `endMs` and `score` (mean log-probability), with how many were
anchored, spread over a stretch it could not align exactly, or untimed
(symbols with no sound).

`OPENGENI_SPEECH_TO_TEXT_PINNED` (`provider/model`, such as
`azure-speech/MAI-Transcribe-2`) makes one model the only one for every use.
Workspaces cannot pick another, dictation does not fall back to another
provider and the live preview goes only to that provider's live model or the
one `OPENGENI_RECORDING_LIVE_TRANSCRIPTION` names, such as an Azure OpenAI
deployment in the same region. Use it when a deployment must guarantee where
audio goes. Boot fails if the pinned model is not configured.

The recording providers:

- **ElevenLabs Scribe v2** ($0.22 an hour) uses the workspace's own
  ElevenLabs key, or its organization's. A product that embeds Opengeni with
  only an organization API key gives a workspace its key from its server:
  `POST /v1/workspaces/:workspaceId/connections` (`client.createConnection`)
  with `providerDomain: "api.elevenlabs.io"`, `kind: "api_key"`,
  `subjectId: null`, `credential: { apiKey }`,
  `metadata: { credentialRole: "elevenlabs" }` and an `operationId`. The key
  needs `connections:write` and `capabilities:manage`, which a full
  organization key holds.
- **Azure Speech with MAI-Transcribe-2** ($0.10 an hour at its launch price)
  uses the deployment's own Azure Speech account. Audio is processed in the
  account's region, so a deployment that must keep audio in the EU uses an
  account there (MAI-Transcribe is offered in North Europe). Set
  `OPENGENI_RECORDING_AZURE_SPEECH_ENDPOINT` to the account's origin, such as
  `https://name.cognitiveservices.azure.com`. It authenticates with
  `OPENGENI_RECORDING_AZURE_SPEECH_API_KEY` when set, otherwise with
  Microsoft Entra ID through the standard `AZURE_TENANT_ID` and
  `AZURE_CLIENT_ID`, plus `AZURE_FEDERATED_TOKEN_FILE` (an AKS workload
  identity sets all three) or `AZURE_CLIENT_SECRET`. The identity needs the
  Cognitive Services User role on the account. The model accepts FLAC, WAV
  and MP3 and up to two hours per request, so the worker sends it 16 kHz mono
  FLAC, in overlapping pieces for longer tracks. Speakers come from
  Opengeni's diarizer, since the model's own diarization fails on recordings
  longer than about a quarter of an hour during its preview.
- **Amazon Transcribe** ($0.42 an hour at US East list price) uses the
  deployment's own AWS account and its AWS identity, as Amazon Bedrock does.
  `OPENGENI_AWS_TRANSCRIBE_REGION` turns it on; see
  [Amazon Transcribe](./amazon-transcribe.md) for languages, IAM and EU
  declarations.

The dictation providers in `docs/transcription.md` (OpenAI, Azure OpenAI and
the two subscriptions) share the same registry, credentials and billing. They
return only text, so they serve meetings only where the deployment aligns
words (`OPENGENI_RECORDING_WORD_ALIGNMENT=true`, set in the stock images).

The deployment's meeting default is Azure Speech when its account is
configured, else Amazon Transcribe when its region offers it, else ElevenLabs;
`OPENGENI_RECORDING_TRANSCRIPTION_DEFAULT`
(`provider/model`, such as `elevenlabs/scribe_v2`) picks another. A meeting
runs the deployment's pin, else the model the request or the workspace names
(`settings.recordings.transcription`), else the default when this workspace
can use it, else the first model in the provider order that serves meetings
and that this workspace can use. So a workspace signed in to a ChatGPT or
SuperGrok subscription, or holding its own key, transcribes with it without
picking it. With nothing usable it stays the default, and the transcript
fails saying which provider to connect.
`GET …/recording-models` lists the models, their capabilities, funding and
whether each is available to this workspace, plus the `default` a meeting
would run now, `dictationDefault` and `pinned`.

A deployment-funded meeting transcript is charged in credits once it
completes, at the model's price per hour of audio; workspace keys and
subscriptions are not. Transcripts that are not charged in credits count
toward the usage allowance instead.

### What processing costs

Every transcript attempt is measured stage by stage and published as
Prometheus metrics, labelled by purpose (`meeting` or `dictation`),
provider, model and who pays (`deployment`, `workspace_key`,
`workspace_subscription`):

| Stage | What runs |
| --- | --- |
| `prepare` | Download the chunks and write one seekable file per track (ffmpeg) |
| `convert` | Re-encode a track, or cut it into pieces a model accepts (ffmpeg) |
| `diarize` | Opengeni's speaker models, decoding included |
| `align` | Opengeni's word aligner, for text-only models, decoding included |
| `transcribe` | Waiting on the transcription provider |
| `segment` | Cut a dictation into the voice input's pieces (ffmpeg) |
| `finish` | Store the transcript and settle its charge |

- `opengeni_recording_stage_cpu_seconds_total`,
  `opengeni_recording_stage_wall_seconds_total` and
  `opengeni_recording_stage_memory_byte_seconds_total` count each stage's
  CPU (user plus system, of the programs it runs), time, and peak memory
  times run time. `opengeni_recording_stage_peak_memory_bytes` is the most
  memory a stage held at once, per version.
- `opengeni_recording_audio_seconds_total`,
  `opengeni_recording_provider_cost_usd_total` (list price) and
  `opengeni_recording_credits_total` give the audio and what it cost;
  `opengeni_recording_stored_bytes_total` counts uploaded chunks and
  prepared files.
- `opengeni_recording_transcripts_total` (by outcome and error code),
  `opengeni_recording_queue_seconds`, `opengeni_recording_processing_seconds`,
  `opengeni_recording_transcript_reruns_total`,
  `opengeni_recording_diarization_total`,
  `opengeni_recording_diarizer_fallbacks_total` and
  `opengeni_recording_speakers` show speed and quality next to cost.
  For text-only models, `opengeni_recording_aligned_words_total` counts how
  the aligner placed each word and `opengeni_recording_alignment_score` is
  its mean fit per transcript.
- The live preview counts `opengeni_recording_live_sessions_total`,
  `opengeni_recording_live_audio_seconds_total` and
  `opengeni_recording_live_cost_usd_total`. The browser streams to the
  provider itself, so it costs the servers almost nothing.

Each attempt also logs one `recording processed` line with the same
breakdown, to look at a single recording. The **Opengeni · Meetings &
Transcription** Grafana dashboard prices it all per audio hour, with CPU,
memory and storage at rates you set to your cloud's prices.

## Transcripts, speakers and edits

- `GET …/recordings/:recordingId/transcript?version=&after=` reads segments a
  page at a time, with the version's speakers.
- `POST …/recordings/:recordingId/transcripts` makes a new version over the
  same audio, for example with another model. Versions never change; when a
  new one completes it becomes the shown version, and names carry over to the
  speakers whose speech overlaps. A meeting
  [imported as text](#importing-a-transcript) has no audio for one (`409`,
  `no_audio`).
- `POST …/recordings/:recordingId/transcripts/:versionId/current` switches the
  shown version.
- `PATCH …/recordings/:recordingId/speakers` names speakers (a person from the
  directory, or a plain name) and moves segments between speakers. Giving two
  labels the same person merges them.
- `PATCH …/recordings/:recordingId/segments` corrects segment text; `null`
  restores the original.
- `GET …/recordings/:recordingId/tracks/:trackNumber/audio` returns a
  short-lived link to a track's audio.
- `GET` and `POST /v1/workspaces/:workspaceId/recording-people` read and add
  people in the directory.

With a `system` track, every new version names the person recording's voice
on the microphone (`track-N`) after the recording's owner, as "It's me"
would: their person in
the directory, added for them if they have none, named from their profile
(else their membership label or email). It has `source: "track"` and no
`confidence`, so it reads as known rather than as a voice suggestion. A name
a person gave that speaker always carries over instead, through every later
version; clearing it leaves the speaker to the owner again in the next
version. Other voices on that microphone, and a microphone alone, keep
diarized `Speaker 1`, `Speaker 2`, ….

## Notes

A meeting has two Markdown documents beside its transcript. The `notepad` is
what people jot down while it is recorded. The `notes` are the written-up
summary, decisions and action items, by a person or by an agent afterwards
(Opengeni writes them itself, see "Built-in summary" below). Anyone who can
see the meeting can read and replace both, as with its title and speakers;
deleting the meeting deletes them.

- `GET …/recordings/:recordingId/notes` returns the notes saved so far, each
  with its `revision`, `updatedAt` and who saved it (`updatedBy.sessionId` is
  the chat whose agent saved it).
- `PUT …/recordings/:recordingId/notes/:kind` (`notepad` or `notes`) with
  `{ "body": "…", "expectedRevision": 3 }` replaces it, up to 256 KiB. With
  `expectedRevision` (0 when nothing was saved yet) a newer save made first
  returns 409 with `details.code: "notes_changed"` instead of being
  overwritten. Saving the same text again changes nothing.

Saving the `notes` is a `recording.notes.updated` event; the notepad, which
saves as people type, is not.

Agents read a meeting with the `meeting_read` tool. Its details give each
speaker's `label` (and `personId` for a person from the workspace's
directory), who recorded it (`recordedBy`, a person's or a product end user's
name, and `recordedByYou`, true when it is the person the agent acts for), the
`notepad` and the `notes` with their `revision`. The
`meeting_notes_save` tool saves the `notes` through the same path as the
`PUT` above, for the person the agent acts for, with `expectedRevision`; a
newer save answers `notes_changed`. The meeting page shows notes an agent's
chat saved as "Written by an agent".

`meeting_read` shows at most 20,000 characters of the notes and of the
notepad; longer ones end with a mark such as `[… 4,312 more characters not
shown; pass notesFrom 20000 to read on]`, and `notesFrom` or `notepadFrom`
reads only that note from the given character (the notes with their
`revision`). So an agent never has to save notes it couldn't read in full,
`meeting_notes_save` takes either `notes`, the complete text, or `edits`:
exact changes `{ oldText, newText }`, each applied in order to the notes as
the ones before left them. Every `oldText` must occur exactly once, or
nothing is saved (`edit_not_found`, `edit_ambiguous`); the rest of the notes,
read or not, stays as it was. Edits check `expectedRevision` like a whole
save, so someone's save in between still wins.

Both `meetings_search` and `meeting_read` name who recorded each meeting as
`recordedBy`, the way the conversation's workspace names that person
(`readWorkspacePeople`): the name on their account, or for a product's
end user (`external_user:`) the `displayName` the product sent with them
(`asUser(id, { displayName, email })`, see `docs/opengeni-console.md`), else
their member name in that workspace, else that email. With none of these the
name is left out. Next to it, `recordedById` is the recorder's stable person
id (`workspacePersonId`): an account's user id, or for a product's end user
the id the product knows them by (the `id` passed to `asUser`, prefixed with
`<source>/` when the product registered a non-default source). Tools that take
a person, such as `notify_user`'s `recipient` and `set_waiting_on`'s `person`,
accept that same id, and their results return it as `recipientId` or
`personId`. No tool shows the model a raw `user:` or `external_user:` subject.
`personLabel` (notification and call labels) uses the same names.

Every meeting `meetings_search` and `meeting_read` return carries
`named` right after its `title`: true only when a person or a calendar event
named the meeting, false while its title is a guess (the default
"Recording <date> UTC", an app's title, or one the conversation's notes gave
it; `recordingTitleSourceIsChosen`). It also carries
`link: "meeting:<id>"`, and agents link a meeting for the person as
`[its title](meeting:<id>)`. The link names no workspace: it opens in the
conversation's workspace, whose meeting page shows the same meetings the
tools reach there (the person's own Only me meeting stored in another
workspace of the organization, where it works here, and one shared here from
a Personal workspace). The web app opens
`/workspaces/:workspaceId/meetings/:recordingId` in place, an embed opens that
page beside the host, and the phone app opens its meeting screen (or the web
page, for a chat in another workspace than the app's). A host maps it through
its `resolveLink` as `{ kind: "meeting", recordingId, workspaceId: null }`;
where nothing resolves it, the link shows as its plain title.

The `meeting_update` tool makes the changes people most often ask for in
chat, as the person would on the meeting page and through the same data
paths as `PATCH …/recordings/:recordingId` and `PATCH …/speakers`: a `title`
(a person's name, which no calendar event or conversation replaces), a
`visibility` of `workspace` or `only_me`, and `speakers` named by their
`meeting_read` labels with a plain `name` or a directory `personId`. Naming a
suggested speaker with its suggested person (by id, or by the same name)
confirms the suggestion, and a plain `name` that matches exactly one person in
the meeting workspace's people directory (ignoring case and spacing) links
that person; with no match or several, it stays a plain name. Anyone who can
see the meeting may rename it and name its speakers; only its owner passes
`visibility`, even the one it already has (`not_owner`). A call is all or
nothing. What is already so is not written again (who named a speaker and
when stay as they were), and `updated` is `false` when everything was. `workspace`
shares it with the conversation's workspace, the way the page's share menu
there does: a meeting stored there is shared there; one stored in the owner's
Personal workspace is shared with this team workspace; one another team
workspace stores can be shared only from there (`not_shareable`), and in the
Personal workspace, where nobody else would see it, a private meeting answers
`not_shareable` too. `only_me` keeps it working in the conversation's
workspace. A meeting shared here to read answers `read_only`, and the
meeting-summary chat answers `not_allowed`. Deleting, re-transcribing,
switching versions, the notepad, remembering voices and retention stay on the
page.

`meeting_update` also takes `corrections` for misheard words, with
`transcriptVersion`, the version number `meeting_read` showed. Each correction
names a line the way a reader sees it: `at`, the line's stamp such as `12:31`,
`words` exactly as the line reads now (corrections included) and the
`correction`. A line is a segment with words and the same speaker's segments
after it, so a stamp also finds a line that a part boundary of `meeting_read`
split. The words must occur exactly once across the lines starting in that
second, and within one stored segment; the correction then changes that
segment's text through the same per-segment edit as `PATCH …/segments`, so
the speaker, the timing, the notes and every other segment stay as they were,
and correcting the words back removes the correction. They apply to the
current version only. Nothing is saved, and the call says why with the lines
as they read now, when the current version is no longer `transcriptVersion`
(`version_changed`), no line starts at `at` (`line_not_found`, with the lines
near it), the words are not there, for example because someone corrected
them since (`words_not_found`), are there more than once (`words_ambiguous`),
run across two segments (`words_span_segments`, with the segments' texts as
`parts`), or would leave a segment empty (`segment_emptied`). A call's
corrections, name, sharing and speakers are saved together or not at all.
Like the page's corrections, they are not carried into a version made by
transcribing again, and they emit no event. `meeting_read` and
`meetings_search` read corrected words.

### Mentions in the notes

The `notes` may name the meeting's speakers and people with Markdown links of
exactly two forms. This is a fixed contract between whatever writes the notes
(a person, or an agent after the meeting) and the meeting page:

- `[Display name](speaker:<speakerLabel>)`: a voice in this meeting, by its
  transcript speaker label, such as `[Tomas Eriksen](speaker:speaker_0)` or
  `[Ingrid Solberg](speaker:track-0)`.
- `[Display name](person:<personId>)`: someone in the workspace's people
  directory, by id.

The page's Summary shows each as a small chip with the current name: a
speaker by the meeting's speaker names (the same name the transcript shows,
such as "Speaker 2" while unnamed), in that speaker's colour; a person by
their directory name. Renaming a speaker or a person therefore updates the
summary without rewriting it, and the display name in the link is only what
it read when written. A label or id the meeting doesn't know shows the link
text as plain text, never as a link. Copy on the Summary copies the Markdown
with each mention replaced by its current name. Write a plain name, not a
mention, for anyone who isn't a speaker or in the directory.

Speaker labels belong to one transcript version, and a new version numbers
its voices afresh. So when another version becomes the shown one (a re-run
completes, or someone switches versions), each `speaker:` link in the notes
moves to the label whose speech overlaps most of its own, the way names carry
over; a track label such as `track-0` stays itself. A link whose voice has no
counterpart becomes its plain link text, so a link never names a voice it
wasn't written about. `person:` links never change. This rewrite is a new
notes revision with a `recording.notes.updated` event (its `sessionId` is
null), so an edit made against the old text is refused, but it keeps who
wrote the notes and when.

The standalone `MeetingNotes` section doesn't load the speakers and people,
so there every mention shows its link text as plain text; chips and Copy are
on `MeetingDetailPage`.

A summary usually opens with a short overview paragraph, then a heading per
topic with nested bullets, then `## Decisions` and `## Action items`
(`- [ ] [Name](speaker:speaker_1) does what, by when`).

### Built-in summary

When a meeting's shown transcript first becomes ready, Opengeni starts one
ordinary chat that writes its notes. One transcript version never starts two
(the chat is keyed by the version). A re-run of the transcript starts another
while the meeting has no notes, and also to write again notes an earlier
summary wrote that nobody has touched: notes last saved by a summary chat of
this meeting in which every turn was the service's (none a person's). Those
notes describe the transcript the re-run replaced, so the new chat is told
the notes' revision and saves over exactly that one; if anyone saved since,
it keeps theirs. Notes a person edited, an automation wrote, or someone
talked to the notes chat about are never replaced.

A transcript with no speech in it (no segments, as when the microphone sent
only silence) starts no summary: there is nothing to write notes about. The
meeting keeps its default title and has no notes and no notes chat, and its
page says no speech was found, with Delete meeting beside it for the person
who recorded it.

A meeting [imported as text](#importing-a-transcript) is ready the moment it
is imported, so nothing transcribes it: the import starts a small workflow,
one per transcript version (`recording-imported-summary:<versionId>`), that
starts this same summary under the same settings and conditions.

The meeting page shows where the notes are while there are none. `GET
…/recordings/{id}/notes` also returns `summary`: `automatic` (the workspace
writes notes once a transcript is ready, `autoSummary` not off) and `chat`,
the newest summary chat of this meeting the reader can see, with `sessionId`,
`startedAt` and `state` (`writing` while its session is queued, running,
recovering or waiting for capacity; `failed` when it failed or was
cancelled; else `finished`, which may have saved nothing). While the
transcript is on its way the Summary tab says notes are written once it's
ready; while the chat writes, the tab shows a spinner and links the chat; a
chat that failed or finished without notes says so beside Write notes. Every
state ends: just after the transcript, before its chat shows, the notes read
as being written for up to 90 seconds, then as not started. The field is for
the page only; the agent meeting tools don't return it. "Ask about this
meeting" shows once a transcript with speech is ready.

- **Whose chat.** The meeting owner's: an Only me chat owned by them for an
  Only me meeting, or a workspace chat for a meeting shared with the
  workspace. Opengeni starts it ("Opengeni meeting notes"); the owner never
  has to ask.
- **What it may do.** Only read that one meeting and save that meeting's
  notes. The chat has no sandbox, resources, Skills or other servers, and
  its only meeting tools are `meeting_read` and `meeting_notes_save`, plus
  the runtime's `wait_for_input` and `privacy_facts`. Session
  creation refuses any other chat that claims to be a meeting summary, and
  the database's private-chat guard (migration 1005) accepts an Only me one
  only for the owner of that Only me meeting. It keeps that shape for its
  whole life: changing its tools, Skills, agent, resources, sandbox,
  Connected Machine or variable sets answers 409, and the database refuses
  the same change (or an added server) whoever makes it. In the chat, `meetings_search`
  is refused and every other meeting is not found. An Only me summary reads
  its meeting as its owner; a workspace one sees only shared meetings.
- **Who it runs for.** An Only me summary's turn runs for the meeting's
  owner, like their own Only me automation: it learns into their personal
  layer under their learning settings, and its use counts toward their
  allowance. A workspace summary runs for no one person and learns into the
  workspace.
- **How it is paid for.** On Codex or Claude subscription accounts only. A
  workspace summary uses the workspace's shared accounts, never a person's
  own. An Only me summary may also use its owner's own connected
  accounts, exactly as the owner's own message in that chat could (their
  Personal workspace, or where personal accounts serve their own turns), so
  their notes do not wait when the shared accounts are used up; it never
  uses anyone else's. It uses the model a new chat would get when a
  subscription account serves it, else the first model one serves. When no
  subscription account can serve a model, it does not start, so it never
  spends Opengeni credits or an API key. Its turns are placed like any other
  subscription turn ([subscription accounts](subscription-accounts.md)).
- **Notes come first.** It writes nothing over saved notes: it does not start
  when the meeting has notes, even cleared ones, and its
  `meeting_notes_save` writes only the first notes or revises the notes
  that same chat saved; anything else answers `notes_changed`.
- **Automations.** An automation that runs on `recording.transcript.ready`
  (such as the "Meeting notes" template) does not stop it; nothing can tell
  whether an automation writes notes at all. Whichever saves notes first
  keeps them: the built-in summary and the template both save only the
  first notes. To leave the notes to an automation, turn the switch off.
- **Failures are quiet.** If it can't start, the worker only logs why; the
  meeting keeps its transcript and shows "No notes yet", and anyone can
  still ask an agent to write notes.
- **Turning it off.** It is on unless the workspace sets
  `settings.recordings.autoSummary: false`, which admins change with the
  "Write notes after each meeting" switch in the meeting settings.

The notes follow one format: a one-paragraph overview, a `##` heading per
topic with nested bullets, `## Decisions`, then `## Action items` as a
checklist with each owner and due date when one was said, in the names,
terms and language people used, without small talk. Speakers and people are
written as the mentions above, with the labels and ids `meeting_read` gives.

## Images

A meeting can hold pictures pinned to moments of its recording: a screenshot
of what was on screen, a photo of a whiteboard, a file someone added. Each one
shows in the transcript where it was taken, as a tick on the player, and in
the meeting's Images list. The person who recorded the meeting adds and
removes them; everyone who can read the meeting sees them.

On the meeting's page they are added with the image button beside Pause and
Stop while it records (at the recorded time), with **Add image** afterwards
(at the playback position), or by pasting a screenshot anywhere outside a
text field. In the desktop app, the app-shot shortcut adds the window in front
to the meeting while this computer records one: the app's window stays where
it is, a system notification says when in the meeting it landed, and clicking
it moves the screenshot to a chat instead. A screenshot keeps its app, window
title, window text and page address with it.

In a desktop app, the image button while recording opens a list of the
windows and screens on the computer, each with a small picture, and clicking
one adds its screenshot at the moment of the click (a file can still be
chosen). The app's own windows aren't listed and step aside while a whole
screen is taken. Any Electron app that shows Opengeni's meetings gets the same
list with `@opengeni/desktop`:

```ts
import { createScreenPicker, handleScreenPickerIpc } from "@opengeni/desktop/screen-picker";

app.whenReady().then(() => {
  const picker = createScreenPicker();
  handleScreenPickerIpc({ ipcMain, picker, allow: (event) => assertYourWebApp(event) });
});
```

In the preload of your web app's window, call `exposeScreenPicker()` from
`@opengeni/desktop/preload/screen-picker`. It defines
`window.opengeniScreenPicker`, which the recorder and the meeting page use for
the image button. On macOS the app needs Screen Recording; the list asks for
it when it isn't allowed yet, and on macOS a picked window also keeps its app,
text and page address.

Adding one is the same three steps as audio: reserve it, `PUT` its bytes to
the presigned URL, confirm.

```http
POST   …/recordings/:recordingId/images                    { imageId, positionMilliseconds, capturedAt, source, mimeType, byteLength, sha256, width?, height?, context? }
POST   …/recordings/:recordingId/images/:imageId/complete
GET    …/recordings/:recordingId/images
DELETE …/recordings/:recordingId/images/:imageId
```

- `imageId` is chosen by the device, so a retry after a lost connection
  returns the same image.
- `positionMilliseconds` is recorded time; paused time doesn't count.
- `source` is `camera`, `screenshot` or `upload`.
- Images are JPEG, PNG or WebP, at most 20 MB each and 500 a meeting.
- `context` is `{ app?, title?, text?, textTruncated?, url? }`; `text` keeps
  at most 32,000 characters.
- Listing returns them in recording order with links that last a few
  minutes; ask again for fresh ones.

The SDK's `addRecordingImage({ client, workspaceId, recordingId, image,
positionMilliseconds, source })` does all three steps. In React,
`useRecordingImages(recordingId)` returns `images`, `add` and `remove`, and
refreshes every open view of the meeting when one is added or removed.

Each change is a `recording.images.updated` event with `imageId`,
`imageChange` (`added` or `removed`) and `imageCount`. Deleting the meeting
deletes its images.

Agents see them too. `meeting_read` counts them in the details (`images`) and
puts a line for each in the transcript, before the first line at its moment
or later, such as `[12:40] Image 2: screenshot of Safari, "Pull request #12"
(github.com)`. A turn is never joined across one, and each part of a long
transcript holds the images up to its own last line. With `images: true` the
call also returns the pictures of the images in what it reads (at most 8,
each at most 1,568 pixels on its long side, as JPEG), each after a line with
its time, source, app, window title, address and up to 4,000 characters of
the window's text; a picture costs the model about 1,000 to 2,000 tokens. The
built-in summary reads with `images: true`, so the notes can use what was on
screen or on the whiteboard where it matters.

## Recognizing people by voice

Off by default. A workspace admin turns it on with
`settings.recordings.voiceprints: true`. While it is on, the worker runs
Opengeni's own diarizer (when it is installed) for every transcript, whatever
the model, and keeps
each speaker's averaged voice vector with the transcript version. Only
numbers are stored, never extra audio, and the API never returns them.

A person's voice is remembered only after they agree:

- `PUT /v1/workspaces/:workspaceId/recording-people/:personId/voice` with
  `{"consent": "self"}` is a member agreeing for themselves. Members can only
  agree for themselves.
- `{"consent": "attested"}` is someone confirming that a person from outside
  the workspace agreed. The person's `voice` records which kind of agreement
  it was, and when. Agreeing answers 409 `voice_recognition_off` while the setting
  is off.
- `DELETE` on the same path forgets the voice and withdraws the agreement.
  Only a member can forget their own voice; anyone in the workspace can
  forget someone from outside it. Names the voice suggested are removed too.
- Turning the setting off forgets every voice in the workspace.

Agreeing doesn't record anything by itself. A person's voiceprint is learned
from the speakers named as them, in meetings transcribed while the setting
was on, both before and after they agreed. It is the speech-weighted mean of
those speakers' vectors, with each meeting
counting for at most two minutes and speakers with under four seconds of
speech skipped. Renaming a speaker to someone else takes its voice back out,
and so does deleting the meeting.
Voiceprints are kept apart by kind of audio (microphone, call audio from the
computer, and room or uploaded audio) and by speaker model, because vectors
from different models don't compare.

Naming the microphone after the person recording enrolls nobody: adding
them to the directory gives no agreement, a `track` speaker is not one
"named as them" (only confirmed and carried-over speakers teach a
voiceprint, so agreeing later learns nothing from it). Their voice vector
is kept under `track-N` like any speaker's, so confirming that speaker as
them does teach it. Since the owner is named already, they aren't suggested
for any other speaker, and `track-N` itself is never offered a suggestion.
Their voiceprint, when they agreed to one, only picks which voice on their
microphone is theirs.

When a transcript finishes, each unnamed speaker is compared with the
remembered voices. A cosine similarity of 0.6 or more names the closest
person, at most once per person, as a `suggested` speaker with the
similarity as `confidence`. People confirm a suggestion by naming the speaker
as that person. `PATCH …/speakers` with `rejectSuggestions: [{label}]` turns
one down, and that person isn't suggested again for a similar voice in that
recording. Measured on AMI meetings, with four people enrolled from one
meeting and matched in three later ones against 23 other voices, all 12
speakers were found. The same person scored 0.85 to 0.97, and nobody else
scored above 0.46.

## Events

Recording events go out through the existing signed
[workspace and organization webhooks](workspace-integrations.md#webhooks):
`recording.started`, `recording.finished`, `recording.transcript.ready`,
`recording.transcript.failed`, `recording.transcript.current_changed`,
`recording.speakers.updated`, `recording.notes.updated`,
`recording.images.updated` and `recording.deleted`. The payload carries ids
and states (plus the product's own `externalRef`), never a title, audio,
transcript, note text or image. A
`recording.transcript.failed` whose `errorCode` is `superseded` is a version
someone replaced on purpose, not a failure to retry:

```json
{ "id": "…", "type": "recording.transcript.ready", "lane": "workspace", "workspaceId": "…",
  "workspace": { "id": "…", "externalSource": "product:production", "externalId": "tenant-42" },
  "occurredAt": "2026-10-24T09:12:03.120Z",
  "data": { "recordingId": "…", "ownerSubjectId": "…", "visibility": "private",
    "externalRef": "project:42", "state": "ready", "versionId": "…", "previousVersionId": null } }
```

Read the recording through the API for its details.

A meeting ended because its device never came back sends `recording.finished`
with `versionId: null`, `interrupted: true` and its `errorCode`
(`capture_interrupted` or `no_audio_received`); see
[When the device never comes back](#when-the-device-never-comes-back).

A recording made or changed with a personal key or connected agent limited to
selected workspaces is marked so, and its events from then on carry the mark,
also after someone else changes it. An earlier event no automation has read yet
counts as marked too. An automation such an event starts never
uses a chat's [full access](mcp-surfaces.md). Neither the API nor a webhook
shows the mark, and recordings from before the upgrade have none.

## Dictation

Composer dictation (the microphone button in a message box) is a recording
too, with `purpose: "dictation"`. It uses the same local-first capture and
upload as a meeting, so a closed tab, a killed phone app, a dropped
connection or a failed transcription never loses what was said.

A dictation differs from a meeting in a few ways:

- It has exactly one `microphone` track and is always private. Sharing it
  answers 409 `dictation_private`.
- It is transcribed with the workspace's voice input (its provider choice and
  the voice input setting), not `settings.recordings.transcription`. Creating
  one answers 403 with `details.code: "policy_blocked"` when voice input is
  off, and 503 when no voice input provider is available.
- Its `transcription` can name only the `language` spoken (an ISO 639-1 or
  639-3 code such as `nb` or `en`) and `keyterms`, the person's vocabulary;
  anything else answers 400. Without a language, the provider detects it. A
  dictation does not take the workspace's meeting language, because people
  dictate in more languages than they hold meetings in. Keyterms reach a
  model that takes them (ElevenLabs Scribe and Azure Speech as keyterms,
  OpenAI and Azure OpenAI as the prompt) and are left out for one that
  doesn't.
- It is billed like voice input: each piece is charged against the
  dictating person's usage, and a refused charge fails the transcript with
  that code (for example `insufficient_credits`).
- It sends no webhook events, never appears in Meetings or in
  `meetings_search`, and gets no live preview (409 `not_a_meeting`).
- The worker deletes it a day after it is heard. Clients normally delete it
  sooner, as soon as its text is in the draft.

`GET …/recordings?purpose=dictation` lists the caller's own dictations that
are still kept, newest first. A client that opens a composer uses it to
offer the text of a dictation an earlier page, tab or device left behind.

`useVoiceInput` (in `@opengeni/react/recordings`, used by the web composer)
and `useNativeDictation` (in `@opengeni/react-native/recordings`) do all of
this; their `language` option (and `ComposerTranscriptionControl`'s
`language` prop) sets the language each new dictation is heard in, and
`useVoiceInput`'s `keyterms` the words it listens for. Taking
the text deletes the dictation first and inserts the text only
if that delete succeeded or couldn't reach the server, so two tabs never
insert the same speech twice. With `useVoiceInput`'s `sessionId` (the web
composer passes its chat's), taking the text calls
`POST …/recordings/:recordingId/take` with that chat instead of deleting:
the dictation is marked taken into the chat and kept until its usual expiry,
and the next message its owner sends there carries a reference to it (see
[Recordings for the chat's agent](#recordings-for-the-chats-agent)). A
second take answers 409 `already_taken`, so two tabs still never insert the
same speech twice. Cancel deletes the dictation, while
it records or while it is being heard, so nothing offers it again; a host
that keeps speech (the desktop app) gets its copy first, through `onAudio`
with `cancelled: true`, when it is longer than three seconds. Something
other than the person ending the dictation, such as live voice taking over
or another chat opening, calls `setAside()` instead, which keeps anything
longer than three seconds to insert later. A client without the recordings API (only
`transcribeAudio` or, on a phone, `transcribeExpoRecording`, both of which
also take a `language`) records in memory and
sends one request, as before.

### Dictation from anywhere (desktop)

In the desktop app, a shortcut dictates into whatever app has the cursor:
press it, speak, press it again (or hold it while speaking), and the text is
typed there. Each dictation is an ordinary dictation recording of the
signed-in person, so it is kept the same way: a failed transcription offers
Retry, and a dismissed one stays saved for the composer to offer. A
cancelled one is deleted; its speech (after the first few seconds) is kept
only in the app's recent dictations. The pieces:

- The main process (`@opengeni/desktop/dictation`) owns the shortcuts, a
  small window at the bottom of the screen that shows the dictation's
  progress, and where the text goes. It types the text by pasting it and
  then puts the person's clipboard back, or only copies it. Several
  shortcuts can each have their own language (one for English, one for
  Norwegian); most people keep the one, which detects the language. On macOS
  a shortcut can be modifier keys alone (Control and Fn by default) and
  typing needs Accessibility. On Windows it pastes with PowerShell; on Linux
  with xdotool (X11), wtype or ydotool (Wayland), and only copies without
  them.
- The person can list a vocabulary (names and terms, one per line) that
  every dictation listens for, and set two more shortcuts: one that
  transcribes the last dictation again and types it, and one that cancels
  the dictation in progress, as the window's Cancel button does. Escape is
  left to the app the person is typing in.
- Each shortcut can also pick its own model from the workspace's
  `voiceInput.models` (client config). A dictation recording may name a
  `providerId` and `model` in its `transcription`; the server accepts only a
  model it offers for dictation, and that dictation is heard by exactly
  that model, with no fallback to another provider. A dictation that names
  none uses the workspace's voice input provider, as before.
- The last 50 dictations are kept on the computer, each with its text and
  its speech (up to 32 MB each, readable only by the person). From the
  settings page the person can copy a text, play its speech, or transcribe
  it again; transcribing again uploads the kept speech as a new dictation
  (`uploadRecordingAudio` in `@opengeni/sdk/recordings`) and replaces the
  text. A cancelled dictation is kept there too, marked "Cancelled, not
  transcribed", with its speech and no text until it is transcribed again;
  the retry shortcut transcribes the newest kept dictation, cancelled or
  not, and types it. Clearing the history deletes the speech too.
- While dictation is on, the app opens (without a window) when the person
  logs in, so the shortcuts work from the start.
- `DesktopDictationHost` (`@opengeni/react/desktop-dictation`), mounted once
  on the signed-in pages, records and transcribes when the app asks, with
  `useVoiceInput`. When no page is open, the app opens one in the background
  and starts once it listens.
- `DesktopDictationSettings` is the stock settings UI, or build your own on
  `useDesktopDictation()`.

An Electron app other than Opengeni's wires it like system audio:

```ts
// Main process
import {
  createDesktopDictation,
  ENGLISH_DICTATION_WORDS,
  handleDictationIpc,
} from "@opengeni/desktop/dictation";

const dictation = createDesktopDictation({
  productName: "Example",
  dataDir: app.getPath("userData"),
  reveal: () => showMainWindow(),
  wake: () => openMainWindowInBackground(), // optional
  // optional: the small window's words in the app's language (English by default)
  words: () => ({ ...ENGLISH_DICTATION_WORDS, transcribing: "Transkriberer…" }),
  // optional: the language the first shortcut hears until the person picks another
  // (it detects the language by default)
  language: "nb",
});
handleDictationIpc({ ipcMain, dictation, allow: (event) => assertYourWebApp(event) });
dictation.start();
app.on("will-quit", () => dictation.stop());

// Preload of the web app's window
import { exposeDictation } from "@opengeni/desktop/preload/dictation";
exposeDictation(); // defines window.opengeniDictation

// Web app, on the signed-in pages
<DesktopDictationHost client={client} workspaceId={workspaceId} />
```

The settings page (`DesktopDictationSettings`) and the host's failure messages
use the `desktopDictation.*` keys of the React messages, so a translated
catalog covers them. The app's status names problems by code
(`shortcutErrors[].problem`, `paste.blocker`) for the page to put in words.

## Voice calls

A voice call with an agent is a recording too, with `purpose: "call"`, so
the chat's agent can later hear or see exact stretches of it (see
[Recordings for the chat's agent](#recordings-for-the-chats-agent)). The
caller's client creates it when the call starts:

```http
POST …/sessions/:sessionId/realtime/:realtimeId/recording
{ "recordingId": "<client uuid>", "audioMimeType": "audio/webm", "startedMillisecondsAgo": 1200 }
→ { "recording": { … }, "elapsedMilliseconds": 1234, "created": true }
```

- Only the call's owner can create it, for a call in that chat; creating it
  again for the same call returns the same recording (`200` and
  `created: false` rather than `201`). Another chat's call answers `404`.
- It is always private to the caller, never listed (`GET …/recordings`
  leaves it out), never shared, never transcribed and sends no events. It
  needs no `finalize` (`409 call_recording`).
- It has two tracks. Track `0` is the caller's microphone in `audioMimeType`
  (`audio/webm`, `audio/ogg`, `audio/mp4` or `audio/aac`). Track `1`
  (`source: "shared_video"`) holds what they shared from their camera or
  screen as JPEG frames, one per chunk, at most 1280 pixels on the longer
  side and 2 MB each.
- Only durations cross the wire, never a device's wall-clock time, so a
  device clock that is off moves nothing. The client says how long ago it
  started capturing (`startedMillisecondsAgo`, on its own monotonic clock);
  the server starts the call clock that long before its own now (at most
  ten minutes) and answers with the call clock's time now
  (`elapsedMilliseconds`). The page that created the recording uses its
  capture clock as the call clock; a page that found it already there (a
  reload, a second tab) adds `elapsedMilliseconds` less its own capture
  clock at the answer.
- Chunks go up through the recording's ordinary `uploads` and
  `chunks/complete`, with `startMilliseconds` on the call's clock.
  Everything about the call (frames, audio, the hand-off transcript's times)
  uses this one clock. For a call, `chunks/complete` also answers `refused`:
  chunks it will never take (a frame that is not a whole JPEG within the
  limits, or stored bytes of the wrong size). Their bytes are deleted and
  the client gives them up as gaps; `missing` chunks are sent again with
  backoff, a few times at most.
- The recording's `durationMilliseconds` and its tracks' counts follow its
  uploaded chunks as they arrive, since a call is never finalized.
- The worker deletes it, with its chunks, a day after the server created
  it.
- A workspace that keeps no recording audio (`recordings.retention.audioDays`
  set to `0`) records no calls: this answers `409 call_recording_off`, and
  the caller's client stops recording quietly.

Recording calls is off by default in the libraries, so an embedding product
does not start recording its users' calls just by upgrading; Opengeni's own
web and mobile apps turn it on.

- React: pass `callRecording: true` to the call controller
  (`useSessionRealtime`, `SessionRealtimeControl`, or the conversation's
  realtime voice props) to record with the browser's sources, or an object
  with your own capture sources. Leave it out, or pass `false`, and nothing
  is recorded.
- React Native: set `recordCalls` on `NativeAgentCallProvider` (or
  `callRecording: true` on `useNativeSessionRealtime`), and on Android also
  set the config plugin's `call.recordCalls: true`. That option writes the
  `dev.opengeni.call.CALL_RECORDING` manifest flag, and only with it does
  the app install the recording tap on WebRTC's audio device; without it the
  audio device is left exactly as before and an Android call can record
  frames only. iOS needs no plugin option.

`createCallRecorder` in `@opengeni/sdk` does the capture and upload. On
React Native it uses the app's native taps (`createExpoCallCapture`): the
call's own microphone audio from WebRTC's audio device as AAC chunks of
about five seconds, and JPEG frames from a native sink on the shared video
track. On the web it records a copy of the microphone track with
`MediaRecorder` at about 32 kbit/s in five-second chunks. Every two minutes
it starts a fresh recorder one second before stopping the old one, so the
two overlap and nothing is lost at the switch; each fresh recorder's first
chunk is marked `startsRun`, so the server decodes an excerpt from the run
that holds it rather than from the start of the call, and refuses an
excerpt that would need more than ten minutes of decoding. It also draws
about one frame a second of the shared camera or screen, scaled to fit
within 1280x720.

Recording never slows or breaks the call: uploads are queued and retried,
the queue is bounded (frames go first, then audio), and anything that could
not be kept is left out, so the server knows it as a gap. After repeated
failed uploads, or an upload request with no answer for 20 seconds (a
stalled network neither answers nor fails), the recorder reports
`interrupted` instead of `recording`, and back once an upload succeeds. A
request with no answer after a minute is given up as a failed attempt, so
the queue never waits on it. A chunk the server refused is given up at
once, one it did not confirm is retried with backoff a few times, and once
the call ends uploads stop at a short flush deadline. A reloaded page or
second tab that joins the same call adopts the server's recording, its call
clock (from `elapsedMilliseconds`) and its chunk numbering, so both write to
one call clock. When another page took chunk numbers first, the audio queued
so far is dropped and a new run starts, so a run is never split.

The call controls in `@opengeni/react` and `@opengeni/react-native` show a
small "Recording" mark while a call records, and "Recording interrupted"
while uploads keep failing, so the caller always knows.

What is recorded, and who can read it:

- The caller's microphone for the whole call, including while they are
  muted (it records silence then, and the clock keeps running), and frames
  of their camera or screen while they share it. The agent's voice is not
  recorded.
- It is stored in the workspace's object storage like other recordings,
  private to the caller.
- It is kept a day after the server created it, never longer than the
  workspace's `recordings.retention.audioDays`; with `0` nothing is
  recorded.
- The caller can read it, and the chat's agent can fetch stretches of it on
  the caller's own turns. An excerpt the agent fetched becomes part of the
  chat, so anyone who can read the chat can see or hear that excerpt (see
  below for how long it is kept). An excerpt is served only through its
  chat's routes, on the chat's access: never by its file id, so never as a
  workspace file, download link, listing, message attachment, Office copy,
  Knowledge source, published artifact or Slack share. The server marks
  each excerpt file with its chat when it is cut, and every read by file id
  (in the API and in the database's own routines) refuses a file so marked.
- To turn it off, leave the options above unset, or set the workspace's
  `recordings.retention.audioDays` to `0`.

A frame that looks the same as the last one uploaded is not uploaded: each
frame's signature is the mean brightness of a 32x18 grid of cells (the
browser reads it from the canvas, the native taps from the frame's luma), and
a frame goes up only when some cell moved by 8 of 255 or more, or ten seconds
after the last uploaded frame, or as the last frame when sharing stops. A
still screen share therefore costs one frame every ten seconds instead of one
a second; a typed line or a moved cursor is a change. The frames tool treats
a skipped stretch as unchanged: a frame stands for every moment until the
next one when they are at most twelve seconds apart and no frame chunk
between them was lost.

On mobile data the shared video goes up twice (to the voice provider and,
at most one frame a second, to the recording); the recording's copy is a
small fraction of the call's own video, and a still picture costs one frame
every ten seconds.

## Recordings for the chat's agent

The chat's agent gets text only: a voice call's hand-off is the transcript
(each line stamped on the call's clock, such as `[01:42] user: …`), and a
dictated message is its transcript. When the exact sound or picture matters
("what's this error on my screen", "how did I pronounce it"), the agent
fetches just that stretch with one of two tools:

- `recording_audio`: the audio of a call or dictation recording from one
  time to another, at most two minutes a call. Offered only when the chat's
  model takes audio input on its route (see below).
- `recording_frames`: one frame at a moment, or one every n seconds across a
  stretch, at most eight a call. Offered when the chat's model takes images.

They are never listed: no tool list, search or group shows them, and a
request declares them only once the agent loads them by exact name, so a
chat that never fetches a recording pays nothing for them. They need the
chat's tool search router; a chat without one gets neither, and no notice.

The agent learns of them from a short line, added once per chat (and again
only if a compaction dropped it) to the turn of the first message that has
a recording behind it, followed by a reference line naming that recording.
Every reference line also ends with the tools it can be fetched with, so it
stands on its own on a later turn, where the notice is only history:

```text
[Opengeni recordings] Voice calls and dictated messages in this chat are kept as short-lived recordings. When the exact sound or picture matters, fetch only the stretch you need with recording_audio and recording_frames: …
[Opengeni recording reference] This hand-off came 03:12 into voice call recording <id>, which has frames of what the caller showed; times in the hand-off are on the call's clock; fetch stretches with recording_audio or recording_frames.
```

A dictated message carries `The person dictated this message and may have
edited the text before sending, so the recording is what they actually said.
Dictation recording: <id> (00:14); fetch stretches with recording_audio.`
instead, on a model that takes audio. Both lines are new items of that turn;
nothing sent earlier is changed.

Each tool states its cost: about 1,200 input tokens per minute of audio
(what the OpenAI API billed in a measured request; its documentation says
about 600) and about 1,100 per frame. A request over a limit is refused with
what it would have cost, for example `Not fetched: 10:00 of audio would cost
about 12,000 input tokens, over this tool's limit of 02:00 (about 2,400
tokens) per call.` Stretches that were not recorded come back as silence (or
no frame) and are named in the result.

An excerpt is cut once, on the server: audio as MP3, decoded from the
recording's chunks with the worker's ffmpeg, frames as the uploaded JPEGs.
It is kept as an immutable file with the same lifecycle as a tool result's
retained screenshot, so every later request of the chat sends the same
bytes, even after the full recording is gone. Excerpts stay with the chat
and are deleted with it; they never appear in Files.

An excerpt is read only through its chat, by people who can read the chat.
The database enforces this against releases that predate the rule too: a
row-security policy on `files` hides every excerpt from a transaction that
does not declare it applies the rule, which only releases from this one on
do. So an earlier API or worker, during a rolling upgrade or after a
rollback, never lists or serves an excerpt to anyone; it answers as if the
file did not exist, and the chat serves it again once the current release
runs. Nothing needs to be switched on or off for this. Excerpts are only
kept once that policy exists. The runtime database logins never bypass row
security (readiness refuses them otherwise); an embedding host that connects
under its own role with the scoped RLS strategy keeps this guarantee only if
that role does not bypass row security either.

The workspace's recording audio retention (`recordings.retention.audioDays`)
applies here too:

- Unset: excerpts stay with the chat until it is deleted.
- `0` (keep no audio): calls record no media, neither tool is offered, no
  notice or reference line is added, and a dictation is not taken into a
  chat: `POST …/recordings/:recordingId/take` deletes it and answers
  `{ "taken": false }`, so its message is its text alone and no audio is
  left. Excerpts already kept expire at the retained-media reaper's next pass
  (every 15 minutes), and call recordings at the retention sweep's next pass.
- `N` days: each excerpt stores the expiry `N` days after it was fetched, and
  the same reaper that expires screenshots removes it then. Call recordings
  themselves last a day after the server created them, never longer than `N`.

An excerpt's expiry only ever moves earlier. Shortening `N` (or setting `0`)
also reaches excerpts already kept: at its next pass the reaper expires every
excerpt fetched longer ago than the new `N`. Lengthening or unsetting `N`
applies to excerpts fetched from then on and never extends one already kept.
Once an excerpt is gone (its retention passed, the workspace's storage quota
evicted it, its bytes failed their integrity check, or it was deleted), every
later request shows `[Audio excerpt <id> is no longer kept. If its recording
is still kept, fetch that stretch from it again.]` (or `[Frame <id> …]`) in
its place. That changes the earlier item once and it never comes back.

Audio input is offered per route, by evidence: a route is switched on only
after a real request on it took audio inside a tool result. Today that is
the OpenAI API's Responses route (for models that declare audio input)
and Codex subscription Responses with `gpt-6.3-astra`. Other Codex models,
Azure OpenAI and Anthropic routes get frames only. The model hearing a saved
excerpt is the chat model, independent of the live voice model.
On Codex, excerpts fetched before this support was added keep their old
omission text, including in a fork. Request the stretch again to hear it.

A model declares audio input in its catalog entry (`inputModalities`
including `audio`). Models served with a workspace's or organization's own
OpenAI API key and the Codex subscription catalog declare it for
`gpt-6.3-astra` by default. Every other catalog
entry, such as a model a deployment configures itself in its model catalog
(even one that reaches the same OpenAI model), gets the audio tool only once
its entry lists `audio` among its `inputModalities`; until then it gets
frames only.

## Deletion

`DELETE …/recordings/:recordingId` hides the recording at once; the worker
then removes its audio, transcripts and speaker matches. Its speakers' voices
leave the voiceprints they taught when it is hidden, so a deleted meeting
never suggests anyone.

### Deleting only the audio

A product that keeps audio for less time than transcripts (90 days of audio
and 12 months of transcripts, say) deletes one meeting's audio when its own
period ends, before any workspace-wide retention would:

```http
DELETE …/recordings/:recordingId/audio
```

It deletes the stored audio of every track (the uploaded pieces, the prepared
playback files and the saved speaker scans) and keeps the transcripts, their
speakers and edits, the notes and the images. It answers `200` with the
`Recording`, whose `audioDeletedAt` is now set and whose tracks are no longer
`playable`. This is the same deletion the workspace's `retention.audioDays`
setting makes, for one meeting.

- Only the person who recorded the meeting can, with `sessions:create`, as
  for deleting it: anyone else who sees it gets `403`, anyone who doesn't
  gets `404`.
- Calling it again returns the meeting unchanged. If a call fails part way,
  calling it again finishes the deletion.
- It answers `409` while the meeting is still recording (`still_capturing`)
  or a transcript is being made from its audio (`transcript_pending`); try
  again once the transcript settles. Only meetings have audio to delete this
  way (`not_a_meeting` otherwise).
- Afterwards the meeting can't be played (`tracks/:trackNumber/audio` answers
  `409` `audio_deleted`) or transcribed again (`409` `audio_deleted`).
- It sends no webhook event; `updatedAt` and `audioDeletedAt` change on the
  meeting.

The SDK's `deleteRecordingAudio(workspaceId, recordingId)` in
`@opengeni/sdk/recordings` returns the updated meeting.
