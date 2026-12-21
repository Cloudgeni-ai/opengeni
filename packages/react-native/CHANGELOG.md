# @opengeni/react-native

## 6.61.1

### Patch Changes

- Updated dependencies [3688737]
  - @opengeni/react@6.61.1
  - @opengeni/contracts@6.61.1
  - @opengeni/sdk@6.61.1

## 6.61.0

### Minor Changes

- c82720a: Embedded chats can keep inference settings and usage private while offering public speed choices in web and native pickers. The text relay can serve existing chats only and opt into retained files, file reads, machine selection, sharing, browser viewing, connections and embedded apps. Apps use the viewer's permissions and host-selected tool results.

### Patch Changes

- cdd28c4: An approval card whose review offers only Decline no longer says the request is old and couldn't be recovered. It names the account owner when only they can approve, shows a host's own plain reason (one without `reasonCode`) as it is, and otherwise shows a neutral line that the action can't be approved here, since a coded policy reason says why an action asks first, not why it can't be approved. "Couldn't be recovered" now appears only when there is neither a review nor the call's arguments.
- 32bfe2b: Approval cards on web and React Native now show every supplied review field when there is no Details view. Protected values stay hidden. Cards with working Details keep the six-field summary.
- Updated dependencies [b6c33b5]
- Updated dependencies [c979328]
- Updated dependencies [cdd28c4]
- Updated dependencies [e78588c]
- Updated dependencies [2b3ea24]
- Updated dependencies [32bfe2b]
- Updated dependencies [6058c5a]
- Updated dependencies [e0a076c]
- Updated dependencies [9409a8e]
- Updated dependencies [c82720a]
- Updated dependencies [2462aed]
- Updated dependencies [2462aed]
- Updated dependencies [05eee6e]
- Updated dependencies [2fdb2ae]
  - @opengeni/contracts@6.61.0
  - @opengeni/sdk@6.61.0
  - @opengeni/react@6.61.0

## 6.60.0

### Patch Changes

- Updated dependencies [cb0301b]
- Updated dependencies [fce46ac]
- Updated dependencies [2d6cc67]
- Updated dependencies [7686dd4]
  - @opengeni/contracts@6.60.0
  - @opengeni/sdk@6.60.0
  - @opengeni/react@6.60.0

## 6.59.1

### Patch Changes

- @opengeni/contracts@6.59.1
- @opengeni/react@6.59.1
- @opengeni/sdk@6.59.1

## 6.59.0

### Patch Changes

- Updated dependencies [95fbc4a]
- Updated dependencies [d8f8390]
  - @opengeni/contracts@6.59.0
  - @opengeni/sdk@6.59.0
  - @opengeni/react@6.59.0

## 6.58.0

### Minor Changes

- fb22da1: Let a chat's agent hear and see what happened in a voice call or a dictated message, when it decides it matters.

  Recording calls is opt-in: off by default in `@opengeni/react` and `@opengeni/react-native`, so upgrading does not start recording anyone's calls. Turn it on with `callRecording: true` (React call controller, `SessionRealtimeControl`) or `recordCalls` on `NativeAgentCallProvider` (or `callRecording: true` on `useNativeSessionRealtime`); on Android also set the config plugin's `call.recordCalls: true`, which writes the manifest flag that lets the module install its recording tap on WebRTC's audio device. Without it the Android audio device is unchanged.

  A recorded call (`purpose: "call"`) holds the caller's microphone for the whole call, including while muted, at about 32 kbit/s, and up to one frame a second of a shared camera or screen (a frame nearly identical to the last one is skipped, with at least one every ten seconds). It is stored in the workspace's object storage, private to the caller, and deleted a day after the server created it, never later than the workspace's `recordings.retention.audioDays` (with `0`, nothing is recorded). Upload is best-effort through `createCallRecorder`; only durations cross the wire (the client sends `startedMillisecondsAgo`, the server answers `{ recording, elapsedMilliseconds, created }`), so a device clock that is off moves nothing. A reload or second tab adopts the server's recording, call clock and chunk numbering. `chunks/complete` answers `refused` for a call's chunks it will never take, which the recorder drops at once; unconfirmed chunks are retried with backoff a few times, and uploads end at the flush deadline after the call. The recorder reports `interrupted` after repeated failed uploads or when an upload request has had no answer for 20 seconds (a request with no answer after a minute counts as a failed attempt), and the call controls in both libraries show a small recording mark, and "Recording interrupted" in words (`snapshot.recording`). The web recorder rotates `MediaRecorder` every two minutes with a one-second overlap and marks each run's first chunk `startsRun`. A call recording's duration and track counts follow its uploaded chunks.

  Hand-off transcript lines carry times on the call's clock. Two unlisted tools, `recording_audio` and `recording_frames`, fetch exact stretches with stated costs and hard limits, offered only when the chat's model takes that input (audio only on routes with evidence, today the OpenAI API). An excerpt is cut once into an immutable file kept with the chat and replayed byte-identically; anyone who can read the chat can see or hear an excerpt the agent fetched, and it is served only through the chat, never as a workspace file, download link, search result or listing. With `audioDays` N it stores an expiry N days after it was fetched; shortening N or setting 0 expires older excerpts at the next reaper pass, while lengthening never extends one already kept, so an excerpt that is gone shows a short "no longer kept" note from then on.

  Rollout window (accepted): an API pod still on the previous release does not know that an excerpt is read only through its chat, so for the few minutes of a rollout it could list or serve an excerpt cut meanwhile to another member of that workspace. It closes when the rollout finishes.

  A dictation taken into a chat (`POST …/recordings/:recordingId/take`, `useVoiceInput`'s `sessionId`) is bound to the message that carries its id (`dictationRecordingIds`), which gets a reference to its audio. With `audioDays` 0 the take deletes the dictation and answers `taken: false`.

  Possibly breaking for exhaustive switches: the SDK's `RetainedOutputKind` union gains `recording_audio` and `recording_frame`. Everything else is additive: new purpose, track source, chunk field `startsRun`, track field `nextChunkNumber`, routes, options and exports.

### Patch Changes

- Updated dependencies [fb22da1]
- Updated dependencies [9719678]
- Updated dependencies [41fcff4]
- Updated dependencies [6ff4131]
- Updated dependencies [412fd9f]
  - @opengeni/contracts@6.58.0
  - @opengeni/sdk@6.58.0
  - @opengeni/react@6.58.0

## 6.57.0

### Minor Changes

- 90509d5: Add a default-off personal Google Antigravity subscription adapter for managed deployments. Sign-in uses the OAuth client of Google's Antigravity CLI (the deployment supplies its id, secret and redirect) and the person pastes back the code Google shows; every request is then written the way that CLI writes it. Opengeni owns Gemini tool calls and history. A missing grant or model never routes the request to a paid Gemini API.
- f7f24ea: Every capacity wait and subscription failure in the timeline now reads through a message key, on the web and in the React Native timeline. The English sentence the server records is no longer shown in its place, so a host's message overrides cover all of them.

  - New keys: `lib.subscriptionFailure.apiKeyCreditsExhausted` (an API-key provider is out of credits), `waitAccountNeedsSignIn`, `waitAccountRefusedRequest` and `waitAccountsTurnedOff` (waits recorded by code alone, for any provider), `waitNeedsAttention` (a wait reason newer than the client that needs a person), and, for failed turns, `capacityUnavailable`, `accountUnavailable` and `leaseBusyRetrying`.
  - A reason or refusal newer than the client reads as one of these generic keys instead of the recorded text. A wait flagged `actionRequired` now always shows its explanation row.
  - A turn stopped by any provider's capacity-recovery code, including Antigravity's, reads `lib.format.capacityRecoveryExhausted`.
  - `@opengeni/contracts/subscription-capacity-wait` publishes the lists a server records: `CAPACITY_WAIT_REASONS` (with `SUBSCRIPTION_PLACEMENT_WAIT_REASONS` and `PROVIDER_CAPACITY_WAIT_REASONS`), `SUBSCRIPTION_ACCOUNT_REFUSALS` and `SUBSCRIPTION_CORE_WAIT_EXHAUSTED_CODES`.

- f61efe5: GPT-Live calls on the OpenAI API's default host start faster: while a chat with such a voice is on screen, its call connection is kept prepared in advance (OpenAI Instant Connect): refreshed as the conversation or voice settings change and released while the page or app is in the background, so pressing Start applies a ready answer instead of waiting for a new negotiation, and the events data channel is pre-negotiated. The microphone is still asked for only at Start, billing still starts only when the call starts, and the server limits preparations per caller. On React Native, `SessionComposer` prepares the call its `call.sessionId` names through `NativeAgentCallProvider` (`prepareCall`; with `beforeCall`, only when the host passes `prepareCalls`). Routes without these (the EU host, Azure, the Codex subscription) start as before. The voice catalog reports `capabilities.instantConnect` and `capabilities.preNegotiatedDataChannel`; the SDK adds `prepareSessionRealtimeWebrtcConnection` and `instantConnect` and `preNegotiatedDataChannel` controller options plus `refreshPreparation()` and `releasePreparation()`. Deployments can list GPT-Live models for EU residency with `OPENGENI_GPT_LIVE_RESIDENCY_JSON` without a release.
- 78fa43e: GPT-Live voice can now run on the OpenAI API directly, with the deployment's key or a workspace's own key on the default or EU data residency host, including `gpt-live-1.2`. On models that take video, the caller can turn on their camera (or, on the web, share a screen) during a call; it is off by default and minutes with video are billed at the video price. Each live voice model now declares its capabilities (video, standby, reply timing, delegation, residency and list prices), and the voice catalog reports `capabilities` per model. The SDK adds `createGptLiveTransportStarter`, `sessionRealtimeUsesWebrtc`, a `video` controller option with `setVideoSource`, and `videoActive` on renew and end requests. All additions are optional; existing calls behave as before.
- f61efe5: Video calls now show the caller what they share in a live self-view tile that floats in a corner over the call, as in phone voice apps. Drag it to another corner; a tap does nothing. Its X stops sharing like the call bar's button, and a switch-camera button flips between the front and back camera (phones start on the back camera). On the web, a shared screen shows in the same tile. If camera permission is denied, the call stays on voice with a short notice. The controller snapshot's `video` now includes the shared `track`; React Native adapters can provide an optional `VideoView` (the bundled `react-native-webrtc` adapter does).
- 980c09a: Let `useOpenGeniNativeSession` hosts supply `composerOptions.sendExtras` and observe `onSubmitted` so a selection travels with the exact message sent, including when delivery waits for a connection.

  On web and native, supply `sendExtras.hostAttachmentId` to keep a refused selection with its message for Retry. Hosts can use this local ID to identify a pending or failed message after a restart and implement `restoreHostAttachment` for safe editing.

  Native hosts can opt into `prepareModelContext` to complete a message's context once at submission. The composer confirms the saved message before delivery and reuses its context on retry.

- 64ca3d2: A message can carry its own hidden model context. The composer's `send`, `sendToQueue`, `sendAlternate` and `steer` accept `(text, { modelContext })` (`ComposerSendOptions`): the context goes with that message only, in place of `sendExtras.modelContext`, and is frozen into it like the composer's extras, so a retry sends the same bytes. It wins over `prepareModelContext`, which is not called for that message. The draft and the host's `sendExtras` are not changed, and a send without options is exactly as before. Host components drawn inside a conversation get the same send from `useConversationSend()` (`undefined` while the chat can't take a message); `SessionConversation` and `NativeSessionScreen` provide it, and a custom `MessageTimeline` can wrap itself in `ConversationSendProvider`.
- aeebe5f: Stop, end call and finish dictation no longer look alike in the chat composer.

  - Ending a voice call is a red "End call" button with a hang-up icon, grouped with the call's mute and speaker controls. Hanging up only ends the call: the last words of the call are now added without resuming a chat that was paused during the call.
  - While a voice call is live or reconnecting, the composer shows no Stop button: the call's own controls are the only ones in that row, and the person stops work by saying so. Stop comes back as soon as the call ends or fails while work still runs. `ChatComposer` takes `callActive` for this, and the realtime voice control reports it through `onCallLiveChange`. On React Native, `ComposerCall` takes `live` (the chat's call button stands in for Stop meanwhile) and `useNativeAgentCall()` reports `live`.
  - While dictation records, and while it transcribes after Done, it takes the whole composer toolbar row at every width: × to discard at the start, a live waveform and the clock across the middle, and a "Done" button with a check at the end (its accessible name reads "Done, add to message"). The model picker, the voice-call button, Queue, Stop and Send come back when it finishes.
  - Hosts can opt in to a Stop confirmation with `confirmStopBeyondReply` on `useComposer` (and `useOpenGeniNativeSession`). Stop then stays one click when only the chat's own reply runs; when it would also end working sub-chats or running background commands, the composer asks "Stop this chat, 6 agents and 2 commands?" with Cancel and Stop. Without the option Stop stops everything at once, as before.
  - The control route takes an optional `expectOnlyReply` with `stop`: when the stop would end more than the reply, nothing stops and the route answers 409 `stop_needs_confirmation` with the counts. `stopSession` in the SDK takes the option, and `stopNeedsConfirmation(error)` reads the counts. Servers without it ignore the flag and stop everything.

### Patch Changes

- 1141509: With the keyboard up in a phone chat, a tap on a message puts the keyboard away again, as a tap anywhere else in the conversation does. Since message bodies show their copy and time on a tap, each one took the touch itself, and the conversation (which only dismisses taps no control takes) never saw it, so only a swipe down closed the keyboard. A tap on a message while the keyboard is up now only closes the keyboard; links and buttons still work on the first tap, and a long press still selects text.
- c019bfa: Renaming a meeting on the phone starts from the title the page shows ("Meeting Dec 17 at 09:22"), not the server's raw default ("Recording 2026-12-17 08:22 UTC"), as on the web.
- 1a41fdc: The native timeline no longer scrolls when a row the reader touched changes its own height. Tapping inside a host-rendered card at the end of the conversation (which then shows a placeholder and its rows) used to follow the end on every content-size change, so the card jumped up under the top bar. The reader's place is now kept until something new arrives or they follow again; streaming, new messages and late layout nobody touched still follow as before.
- 6ccbcea: The timeline keeps the reader's place when a row they touched grows, even if session events that show nothing new arrive before it grows (for example, status updates while a host card loads more rows after a tap). Only a new row, more streamed text, or a step's changed status or output re-enables following the answer.
- e083f49: A meeting whose audio was deleted no longer offers "Transcribe again", which can't work without the audio. The web meeting page hides it from the menu, the transcript panel and the retry buttons on a failed transcript, and the phone's meeting screen leaves it out of its actions. Asking for a new transcript of such a meeting through `POST /v1/workspaces/:workspaceId/recordings/:recordingId/transcripts` now answers `409` `audio_deleted` ("This meeting's audio was deleted, so it can't be transcribed again.") before choosing a model or checking credits, so another model or an empty balance no longer gives a different, misleading error.
- 2f7edd6: A model id that the catalog redirects to a newer model (a catalog alias) now shows and is marked selected as that model in pickers and chat headers, instead of as an unknown model. Resuming a goal on a redirected id checks retirement and workspace policy against the model it now runs on.
- 0e4ae1e: The mobile queue's Steer button now sends all waiting messages together, in queue order, and shows how many it will send. Web and mobile share `useSteerAllQueued` from `@opengeni/react/session` so a tap also includes messages still being placed. Steer on an individual row still sends only that message.
- Updated dependencies [7c35d1a]
- Updated dependencies [90509d5]
- Updated dependencies [1586a89]
- Updated dependencies [e8e5cdf]
- Updated dependencies [ee2dcc8]
- Updated dependencies [f7f24ea]
- Updated dependencies [f7081ae]
- Updated dependencies [8c84655]
- Updated dependencies [06e2474]
- Updated dependencies [522e001]
- Updated dependencies [8f2b2bb]
- Updated dependencies [944b52e]
- Updated dependencies [c019bfa]
- Updated dependencies [a179b7a]
- Updated dependencies [f61efe5]
- Updated dependencies [78fa43e]
- Updated dependencies [f61efe5]
- Updated dependencies [3535671]
- Updated dependencies [5804897]
- Updated dependencies [f1a565d]
- Updated dependencies [88dcf8c]
- Updated dependencies [e8e5cdf]
- Updated dependencies [368d2e9]
- Updated dependencies [980c09a]
- Updated dependencies [e083f49]
- Updated dependencies [308f03b]
- Updated dependencies [74cdda2]
- Updated dependencies [1f3dab6]
- Updated dependencies [65b1206]
- Updated dependencies [64ca3d2]
- Updated dependencies [d63c191]
- Updated dependencies [4eca5ab]
- Updated dependencies [408194d]
- Updated dependencies [6d3e512]
- Updated dependencies [ee9a6ad]
- Updated dependencies [ddd0ccd]
- Updated dependencies [9c72da2]
- Updated dependencies [bfb4eda]
- Updated dependencies [2f7edd6]
- Updated dependencies [d4f4399]
- Updated dependencies [66b65b5]
- Updated dependencies [f1a565d]
- Updated dependencies [744c41e]
- Updated dependencies [e62d8a7]
- Updated dependencies [3e546d3]
- Updated dependencies [4e641c5]
- Updated dependencies [72e26b4]
- Updated dependencies [0e4ae1e]
- Updated dependencies [aeebe5f]
- Updated dependencies [14738c7]
- Updated dependencies [3c2168e]
- Updated dependencies [f051e3b]
- Updated dependencies [3cd6382]
- Updated dependencies [f9befb7]
- Updated dependencies [7a5d1be]
  - @opengeni/contracts@6.57.0
  - @opengeni/sdk@6.57.0
  - @opengeni/react@6.57.0

## 6.56.1

### Patch Changes

- Updated dependencies [5888465]
  - @opengeni/sdk@6.56.1
  - @opengeni/react@6.56.1
  - @opengeni/contracts@6.56.1

## 6.56.0

### Minor Changes

- f46cb10: Hosts that look up record names can set `showArgumentsWhileLoading={false}` on approval cards to avoid flashing raw identifiers while a review loads. The compact heading prefers the host's action title or formatter over the supplied title. The default still shows the call's arguments. Approve waits and Decline stays available in both modes.

### Patch Changes

- Updated dependencies [f46cb10]
  - @opengeni/react@6.56.0
  - @opengeni/contracts@6.56.0
  - @opengeni/sdk@6.56.0

## 6.55.1

### Patch Changes

- 4303499: Session list totals read with `scheduledRuns: "group"` add `groups[].foldedChats`: the rows the folded project page lists, with each automation's runs counted once, so a project's count can match its rows. `groups[].chats` is unchanged and still counts each run on its own. `scheduledTaskIdOf` and `scheduledRunsOf` move to `@opengeni/react/session-list-model` so native lists fold runs by the web rail's rule, and the native session row shows how many runs an automation's row stands for. The phone app's chats menu now folds automation runs into one row, as the web rail does.
- cf42fa3: The phone app finds previously opened chats across workspaces as you type. It requests compact results from recently used workspaces first, then continues through the rest without increasing parallel requests. Native session rows can display a summary or a remembered title while the full row is unavailable.
- f9b4ca2: Approving an update to a Skill now shows what changes instead of the whole new file. The Skill card in a chat, the "Save this Skill?" question and Knowledge > Review show the name and description as old → new. Each added, removed or changed file follows with its added and removed lines, and unchanged lines fold behind "Show N unchanged lines". It scrolls inside the card, so Save stays in reach. If the current version can't be read, the review says so, shows the proposed files and offers Retry. A new Skill still shows its files. These views share one changes view with agent, setting, app and connection update approvals. In that view, an added or removed blank line now shows and counts as a change; only unchanged blank lines are left out. In markdown, lines inside a fenced block show as written in the mono face, a nested bullet keeps its indent, and a change markdown would render the same (such as a heading's level) shows as written. A Skill file whose line endings change says "Line endings change to CRLF" (or LF), so a script converted to CRLF doesn't read as unchanged. In a file that mixes line endings, each CRLF line reads with a ␍ mark, so an ending that changes on any line shows in the diff. A large change draws 400 rows at first, with the rest behind "Show more · N lines left", so a big added file opens quickly; the +N/−N counts still cover the whole change. The diffs in one approval share those 400 rows in order; a file past them shows its name and counts, with "Show changes" to draw it. Opened unchanged lines show 400 at a time in place, with "Hide unchanged lines" to fold them again, so opening them never pushes a change out of view. `DiffView` takes `initialRows` for this. Word highlights are worked out only for the rows drawn (`buildDiffRows(lines, context, { words: false })` with `drawnRowWords`), within a work budget per page; a pair past it, or one that would split into more than 120 highlights, shows as whole lines, and a diff starts over when its text changes. The diffs in one approval share that word work and their line alignment; a file past the alignment budget shows its name and "Show changes", and is compared when opened, so a small edit never reads as a rewrite. The diffs in one approval also share a budget of 100,000 lines built up front; a file past it, such as a large deleted file, shows its counts and is built when opened. A file too large to compare line by line says so next to its counts, and its rows are built only when opened too; `DiffView` takes `stats` to show those counts first. A file that starts with no rows is diffed into rows only when opened. In SKILL.md, the text after the metadata stays as written, so removing a blank line there shows.

  `HumanInputForm`'s `loadSkillReview` is also called for an update, with `revisionId` set to the reference's `expectedRevisionId`. That read is used only when it returns exactly that revision.

  On React Native, the "Save this Skill?" question shows the same preview through the new `HumanInputCard` `loadSkillReview` prop, which `NativeSessionScreen` provides from its client. As on the web, Save waits until that exact proposal has been read and checked. An update approval's Details also show what changes. The details include the "Changed since this was requested" notice and "Also sets …". The values sent stay one tap away. A screen reader hears each changed line as "Added: …" or "Removed: …".

- Updated dependencies [ac8a74f]
- Updated dependencies [299bbeb]
- Updated dependencies [4303499]
- Updated dependencies [cf42fa3]
- Updated dependencies [f9b4ca2]
  - @opengeni/react@6.55.1
  - @opengeni/contracts@6.55.1
  - @opengeni/sdk@6.55.1

## 6.55.0

### Patch Changes

- 0142964: Keep incoming calls and answers while the host restores sign-in. Never prepare or claim a call with the startup client, and discard calls that ended or expired before the account was ready.
- Updated dependencies [3ecd3f2]
- Updated dependencies [c8cc9dc]
- Updated dependencies [999566d]
- Updated dependencies [daead38]
  - @opengeni/sdk@6.55.0
  - @opengeni/react@6.55.0
  - @opengeni/contracts@6.55.0

## 6.54.0

### Patch Changes

- Updated dependencies [e93f90b]
- Updated dependencies [8ae883d]
- Updated dependencies [d162fe5]
- Updated dependencies [e329042]
- Updated dependencies [db7b80e]
  - @opengeni/contracts@6.54.0
  - @opengeni/react@6.54.0
  - @opengeni/sdk@6.54.0

## 6.53.1

### Patch Changes

- Updated dependencies [389ca7f]
- Updated dependencies [9aaab1a]
- Updated dependencies [0ff0917]
  - @opengeni/react@6.53.1
  - @opengeni/sdk@6.53.1
  - @opengeni/contracts@6.53.1

## 6.53.0

### Patch Changes

- 202ba39: Calmer chats on phones and pages that open at once. On touch screens only the latest reply shows its copy, feedback and time row; tapping another message shows its row and tapping again hides it (web and the iOS app; with VoiceOver on, every row shows). Pages people move between load ahead of time in every browser, not only the desktop app, and a chat you have seen draws at once while it refreshes. A paste over 20 lines or 2,000 characters becomes a "Pasted text · N lines" attachment once who can see the chat is known (a new conversation from `useNewConversation` keeps it as text); tapping it puts the text back in the box to edit, and a paste whose upload fails goes back into the box on its own. Every model reads pasted text in full in the message, as long as it fits comfortably in what the model can take; a longer one stays a file the agent reads, and a briefly unreadable file retries the turn. The standalone composer's model picker (`Composer.ModelPicker`, and `ChatComposer`'s `models` prop) is now the same picker as the app's composer, in its model-only form; the select-style `ModelPicker` stays exported. On a phone's screen keyboard, Return adds a new line and the send button sends; Enter still sends with a hardware keyboard, including a tablet's keyboard case. `@opengeni/contracts` now exports `API_MAX_REQUEST_BODY_BYTES`, the API's request body ceiling. `useFileAttachments` gains `pastedTextFile`, which turns a paste attachment back into its text; `pasteAsFile`, which a host sets to `true` once it knows who will see the chat so the composer makes long pastes attachments (a host that passes `useFileAttachments` straight to the composer keeps long pastes as text); a `draftKey` option that keeps a paste still uploading when its chat closes and brings it back when that chat opens again; and a `pasteUploadsReady` option that holds such a paste's upload until who can see the chat is confirmed (or, when that can't be confirmed, puts its text back in the box). `useChannels` gains `listed`, true once its own read of the project list has succeeded, and a `freshRead` option that reads the list anew on mount instead of reusing a read that finished moments ago.
- f2c1ceb: The rolling activity line (the one-line "Working · 43s" step under a running turn) always shows its current step on one line. A step whose title could wrap, such as a host tool renderer's title with `whitespace-normal` or a long label shown while a renderer loads, grew taller than the line's window and showed as two half-cut lines. Nothing inside a step on that line wraps now, whatever the renderer draws, and a long title ends in an ellipsis. A title with nothing beside it also uses the whole line instead of stopping at three quarters of it; details that follow a title still keep a quarter. In `@opengeni/react-native`, a long compact title shrinks into the room the icon leaves, so its ellipsis shows inside the line, and a title the renderer drew itself is held to one line.
- Updated dependencies [202ba39]
- Updated dependencies [56f0971]
- Updated dependencies [9e9e597]
- Updated dependencies [e046b81]
- Updated dependencies [a1bc39f]
- Updated dependencies [2b9baf6]
- Updated dependencies [f2c1ceb]
- Updated dependencies [48de3a3]
  - @opengeni/contracts@6.53.0
  - @opengeni/react@6.53.0
  - @opengeni/sdk@6.53.0

## 6.52.0

### Patch Changes

- 2ee259d: On phone web, the chat's jump buttons and Goal and Activity chips float over the conversation instead of taking their own rows, as in the mobile app. Back to your message and Jump to latest stack at the right edge, and the Goal and Activity chips sit at the bottom-left over the messages as their own pills. The wait, the queue, notices and panels stay in the status row, and desktop and wide layouts are unchanged. `MessageTimeline` adds `floatingControls` and `SessionChrome` adds `floatingSignals`; both are off by default.

  On phones, web and the mobile app, the floating chips and Jump to latest sit just above the composer, as close as the chips were when they had their own row. In the mobile app, `SessionComposer` no longer keeps empty room above its surface when its `above` content renders nothing.

- Updated dependencies [79ae8ba]
- Updated dependencies [2eb6fba]
- Updated dependencies [8a9ab2a]
- Updated dependencies [7f166a4]
- Updated dependencies [2ee259d]
- Updated dependencies [626b967]
  - @opengeni/contracts@6.52.0
  - @opengeni/react@6.52.0
  - @opengeni/sdk@6.52.0

## 6.51.1

### Patch Changes

- Updated dependencies [0509f23]
  - @opengeni/react@6.51.1
  - @opengeni/contracts@6.51.1
  - @opengeni/sdk@6.51.1

## 6.51.0

### Minor Changes

- 21a4479: Messages sent from the phone without a connection wait on the device and go out once each, in order, when the connection is back, also after the app restarts or while the chat is closed. `useComposer` gains an `offlineSendQueue` option (off by default, so the web composer behaves as before) and pending messages report why they wait in `waiting` (`"connection"` for the first, `"earlier"` for the ones behind it, which can be removed: they have never been tried); `listPendingComposerSendTargets` and `subscribeComposerSends` let a host send for chats no screen has open. Under the option, editing a refused message keeps the ones behind it waiting and sends the edit in its place. `useOpenGeniNativeSession` takes the same option (off unless set), `OpenGeniNativePendingSends` sends for closed chats and reports a refused send (`onSendFailed`), and both timelines show "Waiting for connection" or "Waiting to send" in place of such a message's time. The native timeline reports whether its newest messages are in view after the layout or scroll that measured it, with the `throughSequence` that layout was rendered with (`onNewestInView`), `useOpenGeniNativeSession` takes `readThrough` (the newest sequence the person has seen; omitted, everything loaded counts as read as before) and `useSessionReadAcknowledgement` takes `seenThrough`, so replies that arrive while the reader is scrolled up or the screen is covered stay unread. A `NativePersistenceAdapter` may now list its keys (`keys()`, implemented by `createHydratedPersistenceAdapter`), and an optional `network` adapter turns the system's connection changes into `online` and `offline` events. The environment's `window.sessionStorage` is now its own even where the host window has a storage getter. A send or new chat whose answer never came now reads "Couldn't confirm it was sent." everywhere; under `offlineSendQueue` the chat's line leaves out the reference, which stays on the message as `correlationId`.

### Patch Changes

- Updated dependencies [68d6d49]
- Updated dependencies [68d6d49]
- Updated dependencies [68d6d49]
- Updated dependencies [21a4479]
- Updated dependencies [68d6d49]
- Updated dependencies [21a4479]
  - @opengeni/react@6.51.0
  - @opengeni/contracts@6.51.0
  - @opengeni/sdk@6.51.0

## 6.50.0

### Patch Changes

- b5cf9bd: Stop ends what a chat is doing without pausing it. The new session control action `stop` (SDK: `stopSession`) ends the running response as stopped, closes open questions and approvals, pauses an active goal, stops the sub-chats and background commands it started and returns waiting messages to the composer of whoever sent them. The chat stays idle and nothing starts again until a new message.

  In `@opengeni/react` the send button is the Stop control: while the chat works and the box is empty it shows a round Stop, typing brings Send back (Send queues), and Escape stops. `StopButton` is deprecated and renders nothing; remove it from custom composers. The composer is rounder, its + and send buttons are round, and it grows to 9 lines on desktop and 5 on phones before it scrolls (`--og-composer-max-lines`). `realtimeVoiceProps.modelMenu` accepts `"context"`: the voice button has no caret and its settings open on right-click or long-press, upward from the button. In `@opengeni/react-native` the one trailing button is Stop while it runs and Send once you type, and Stop uses the new action.

  Default change in `@opengeni/react`: `ChatComposer` and `useChatComposerController` now default `runControl` to `"stop"` (it was `"pause"`). That adds Stop-in-Send and a window-level Escape listener to composers that did not set it; Escape is left alone while a menu, dialog, popover, autocomplete or IME composition is open, or another text field has focus. Pass `runControl: "pause"` to keep the old behaviour.

  New in `@opengeni/react`: `ChatComposer` `idleAction` (takes Send's place while the box is empty and nothing runs, for example voice) and `actionsEnd` (right before Stop and Send); `primary` on the realtime voice controls (a filled round button like Send); `useSettlingStop` (keeps Stop showing "stopping" until the run is seen to end); and optional `EmbeddedSessionClientLike.stopSession` (without it, Stop pauses the conversation instead).

- bfc92f1: On phones, the chat's jump buttons and status chips float over the conversation instead of taking their own rows. Back to your message and Jump to latest are small round buttons stacked at the right edge, and the Goal, agents and commands chips sit at the bottom-left over the messages with no band behind them. `MessageTimeline` adds `floatingLeading` (controls floating at its bottom-left) and `overlayScrollEdge`, and its content keeps a constant bottom inset that clears them. `SessionComposer` adds `scrollEdge` to leave its scroll-edge fade to the host.
- Updated dependencies [44f6a85]
- Updated dependencies [b5cf9bd]
- Updated dependencies [c94d160]
- Updated dependencies [dc3542d]
  - @opengeni/contracts@6.50.0
  - @opengeni/sdk@6.50.0
  - @opengeni/react@6.50.0

## 6.49.0

### Minor Changes

- f809da2: Inbox badge numbers count only what waits on you: questions, approvals, paused goals and connection cards, read or not, so opening the Inbox no longer lowers them. This applies to the web rail, the desktop Dock, the phone's tab bar and its app icon. Unread notes, replies and notices show as a dot on the Inbox in the web rail and the phone's tab bar, with no number. A hidden Inbox entry in the web rail comes back only when something waits on you. `inboxBadgeCount` now returns the needs-you count. The SDK adds `inboxHasUpdates`, `@opengeni/react` replaces `inboxAttentionCount` with `inboxRailBadge` (`{ count, updates }`), and `@opengeni/react-native` adds `nativeInboxHasUpdates`. Which items send a notification is unchanged.
- 9b64628: The inbox counts the same everywhere and follows changes live. `GET /v1/inbox` adds `attention: { needsYou, updates }` (over items and notices; billing notices are not counted), items add `needsYou` and, for a schedule's current note, `thread` (how many earlier notes it replaced and the newest of them). The SDK exports `inboxAttention`, `inboxResponseAttention`, `inboxBadgeCount` and `inboxEntryNeedsYou` (also as `@opengeni/sdk/inbox-attention`), and the workspace live stream adds `workspace.inbox.changed`, sent to the inbox's owner whenever it changes and after a lost connection; the web app, the desktop app and the mobile app (while in front) re-read on it (`useNativeInbox` takes `liveWorkspaceId`, and its data carries `readStartedAt`, so the phone only clears notifications that reached it before the read). The web rail, the desktop Dock and the phone's badge count from the same shared rule (connection cards now count as needing you), and a timed or manual schedule's repeated notes collapse into one current note, and an unchanged repeat of the last unread alert sends no phone notification (a read or time-sensitive repeat still alerts). On iPhone a schedule keeps one notification; on Android the app clears a schedule's older notifications when it next reads the inbox. A late note from an older, overlapping run is kept under the newer one, silently; event-triggered runs stay separate alerts. Existing fields keep their meaning.

### Patch Changes

- 3450de5: Show each connection's real logo wherever connections are listed. The "personal connections in this chat" list, tool steps, sign-in requests, an agent's Can use list and event sources now find the logo the same way as the Connectors picker: the connector's own logo, then its service's logo, then its site icon. Gmail, Google Calendar, Google Drive and workspace-added MCP servers no longer show initials.

  The mobile app's in-chat connect requests and sign-in rows now show the connector's logo instead of initials: its catalog logo, a bundled service mark (Gmail, Google Calendar, Google Drive, Outlook, Teams and others), or, through the API's image proxy, its upstream logo or site icon. `useNativeImageProxy` keeps the signed-in account's short-lived image proxy ticket current; the ticket is only put into image proxy addresses.

- 89fff0f: The in-chat Connected Machine card is calmer. Its status is said once, in the line above the card, instead of again inside it. There is no rule under the card's header, and every row (machines, screen control, Chrome and Another computer) is split by the same quiet inset divider. Every row's action has the same button style. The Chrome and GitHub cards drop the same rule under their header, and the native machine request card no longer draws a divider above its first machine.
- Updated dependencies [528b6e7]
- Updated dependencies [f006cd7]
- Updated dependencies [b628998]
- Updated dependencies [2e865cf]
- Updated dependencies [3450de5]
- Updated dependencies [566b2c2]
- Updated dependencies [f809da2]
- Updated dependencies [9b64628]
- Updated dependencies [89fff0f]
- Updated dependencies [3e8a2c7]
- Updated dependencies [a13aec1]
- Updated dependencies [290c776]
- Updated dependencies [90ac6e1]
  - @opengeni/react@6.49.0
  - @opengeni/contracts@6.49.0
  - @opengeni/sdk@6.49.0

## 6.48.0

### Minor Changes

- 917d172: Add `followOwnSend` so embedded conversations can keep the reader's scroll position on their own send. The SDKs still return to the latest message by default; Opengeni's own web and mobile apps keep the reader's position. Live following at the bottom and Jump to latest work either way.
- b68dfb7: Take photos for a meeting on the phone. While a meeting records, the recorder card has a camera button: the photo is pinned to the moment the button was pressed, recording goes on while the camera is open, and the photo is kept on the phone until the meeting has it (sent again after no network or a restart, never twice). The meeting screen now shows the live recorder (time, level, Pause and Stop) while it records, and shows the meeting's images and photos at their moments in the transcript, opening full screen. The SDK's `addRecordingImage` also takes raw bytes with their type and an optional `sha256` function.
- 2ddafab: `@opengeni/react-native/timeline` now exports `KeyboardLiftColumn` and `composerRestingBottom`, so a host screen can put a list and a floating `SessionComposer` in one column that follows the keyboard frame by frame, as the session screen does. The Opengeni iOS and Android app uses them for its Home, where the new-chat composer now sits at the bottom of the screen, just above the tab bar, with the person's chats above it.
- 1950900: The phone app's chat search finds sub-agent chats, as ⌘K does on the web: matching sub-agent chats in this workspace list below the chats, each saying which chat it is in ("in Release lead"), and archived chats are found too. Opening a sub-agent chat shows a link back to the chat it belongs to.

  - New `@opengeni/react/chat-search`: the chat search the web command menu and the phone app share. It has the server searches (`chatSearchRequests`, `useServerChatSearch`), the parent read (`chatParentPageOptions`) and the ranking (`scoreChatSearch`, `pickChatSearchResults`, `listsAsTopLevel`).
  - `SessionRow` in `@opengeni/react-native/timeline` takes `parentTitle`, and `SessionRowList` takes `parentTitleOf`. An archived chat's row says "Archived" instead of when it last changed.

### Patch Changes

- e86a312: Keep the scroll indicator visible on iOS when an approval review does not fit, so the full review can be found without hiding the decision buttons or dismissing the keyboard.
- 961fe84: A Code Mode call waiting for approval now reaches clients with the call it asks about, like a function call's approval: its `session.requiresAction` entry (and so `projectPendingApprovals`) carries the stored call's `arguments` and the `display` its tool row was created with. A host's `loadReview` can describe the call whichever way the agent made it, and the inbox, notifications and approval cards name the action and its connector instead of the bare tool name. Together the inline arguments of one pause stay within 256 KiB; a call past that keeps `arguments: null` and is described by its saved review, as before.
- 2d4bdd5: A connection card's button now says only what it does ("Connect", "Reconnect"), since the card's title already names the service; its accessible name keeps the full "Connect <name>".

  Connection cards no longer flash a step that isn't needed, and a chat no longer says it is waiting on you after its connection is done. A card for a server the agent asked to add shows that server's connection card from the first paint when the server is already in the workspace, and a quiet "Checking connection…" while that isn't known yet, instead of "Review server" before turning Connected. A card that finds its setup already finished when it loads (finished in the system browser after the card closed, in another window or on another device) now settles its chat's wait, so the chat stops reading "Waiting on you". The capability continuation request takes an optional `alreadyDone` for this; the server settles only that chat, and only for the person the card asked.

- b0080ef: New `@opengeni/contracts` entry points for code that needs only a few contract values: `account-deletion`, `ai-processing-consent`, `desktop-app`, `integration-capability-id`, `recordings` and `repository-paths`. Importing one of these, or `@opengeni/contracts/connect`, no longer loads the whole package. The native app and the React and React Native kits now use them, so the native app no longer loads every contract schema at startup. The package root exports exactly what it did before.
- ef2176b: `NativeInboxList` rows read more cleanly: a short time ("9m") sits beside the title so it is never cut off, the meta line drops the "Question", "Reply" and "Approval" words that the icon and section already show (VoiceOver still hears them), a reply titled like its chat no longer repeats the title, and the ⋯ button is gone from view. Long-press, swipe and the VoiceOver actions still open, snooze and remove an item; on Android a keyboard or D-pad reaches the same actions through a button that shows only while it has focus.
- 5be4627: With the keyboard up on iOS, the chat's composer (field, attach, model, dictate and send) sits right on top of the keyboard again, and the conversation fills the room above it. The screen's column now ends above the keyboard with a bottom margin instead of bottom padding: the composer floats at the column's bottom edge with absolute insets, which padding doesn't move, so it was left behind the keyboard under an empty band.
- 5c90dd0: Ending a voice call while it is still starting no longer reports the call as failed.

  - The realtime controller's `start()` now resolves, instead of rejecting with the stop's own abort, when `stop()` or `close()` ended the call before it connected. The stop ends the server's call and releases the microphone and connection itself, so there is nothing to report. Real start failures still reject as before.
  - A microphone wait that a stop cuts short is no longer recorded as a microphone failure, also where the runtime's abort carries no reason (React Native).
  - A stop while the server is still admitting the call now also abandons the microphone that startup warms up, so a permission grant that arrives after the stop is released instead of leaving the microphone open.
  - In React Native, ending a call in the app or on the system call screen while it connects ends it quietly, with no "Couldn't start the call" alert, and a call the system was still reporting when it was ended is hung up once the system shows it.

- Updated dependencies [0c0b9a0]
- Updated dependencies [dd30ab6]
- Updated dependencies [5c2a4cc]
- Updated dependencies [66a28db]
- Updated dependencies [b5f4ff2]
- Updated dependencies [424ac05]
- Updated dependencies [c5a00a6]
- Updated dependencies [de9c5ad]
- Updated dependencies [77d5478]
- Updated dependencies [2b7e58f]
- Updated dependencies [35cec06]
- Updated dependencies [e04f06b]
- Updated dependencies [961fe84]
- Updated dependencies [9ffd844]
- Updated dependencies [2d4bdd5]
- Updated dependencies [b0080ef]
- Updated dependencies [92930e6]
- Updated dependencies [37d2f26]
- Updated dependencies [917d172]
- Updated dependencies [66a28db]
- Updated dependencies [27a98e7]
- Updated dependencies [5d37061]
- Updated dependencies [17e669e]
- Updated dependencies [b68dfb7]
- Updated dependencies [5a03283]
- Updated dependencies [845d1f0]
- Updated dependencies [57b4c48]
- Updated dependencies [3bff237]
- Updated dependencies [7a982a4]
- Updated dependencies [1950900]
- Updated dependencies [b5244bb]
- Updated dependencies [5c90dd0]
- Updated dependencies [363c9a5]
- Updated dependencies [8dd0422]
- Updated dependencies [9c839d3]
- Updated dependencies [580f8b7]
- Updated dependencies [8a877ea]
- Updated dependencies [634f78c]
- Updated dependencies [9737669]
- Updated dependencies [8397eb4]
- Updated dependencies [a1f9d49]
- Updated dependencies [3b66823]
- Updated dependencies [002d4ba]
- Updated dependencies [c55f07f]
- Updated dependencies [707d092]
- Updated dependencies [64699fb]
- Updated dependencies [b68265e]
- Updated dependencies [1d542d2]
- Updated dependencies [6d14672]
- Updated dependencies [cca5130]
- Updated dependencies [b623a30]
- Updated dependencies [3d4986c]
  - @opengeni/contracts@6.48.0
  - @opengeni/react@6.48.0
  - @opengeni/sdk@6.48.0

## 6.47.0

### Patch Changes

- Updated dependencies [91a6c38]
- Updated dependencies [bb9580e]
  - @opengeni/react@6.47.0
  - @opengeni/contracts@6.47.0
  - @opengeni/sdk@6.47.0

## 6.46.1

### Patch Changes

- Updated dependencies [a33cfa9]
  - @opengeni/contracts@6.46.1
  - @opengeni/react@6.46.1
  - @opengeni/sdk@6.46.1

## 6.46.0

### Minor Changes

- e18c080: One standard tool approval card on the web (`ApprovalSurface`) and React Native (`ApprovalStrip`), drawn from the review's existing fields. It reads top to bottom: a quiet status line, the action as its heading, up to three named records in one quiet box, each led by a small icon tile, and "and N more", one calm consequence line with an icon, then the details as label over value. Decline and Approve sit side by side, 44 px tall, with Approve on the trailing side; long consequences and values show six lines with "Show all". Several waiting actions read as one stack: "N waiting" with a ‹ 1 of N › pager in the status line, two card edges peeking out above the card, and Decline all / Approve all under it. Approve all is left out while any waiting action has a `consequenceKind`, so such actions are approved one card at a time. While a review loads, the card shows what the call itself says and holds Approve; approving shows a spinner in the button; a send that fails says so on the card with Try again. On React Native a decided card leaves at once and the next waiting action takes its place, and the English decline label reads "Decline" as on the web.

  For hosts: `ToolActionReview.samples` may now come from the host's own review (`provenance: "host"`), and `ToolActionReview.consequenceKind` (`"irreversible"` or `"external"`) picks the consequence's warning icon. `ApprovalSurface`, `ApprovalStrip` and `NativeSessionScreen` take `allowApproveAll` (default `true`); `false` leaves Approve all out of a stack always, and it can never bring Approve all back where the default rule hides it. `approveAllOffered` (from `@opengeni/react/approval-review-model`) is that rule. `ApprovalStrip`'s `messages.status` words a single action's status line. New message keys: `approvalSurface.countWaiting`, `approvalSurface.couldntSendApproval`, `approvalSurface.couldntSendDecline`, `toolActionReview.showAll` and `toolActionReview.showLess`.

### Patch Changes

- 2d9d20b: A turn that asks for approval before its first step (no tool call or text yet) no longer shows the "Approval needed" notice as a separate warning box above the approval card. Like any other waiting turn, it now opens its work row, which reads "Waiting for you", and the notice returns as the quiet recorded line once someone decides. The rule is in the shared timeline grouping, so web and React Native both follow it; approval notices now carry `approvalTurnId` to group with their turn.

  On React Native, the approval card's six-line clamp with "Show all" now engages on iOS. It used to count lines once and key that count by the width from `onLayout`, which arrives after iOS has already reported the text's lines; iOS reports again only when the text is laid out again, so the count never matched and the text was never clamped. The visible text is now always clamped until opened, and a hidden, unclamped copy at the same width counts the lines on each of its own layout passes, so the clamp also follows rotation, resizing and text size changes.

- ded07da: Question and secret cards in a chat are compact, so the conversation stays visible.

  - A question's prompt and the agent's help text are one paragraph cut to two lines, with a quiet "more" to read the rest.
  - A secret card names the site in the line under the prompt (beside "Question 1 of 2"), shows the format hint as the input's placeholder, and shows a field label like `access_key_id` as "Access key ID", or hides it when it only repeats the heading.
  - Save to is one segmented control (Only me, This chat, Workspace) with one quiet line under it: "Suggested" when it is the agent's choice, who can use it, and the vault the agent named. Which target is preselected is unchanged. "Whole workspace" now reads "Workspace" on the web and native cards alike.
  - The Save to radio inputs and their `data-secret-save-to-option` attribute, and the separate looks-like and vault hint elements, are gone; select the segmented control's `radio` items and `[data-secret-save-to-description]` instead.
  - Tighter spacing on question cards; Skip, Back and Next stay on one row on phones, and narrow cards drop the question icon.
  - `ClampedText` takes `inline` and `DecisionActions` takes `inline` for these layouts.

- 96bdf39: Approve all and Decline all on React Native now decide only the actions the person saw, as they saw them: an action whose arguments or question changed during the run is skipped and stays waiting for its own decision, and a run that is still going when the strip unmounts starts no further decisions. The web stack already behaved this way; both now share one rule, `unchangedApproval` from `@opengeni/react/approval-review-model`.
- Updated dependencies [f7f8bcb]
- Updated dependencies [6e8b232]
- Updated dependencies [9b610ba]
- Updated dependencies [2d9d20b]
- Updated dependencies [3b5a4e9]
- Updated dependencies [aa863a7]
- Updated dependencies [ded07da]
- Updated dependencies [6bd83aa]
- Updated dependencies [e3a3ed3]
- Updated dependencies [d3122ae]
- Updated dependencies [163a701]
- Updated dependencies [03f8484]
- Updated dependencies [1ebd49e]
- Updated dependencies [ab466be]
- Updated dependencies [2abbfc8]
- Updated dependencies [96bdf39]
- Updated dependencies [12bfd00]
- Updated dependencies [641c896]
- Updated dependencies [92a123a]
- Updated dependencies [133c183]
- Updated dependencies [92118df]
- Updated dependencies [61ee612]
- Updated dependencies [fe60567]
- Updated dependencies [140d90c]
- Updated dependencies [8d971d0]
- Updated dependencies [4ce4d70]
- Updated dependencies [1cb7489]
- Updated dependencies [d6727ef]
- Updated dependencies [8ba3032]
- Updated dependencies [11788d3]
- Updated dependencies [4182772]
- Updated dependencies [ffc2079]
- Updated dependencies [e18c080]
- Updated dependencies [9b610ba]
  - @opengeni/sdk@6.46.0
  - @opengeni/react@6.46.0
  - @opengeni/contracts@6.46.0

## 6.45.1

### Patch Changes

- Updated dependencies [56810e5]
  - @opengeni/contracts@6.45.1
  - @opengeni/react@6.45.1
  - @opengeni/sdk@6.45.1

## 6.45.0

### Patch Changes

- dfa26a7: A host-defined model level can now always run Ultrafast: `ModelLevel.ultrafast: "always"`. Such a level runs Ultrafast whenever the catalog says its model can, and runs at standard speed when it can't. It looks like any plain level, with no hold gesture, hint, «Turn on Ultrafast» action, cost or Ultrafast mark. Picking it sets Ultrafast on web and React Native, and so does a new chat that starts on it. A chat on its model and effort shows as that level at either speed. `ultrafast: true` keeps the press-and-hold behaviour. `ModelLevelState` gains `latencyMode`, the speed picking the level runs.
- fa97b86: Secret ask cards now always say when the answer will be saved somewhere other than where the agent asked. When the person picks another Save to target, the web and native cards show "The agent suggested Only me. This will be saved to this workspace instead." (new message key `humanInputModel.agentSuggestedSaveTo`, web override `secretSaveToChanged`, native `saveToChanged`). The "You can't save to …" note now also shows when only one target is allowed (it was silent there on both cards, and missing entirely on native) and names the target the person actually picked. New `secretSaveToChange` and `secretSaveToChangeText` in `@opengeni/react/timeline-model` give both cards the same rule and wording.
- Updated dependencies [e2a6007]
- Updated dependencies [9995fdc]
- Updated dependencies [dfa26a7]
- Updated dependencies [f62bc67]
- Updated dependencies [fa97b86]
- Updated dependencies [dec699c]
  - @opengeni/sdk@6.45.0
  - @opengeni/react@6.45.0
  - @opengeni/contracts@6.45.0

## 6.44.0

### Minor Changes

- e897bec: The meetings lists take the host's own empty and error states. `MeetingsList` (React Native) and `MeetingsListPage` (web) accept `renderEmpty` and `renderError`: `renderEmpty` gets whether recording is off here (and, on the web, the search), and `renderError` gets the error and a `retry` that loads the list again (on React Native it also calls `onRefresh`, as a pull does). Without them each list shows exactly what it showed before. New types: `MeetingsListEmptyState` and `MeetingsListErrorState` from `@opengeni/react-native/meetings`, and `MeetingsListPageEmptyState` and `MeetingsListPageErrorState` from `@opengeni/react/meetings`.
- aea1fc7: Native gestures, keyboard tracking and foldable approvals for the native session screen.

  - Every `BottomSheet` now follows a downward drag that starts on its grabber, its header or a list scrolled to the top, and closes on distance or a flick. Tapping the grabber closes it, and screen readers get a Close action and the escape gesture. Lists inside a sheet use the new `BottomSheetScrollView`, so a list that is scrolled down keeps the drag and a list at its top hands it to the sheet.
    - Migration: a host that renders a plain `ScrollView` (or `FlatList`) inside a `BottomSheet` should switch it to `BottomSheetScrollView`. Otherwise a downward drag on a scrolled list moves the sheet instead of scrolling back up.
  - A host can pass the keyboard's live frame with `NativeKeyboardFrameProvider` (for example from react-native-keyboard-controller). The conversation and its floating composer then follow the keyboard frame by frame, including while a swipe down the conversation drags it away. Before, on iOS 26, the composer stayed where the keyboard had been until the dismissal finished. Without a provider, the screen keeps its current keyboard handling.
  - The approval strip pinned above the composer can be folded into a one-line bar (its title, its status and a chevron) with its chevron or a downward drag on its header. A tap or an upward drag unfolds it. The bar stays until every request is answered, and a request not seen before always arrives unfolded. `NativeSessionScreen` folds it when the reader scrolls the conversation. `ApprovalStrip` takes `collapsed` and `onCollapsedChange`, and `useApprovalStripCollapse` holds that state for a host. `MessageTimeline` takes `onReaderScrollStart`.
  - `useNativeSessionIdentity` accepts a chat summary without its instructions, skills or tools.

### Patch Changes

- 083a8ed: The session composer's empty field is one line at every text size. A prompt that would wrap (at accessibility text sizes, or a long host prompt) shows on one line with an ellipsis and is also given to screen readers as the field's hint, so an idle composer on a small phone is one line plus its toolbar. At the default size the placeholder is unchanged.
- 5ead673: The session composer's round buttons (Send, Pause or Resume, the call button, and the dictation strip's Cancel and Stop and transcribe) are now each a whole 44 pt touch target and accessibility frame around the unchanged visible circle. Before, they were 34–36 pt with `hitSlop`. The composer's look and layout are unchanged.
- c0355db: Connection logos (chat cards, the Capabilities list and the composer) show the service's own site icon when the catalog has no mark, for example for an MCP server someone added by hand such as ElevenLabs: `https://<registrable domain>/favicon.ico`, loaded without a referrer and only where the page loads remote images through its image proxy (the Opengeni web app does); elsewhere the monogram stays. A reviewed row (built in, operator-configured or registry; `isReviewedCatalogSource` in `@opengeni/contracts/personal-integration-setup`) is known by its provider domain first, any other row only by its server's real address, so a hand-added server never takes a logo from a domain it only claims. Country registries (co.il, com.ar), path-based MCP gateways and platforms that tell tenants apart by path (Apps Script, Cloud Storage, S3, raw GitHub files) never lend their own icon. Shared hosting uses the tenant's own host, private, IP or reserved names never get a remote icon, a curated `logoSourceUrl: null` row stays a monogram, and the composer still prefers a catalog logo filed under the same provider domain. `capabilityLogoFallback` accepts the row's `source`, `endpointUrl`, `providerDomain` and `logoAssetPath`. Connection logos and logo tiles load without a referrer.

  The shared-hosting list and registrable-domain helper now live in `@opengeni/contracts/service-domains` (`registrableHostDomain`, `sharedHostingDomain`, `SHARED_HOSTING_DOMAINS`), used by both the integration catalog and the UI; `@opengeni/capabilities` still re-exports `registrableHostDomain`. The added hosting domains also stop `integrationVendorWord` (vendor matching in tool search) from reading a shared host's word as a vendor. The list gains on.aws, azure-api.net, azurecontainerapps.io, cloudapp.azure.com, cloudfront.net, core.windows.net, githubusercontent.com, hf.space, modal.run, ngrok-free.app, ngrok-free.dev, trafficmanager.net, trycloudflare.com, app.github.dev (Codespaces ports) and devtunnels.ms.

  A finished card says one status, "Connected" (or "Installed" for skills and plugins), with its check on that line instead of beside the header, on web and React Native. The "MCP server" label is no longer a pill in the corner: before connecting it shares the quiet line under the name, and a connected card drops it. The note under a sign-in card no longer repeats "You choose what to authorize". New message keys `sessionCapabilityFrame.connected`, `sessionCapabilityFrame.installed`, `sessionMcpCapabilityCard.returnToThisConversationAfterSigningIn` and `sessionMcpCapabilityCard.returnHereAfterSigningIn` replace, in the card, `sessionCapabilityFrame.connectedAvailableInThisConversation`, `sessionCapabilityFrame.installedWorkspace`, `sessionMcpCapabilityCard.reviewAccessBeforeSigningIn` and `sessionMcpCapabilityCard.reviewAccessBeforeSigningIn2`; those four keys are removed, so hosts that translate them should rename their entries (overrides of the old keys no longer apply). Removed CSS class: `.og-session-capability-type`.

  A connected MCP card never flashes Connect or Reconnect when a chat opens. The cards in a chat share one catalog read, one read of the viewer's accounts and one session read, and a card whose state is not yet known shows a neutral "Checking connection…" line ("Checking…" for other kinds) with no button and an empty logo tile, so a checking card never shows initials that then swap for the logo (new keys `sessionMcpCapabilityCard.checkingConnection` and `sessionCapabilityFrame.checking`). A settled card follows those shared reads, so another card connecting or an account that stops working updates it in place; a card's own action refreshes them. Where the host retains reads across mounts (console, mobile), a card drawn again shows its finished state at first paint from reads under a minute old; a reconnect card always checks first. Session changes made outside the cards (the composer, the agent) reach them on their next read. A card whose first check fails says so with a Retry instead of Connect or Reconnect (and no "You choose what to authorize" line), and recovers on Retry, or when the chat or another card reads them again. `useMcpCapabilityConnect` returns new `settled`, `checkFailed` and `recheck` fields.

- e572dda: Subscription and provider-capacity turn failures and capacity waits now read in the host's language. The chat words them from their recorded code (`subscription_account_refused`, `subscription_capacity_unavailable`, `subscription_lease_busy`, `subscription_failover_exhausted`, `subscription_core_unsupported`, `codex_usage_limit_reached`, `codex_included_usage_exhausted`) and its existing fields (`refusal`, `waitReason`, `model`, `resetsAt`, `failoverSteps`, `retryable`) through new `lib.subscriptionFailure.*` message keys with English defaults. Unknown codes and sub-reasons keep the server's recorded text. The recorded event, and what the model reads, is unchanged.
- 1feff84: `MeetingsList` shows its "Recent" heading only over listed meetings, not while the first page loads or over an empty or failed list (its own or the host's `renderEmpty` / `renderError`).
- 16258de: A meeting whose transcript has no speech no longer starts a meeting summary, so it keeps its default title and gets no notes or notes chat; its "No speech was found" state now offers Delete meeting to the person who recorded it, on the web and on phones. The web recorder now says when no sound reaches the microphone (muted or the wrong one selected) and what to check, like the phone recorder, and both now say it after 2.5 seconds of digital silence instead of 10, through `microphoneSilenceWatch` in `@opengeni/react/recordings`.
- 02a3f38: A native voice call that fails (for example a microphone the person did not allow) now ends in a `failed` phase instead of reading as idle, which the call screen showed as "Connecting…". The call screen shows "Call failed", the reason, and Close plus Open settings when the microphone was not allowed (`microphoneFailure` on the call, `onClose` and `onOpenSettings` on `OpenGeniNativeCallView`); a call that fails while minimized says so on its pill. At accessibility text sizes the call screen scrolls as one column and its controls become rows with the label beside the button, so text stacks instead of overlapping and labels wrap only between words; the title grows like a heading. New message keys: `native.realtime.callView.failed`, `native.realtime.callView.close`, `native.realtime.callView.openSettings`, `native.realtime.agentCall.callFailed`.
- 25aa342: The activity row's status chip keeps its monospace face at accessibility text sizes, matching the web chip. The default-size look is unchanged.
- 32816c6: A failed turn's row shows its whole failure reason when opened, selectable, above the turn's steps. At accessibility text sizes its collapsed header wraps to at most three lines instead of about seven. An interrupted turn's "interrupted" now comes from the host's localized strings. The default-size collapsed row is unchanged.
- 8c2520c: Chat and meetings read in the host's language and hold together at the largest text sizes:

  - The native timeline now passes a host's `toolDetails="plain"` to its rows. It was dropped before, so plain hosts still saw raw commands, internal paths, exit codes and tool names. A failed command now reads "Running a command · failed".
  - A failed or interrupted turn whose reason opens its summary row no longer starts with a stray "·" (new key `timeline.turnSummary.interruptedAlone`).
  - Reasoning efforts (Low, Medium, High, …) come from message keys (`modelPolicy.effortNone` … `modelPolicy.effortMax`), as do a running command's "Running…" and line count, the exit-code chip (`timeline.chip.exitCode`) and the input-sent words.
  - A call the runtime lost track of ("Tool execution was interrupted by …") reads as an unknown outcome, like an uncertain connector action. A failed tool lookup keeps the runtime's error out of plain rows.
  - A message sent with only attachments shows its attachments, not the "(see attached context)" stand-in the agent still receives. A queued one reads as "2 attachments" (`queuePresentationModel.attachments`).
  - Language names fall back to message keys (`recordingsModel.language.<code>`) where the runtime has no `Intl.DisplayNames` (Hermes), so a meeting no longer says "Norwegian Bokmål" in a Norwegian app.
  - The native meeting re-transcribe dialog no longer promises notes that its screen doesn't show (`native.meetings.meetingView.aNewTranscriptFromTheAudio`).
  - New `WholeWordText`: when one word is wider than the line at a large text size, the text grows a little less instead of splitting the word. `LabelText` and the meeting title use it, and the default size is unchanged.
  - At large text sizes the composer's toolbar buttons grow with the text, up to 1.5 times. The button is exported as `ComposerToolbarButton`, so a host's own `renderLeading` buttons can match. Meeting speaker chips grow instead of clipping, the recorder's mic glyph grows, and a `Button` label wraps inside the button instead of overflowing it.
  - Draft attachments use one remove control on pictures and files.
  - At accessibility text sizes an approval card's title scrolls with its review, so only Allow and Deny are pinned and they stay above the composer on a small phone. The title grows like a heading and wraps between words. The default size is unchanged.
  - An empty timeline opens at its top (a host's empty state reads from its start) and never offers Jump to latest.
  - On Android the composer's controls (attach, dictate, send, call, the dictation buttons, the model pill and a draft's remove ✕) each get a whole 48 dp hit frame centred on what is drawn, with 8 dp between neighbouring frames, and the text field is at least 48 dp tall. The composer is a little taller and more spaced on Android; iOS is unchanged.

- babace5: A native chat whose stored model the workspace no longer offers now shows, and sends with, the model a new turn would actually run on, as the web session page does. New `useUnavailableModelReplacement` in `@opengeni/react-native` moves a session composer's policy off a model missing from the loaded catalog (the API refuses it with `model_unavailable`) to the workspace's default when selectable, else a selectable connected service, else the first selectable model. A label read from `composer.policy` then names that model. Aliases, connection-owned models, a catalog that hasn't loaded or failed, and a loading draft are left alone; `enabled: false` keeps the model (for example for a failed chat whose Retry re-runs it). The web resolvers `sessionModelMissingFromCatalog` and `unavailableModelReplacement` are now exported from `@opengeni/react/model-policy`, so native hosts reuse them instead of a second resolver.
- e0a40f3: A voice call that can't start for a reason other than the microphone now reads in the host's words instead of the server's raw text (for example "API 422: Connected Codex subscription is not compatible with realtime V3 Reference: …"). The API gives these failures a stable `details.reason` (WebSocket-provider failures and session-state conflicts gained one; status, code, message and retryable are unchanged), the SDK exposes it as `failureCode` on the realtime snapshot and through `codexRealtimeFailureCode(error)` for a rejected start (codes: `insufficient_credits`, `allowance_exhausted`, `monthly_model_cost_limit`, `realtime_voice_unavailable`, `region_restricted`, `incompatible`, `entitlement_denied`, `subscription_disabled`, `reconnect_required`, `credential_unavailable`, `model_unavailable`, `voice_unavailable`, `rate_limited`, `timeout`, `cancelled`, `network_error`, `provider_error`, `invalid_provider_response`, `invalid_request`, `realtime_active`, `control_not_active`, `session_cancelled`), and `realtimeErrorText`, `realtimeStartFailureText` and the new `realtimeFailureText` word them from `realtime.startFailure.*` keys, falling back to `realtime.startFailure.generic` for an uncoded failure; the server's text stays in `error` for logs. The web voice control words refusals the same way. `NativeSessionScreen` now draws a built-in "Start a conversation" empty state when the host passes no `emptyState` (pass `null` for none), so a chat with nothing in it, such as one whose only call ended before anyone spoke, is never blank.
- 14e743f: The meeting recorder no longer says Offline when the device is online but the upload is refused. `RecordingUploadStatus` gains an optional `retryingWhileOnline`: true when the last retried failure came with an answer (an HTTP error from the API or storage, or storage unreachable right after the API answered, as with a cross-origin refusal), false when nothing answered. `uploadWait` in `@opengeni/react/recordings` combines it with the browser's online state, and the web recorder, the meeting page and the phone recorder now say "Can't upload right now. The audio is kept on this device and keeps retrying." for a refused upload, keeping "Offline" for a device that is offline. Audio is kept and retried in both cases, as before.
- 87fdd99: Activity rows at accessibility text sizes: the chevron and icon take a line of their own, so the title, preview and status chip get the full row width and break between words instead of mid-word in a narrow column. The status chip uses the regular font there and stays within the row. A failed or interrupted row with no chip, and a failed or interrupted agent row, now show the localized status words instead of English text. The default text size is unchanged.
- 19a1880: Fix the last layout problems at large text sizes in the native chat.

  - A long sent message is no longer cut mid-word on its last visible line. The collapsed bubble's
    clip measured its text against the clip's height, so the text was laid out too short and drawn
    squeezed. The text now keeps its own height inside the clip, and the collapse is re-decided
    when the text size changes.
  - A failed row's status dot grows with the text, and the chip's text wraps within the row instead
    of running past its edge.
  - The model level marks are hidden when the chat is off the levels or only one level can be
    picked (native and web), where a lone grey mark read as a stray dot.
  - A message's time is back where it was at the default size; the footer's wrapping line is
    centred in its 44 pt row.

- 452b046: The secret ask card no longer invites password managers to fill the app's own saved login: the value is `new-password` on the web (never filled from saved logins) and asks for no autofill on iOS and Android, the username asks for none either, and every field carries the 1Password, LastPass, Bitwarden, Dashlane and Proton Pass opt-outs. The card names the site the login is for ("Your login for example.com"). Save to is now a visible choice of the destinations this person can write, each saying who can use the value, with the agent's request preselected and marked "Suggested"; the native card also keeps to the server's allowed destinations. New strings: `humanInputModel.forSite`, `humanInputModel.yourLoginForSite`, `humanInputModel.saveToRequested`, `humanInputModel.onlyMeDescription`, `humanInputModel.thisTaskDescription`, `humanInputModel.thisWorkspaceDescription` and the matching `native.timeline.secretFieldModel.*` keys; "This task" now reads "This chat" and "This workspace" reads "Whole workspace".
- c59e09a: A voice call whose microphone can't start now says why in the host's language.

  - **SDK:** a denied microphone permission on React Native is now `permission_denied`. React Native WebRTC rejects with a plain `MediaStreamError` object (`SecurityError`), which was read as `acquisition_failed`.
  - **SDK:** the controller snapshot keeps the failed capture's code in `microphone` after the call ends, beside its English `error`.
  - **Clients:** `@opengeni/react` and `@opengeni/react-native` word `permission_denied`, `device_not_found`, `device_unavailable`, `track_ended` and `acquisition_failed` from `realtime.microphoneFailure.*` message keys. The native call's start failure and its call screen use the app wording; the web voice control uses the browser wording.
  - **Helpers:** `realtimeErrorText`, `realtimeStartFailureText`, `realtimeMicrophoneFailureText` and `realtimeMicrophoneFailureCode` are exported from `@opengeni/react/session-realtime`.
  - **Fallback:** other failures keep the SDK text.

- Updated dependencies [639ec54]
- Updated dependencies [ea13790]
- Updated dependencies [eb6c41f]
- Updated dependencies [c0355db]
- Updated dependencies [909aa44]
- Updated dependencies [c17019a]
- Updated dependencies [c033fa6]
- Updated dependencies [af24fd2]
- Updated dependencies [b2df3ed]
- Updated dependencies [72cb5cf]
- Updated dependencies [e572dda]
- Updated dependencies [e897bec]
- Updated dependencies [16258de]
- Updated dependencies [da4e39d]
- Updated dependencies [aea1fc7]
- Updated dependencies [02a3f38]
- Updated dependencies [8c2520c]
- Updated dependencies [babace5]
- Updated dependencies [e4ddb8a]
- Updated dependencies [0a255a8]
- Updated dependencies [e0a40f3]
- Updated dependencies [14e743f]
- Updated dependencies [e2ede0b]
- Updated dependencies [19a1880]
- Updated dependencies [4b888c9]
- Updated dependencies [8d995e6]
- Updated dependencies [452b046]
- Updated dependencies [8a1f973]
- Updated dependencies [8cefd06]
- Updated dependencies [09f96c5]
- Updated dependencies [93ab3bf]
- Updated dependencies [c59e09a]
- Updated dependencies [e2ede0b]
- Updated dependencies [3ca7987]
- Updated dependencies [926b874]
  - @opengeni/contracts@6.44.0
  - @opengeni/react@6.44.0
  - @opengeni/sdk@6.44.0

## 6.43.0

### Minor Changes

- a72b937: A call's elapsed time no longer restarts when a minimized call is expanded again. The call screen counted from when it mounted, and minimizing unmounts it (on iOS and Android), so every expand started again at 0:00; a reconnect restarted it too. `useNativeRealtimeCall` now returns `connectedAt`, the moment voice first went live (when the system call is reported connected), and the time counts from there. The on-call pill from `NativeAgentCallProvider` shows the same running time, and `useNativeCallDuration(call)` with `formatNativeCallDuration` gives a host's own call indicator the same time.
- 0411761: Minimizing a call from `NativeAgentCallProvider` on iOS always shows the screen underneath again. The full-screen call surface was a React Native `Modal`, a native presentation that competes with the app navigator's own modal screens: started while a native modal screen was up (such as a chat opened as a `fullScreenModal`), it could not present until that screen closed, and a minimize while that late presentation was still pending dismissed nothing, so the presentation then landed with no content and left a blank screen over the whole app. On iOS the surface is now a layer in the window instead (react-native-screens' `FullWindowOverlay`), mounted above every presented screen when it opens, so it also shows over modal screens right away, and minimizing slides it away and unmounts it. Android keeps the `Modal`, a dialog window of its own that never had this problem. `react-native-screens` (4 or later) is now a peer dependency.
- 41949e8: `OpenGeniReactNativeProvider` takes `toolRows="static"`, the same option as `OpenGeniProvider` on the web: every tool-call row in the native timeline (and in `OpenGeniNativeSessionView`) stays a single line that never opens, except a row that shows a failure or one that opens on its result. The default, `"expandable"`, is unchanged. `@opengeni/react/timeline-model` now exports the shared rule, `isStaticToolRow`, and the `ToolRows` type.

### Patch Changes

- d0c547d: Android in-app calls start voice about 0.7 seconds sooner. The call no longer waits for the system to move its audio to the loudspeaker before voice setup begins; the route settles while the connection is set up, before any voice audio plays.
- a5caeaa: Relative time labels are exact and follow one rule everywhere.

  - Under a minute reads "Just now"; then whole minutes, whole hours, and
    calendar days in the viewer's time zone ("Yesterday", "3 days ago",
    "Tomorrow", "In 5 days") up to 6 days. From a week away the label is the
    date ("14 Aug", or "3 Jan 2027" in another year). Labels never round to
    weeks, months or years, so 13 days no longer reads "1 week ago" and 59 days
    no longer reads "1 month ago". The tooltip still shows the exact time.
  - The compact labels in chat rows, the timeline and machine cards ("now",
    "7m", "3h", "2d", then the date) share the same rule, and no longer show
    seconds. The native timeline age, the native inbox, the machine chip,
    machine "updated" times, secret expiry and the web app's sign-in age and
    invitation expiry do too.
  - New `relativeTimeSpan` (and `RelativeTimeSpan`, `RELATIVE_DAYS_LIMIT`) gives
    the unit and count a relative label shows, and `@opengeni/react/time-format`
    exports the pure time formatters without React. `formatNativeRelativeTime`
    takes an optional `text` for the date's month names; `relativeSeconds` is no
    longer shown.
  - Removed the unused `time.weeksAgo`, `time.inWeeks`, `time.monthsAgo`,
    `time.inMonths`, `time.yearsAgo`, `time.inYears` and `lib.format.seconds`
    messages, and the inbox and machine "ago" messages the shared formatter
    replaces. `machineCard.updatedSampledagoAgo` is now `machineCard.updatedWhen`.

- 91833aa: An approval card on the native session screen is now as tall as its review. Its rows scroll only when the card would not fit between the chat header and the composer (keyboard included), and its title and buttons stay in view. Before, the rows were capped by a share of the window height, so a five-row card scrolled even when the chat above it was empty. A floating `SessionComposer` is now never taller than its container, and content passed as `above` gives up height first.
- 36c63f0: A turn read back from history keeps its collapsed work row ("Worked for …") in the native timeline. Its steps are read only when the row is opened, so until then the turn holds just its startup phases, and the rule that hides startup once the reply has output hid the whole row. Steps not read yet now count as work the reader can open, as on web; opening the row reads them and fills in the summary.

  The chevrons, icons and icon spacers of work rows, tool rows, notes, agent rows and landmark pills now grow with the system text size, through one shared helper, so at the largest text sizes a row's chevron keeps its proportion to the label. `NativeToolRenderer`'s note now says that a renderer decides during the row's render: returning an element whose component draws nothing leaves an empty row instead of the shared one.

- 27f1ee2: With `toolRows="static"`, `OpenGeniNativeSessionView` now opens a completed command that exited non-zero, so its error stays readable, and applies the setting to rows its `renderTool` callback draws. On the web and native alike, a failed custom row passed `expandable={false}` has no error body to show, so it now stays a static line too, even when its line is cut off.
- 214dec3: Meetings can be imported from a text transcript: `POST /v1/workspaces/:workspaceId/recordings/import-transcript` (`ImportRecordingTranscriptRequest`, and `importRecordingTranscript` on `OpenGeniRecordingsClient`) makes a ready meeting with no audio, its speakers named as given, and the same built-in notes a recorded meeting gets. Its transcript version has `providerId: "import"` and `model: "text"` (`recordingTranscriptImported`); transcribing it again answers 409 `no_audio`. The web and phone meeting pages show "Imported transcript" where the model's name would be, and no player, audio notice or Transcribe again for it.
- 0442824: Make the native UI hold up at the largest accessibility text sizes. Small glyphs next to text (session rows, work groups, landmarks, cards, inbox, model picker, meetings and composer chips) now scale with the system font scale through a new `scaleWithText` prop on `Icon` and `AgentIcon`. Meaningful one-line labels use the new `LabelText`, which wraps instead of truncating once the font scale reaches `ACCESSIBILITY_FONT_SCALE`. At those sizes the composer's model pill moves to its own line above the toolbar and shows its whole name. Controls with fixed heights now use minimum heights, and small controls get at least a 44 pt touch target through `touchTargetSlop`. The default text size looks the same as before.
- 53967dd: Fix the remaining layout problems at the largest accessibility text sizes in the native chat.

  - Model level control: the level marks scale with the text, the current level's name is
    drawn on the first frame instead of appearing once every name has been measured, and the
    "hold for" hint floats above the strip so it no longer widens the toolbar into the send
    button on a narrow phone.
  - Work group header: at accessibility sizes the status, facets and failure summary wrap as
    one sentence instead of shrinking the failure to dots, and the open group's header scrolls
    away instead of staying pinned over the conversation. The live-mark and rolling-activity
    boxes grow with the text, so their glyphs are no longer clipped.
  - Work rows: when a row's title wraps at accessibility sizes, its chevron and icon sit on the
    title's first line instead of centring beside the second, and the rolling activity ticker
    keeps its one line (truncated) instead of wrapping into its one-line frame.
  - A number keeps the unit or word after it on its line: message interpolation turns the space
    right after a numeric value into a no-break space, so "40 s" or "3 files" never wraps between
    the number and its unit, in English and in host translations. Tests that match such text
    exactly should expect the no-break space (U+00A0) or normalise whitespace.
  - Text whose layout flips between a row and wrapped lines remounts when the text size crosses
    into or out of the accessibility sizes, so a live text-size change no longer leaves a stale
    layout until reload.
  - Reply prose sets its line-break strategy explicitly on both platforms: words break between
    words, never hyphenated, and are split only when one word alone is wider than the line.
  - A failed or cancelled work row puts its chip (and media) under the title at accessibility
    sizes, so the title keeps the row's width instead of wrapping one letter per line.
  - Dragging on the pinned work header copy or on the jump-button lane scrolls the conversation,
    as dragging the content beneath would, instead of being taken as a tap on the header.
  - The composer field never takes more than a third of the window, so at accessibility sizes it
    scrolls sooner instead of filling most of a small phone. Ordinary text sizes are unchanged.
  - A model off the levels wraps between its whole name and effort at accessibility sizes, with no
    stray separator, and a screen reader reads it as "name, effort". `ModelLevelsView` gains
    `customParts`; the unused `modelLevelPicker.outsideLevels` message is removed.
  - A message's footer (copy, host actions, time) wraps inside its column instead of pushing the
    time past the screen's edge.
  - On iOS a composer that mounts while the keyboard is already up lifts above it at once, instead
    of leaving Send under the keyboard until the keyboard's next event.

- efef8f1: The composer works at the largest accessibility text sizes. Its toolbar buttons (attach, dictate and any host `ToolbarButton`) have a whole 44 pt touch target around the same 36 pt circle, instead of a 36 pt button whose slop overlapped its neighbour's. On iOS an empty field now takes the lines its placeholder wraps to, so the whole prompt shows at large text sizes instead of its first line; at the default size a one-line placeholder keeps the field one line tall.
- 2e7f085: A message spoken in a realtime voice call now shows "Voice request" (or "Voice handoff" when a call ends) with the audio icon in the shared web and React Native timelines, with the context the call sent behind a closed "Context sent to agent" disclosure. Before, only the Opengeni web app drew it, so products embedding `MessageTimeline` showed spoken messages as if they were typed. The marker sits outside the message text, so a custom `renderMessageText` keeps it. The new `messageTimeline.voiceContextSent` key translates the disclosure label.
- 43e27d6: A skill row shows the skill's title whenever the timeline already holds it. A reference read (`paths` without `SKILL.md`) and a running read used to show the skill's folder name instead, so one skill could read as two. They now take the title from that skill's `SKILL.md` read elsewhere in the timeline, and a reference read also names the file it opened ("Working safely · site-plan.md"). `@opengeni/react/timeline-model` exports the shared `knownSkillTitles`.
- Updated dependencies [a014445]
- Updated dependencies [bc56bf0]
- Updated dependencies [c115159]
- Updated dependencies [a014445]
- Updated dependencies [240a57e]
- Updated dependencies [c6b17d6]
- Updated dependencies [661c6c0]
- Updated dependencies [78525b5]
- Updated dependencies [2d054b6]
- Updated dependencies [a5caeaa]
- Updated dependencies [f4898c1]
- Updated dependencies [8f3f365]
- Updated dependencies [6111731]
- Updated dependencies [b9a1fd6]
- Updated dependencies [27f1ee2]
- Updated dependencies [41949e8]
- Updated dependencies [279c829]
- Updated dependencies [6f063e3]
- Updated dependencies [78df5ae]
- Updated dependencies [1450728]
- Updated dependencies [b72bfbe]
- Updated dependencies [214dec3]
- Updated dependencies [53967dd]
- Updated dependencies [2e7f085]
- Updated dependencies [3b59865]
- Updated dependencies [a85a7d4]
- Updated dependencies [a85a7d4]
- Updated dependencies [991baf0]
- Updated dependencies [d00f60c]
- Updated dependencies [43e27d6]
- Updated dependencies [047fd2a]
- Updated dependencies [510af3b]
  - @opengeni/react@6.43.0
  - @opengeni/contracts@6.43.0
  - @opengeni/sdk@6.43.0

## 6.42.1

### Patch Changes

- Updated dependencies [801b167]
  - @opengeni/react@6.42.1
  - @opengeni/contracts@6.42.1
  - @opengeni/sdk@6.42.1

## 6.42.0

### Minor Changes

- 1363da9: `NativeAgentCallProvider` takes `beforeCall`, and `MeetingRecorderProvider` takes `beforeCapture`: each is awaited before a call, a recording or an audio import starts, and false starts nothing (an import then fails with an `AudioImportError` whose reason is `declined`, which `showAudioImportError` doesn't show). Apps use them to ask for the person's permission first, such as sharing with AI providers.

### Patch Changes

- d345405: A resolved approval notice no longer says "You responded to this approval." when no decision was recorded for it, for example when the turn moved on, was cancelled, replaced by a Steer or failed before it was answered. It now reads "Not answered." with no check mark, and reads as answered if an answer is recorded later. Answers match the question they were given for: its approval id, its turn and its MCP question round, the same way the server keys them (older decisions without a turn or round match the latest open question with that id). A question asked again while its first notice still waits (a worker restart) takes its answer on both notices, and answering an older notice no longer ends a newer one that still asks more. Older requests without an approvals list still read as answered once a decision for their turn, and for their approval id when they carry one, is recorded.

  New export from `@opengeni/react/timeline-model`: `noticeApprovalAnswered(item)`, true for a resolved approval notice with a recorded answer.

- 230b9c0: Keep the Android chat composer docked at the bottom when reopening a chat after leaving with the keyboard open.
- 1363da9: `MessageTimeline` follows the surrounding `PurchasePresentationProvider` from `@opengeni/react`: an app that hides purchase prompts gets chat failures and credit stops that say what is missing without offering to buy it.
- 76c072c: Use neutral funding and credit-refusal wording for iOS, without changing model availability or billing.
- 1feaf67: Android recording and dictation start again in release builds with R8 optimization. The recorder's start options were an Expo `Record`, which Expo converts by Kotlin reflection, and that conversion fails in optimized builds, so every start was rejected before the microphone opened. The options are now read from the plain object.
- Updated dependencies [826dcce]
- Updated dependencies [d345405]
- Updated dependencies [81c930e]
- Updated dependencies [d8d2b46]
- Updated dependencies [9d0896d]
- Updated dependencies [bf87544]
- Updated dependencies [e66f170]
- Updated dependencies [f1d319d]
- Updated dependencies [cd461f0]
- Updated dependencies [962c6d7]
- Updated dependencies [27ba8d2]
- Updated dependencies [31e2564]
- Updated dependencies [76c072c]
- Updated dependencies [42dc05c]
- Updated dependencies [826dcce]
- Updated dependencies [3ace70b]
- Updated dependencies [1363da9]
- Updated dependencies [b7064b0]
- Updated dependencies [826dcce]
- Updated dependencies [d8d2b46]
- Updated dependencies [ebca2a8]
- Updated dependencies [df9d061]
  - @opengeni/react@6.42.0
  - @opengeni/contracts@6.42.0
  - @opengeni/sdk@6.42.0

## 6.41.0

### Patch Changes

- Updated dependencies [bbbeecf]
- Updated dependencies [dd6dd0b]
  - @opengeni/contracts@6.41.0
  - @opengeni/sdk@6.41.0
  - @opengeni/react@6.41.0

## 6.40.0

### Patch Changes

- 71fd8b6: Long chat messages in the native app render formatted again, like on the web: bold,
  lists, links, math and inline `opengeni-html` / `opengeni-site` previews, instead of
  raw text pages. A long message is cut where markdown-it starts a top-level block
  (display math counted as one block), so each chunk parses to the same blocks as in the
  whole message (apart from rare inputs where the math pass's simpler fence rule
  disagrees with markdown-it). Each chunk is math-normalized and parsed on its own (at
  most 8,192 characters per parse) and mounted one chunk-sized slice per frame. A visual
  too long to share a chunk goes to the preview renderer whole; other code blocks longer
  than one chunk show as pages. While a message streams, only its last blocks are parsed
  again. Messages over 65,536 characters, and a single text block too long for one
  chunk, still show as selectable plain-text pages.

  Math in chat Markdown (web and native) finds display blocks in linear time: many
  unclosed `$$` or `\[` openers no longer make the math pass quadratic. Output is
  unchanged.

- Updated dependencies [2a4f625]
- Updated dependencies [71fd8b6]
- Updated dependencies [8a8579a]
- Updated dependencies [2a4f625]
- Updated dependencies [2a4f625]
- Updated dependencies [2a4f625]
  - @opengeni/react@6.40.0
  - @opengeni/contracts@6.40.0
  - @opengeni/sdk@6.40.0

## 6.39.0

### Patch Changes

- Updated dependencies [e4598af]
- Updated dependencies [e4598af]
- Updated dependencies [6b4d423]
- Updated dependencies [9012657]
- Updated dependencies [7b76136]
- Updated dependencies [d6f3b77]
- Updated dependencies [fb71d94]
- Updated dependencies [b8a49e1]
  - @opengeni/contracts@6.39.0
  - @opengeni/sdk@6.39.0
  - @opengeni/react@6.39.0

## 6.38.0

### Patch Changes

- Updated dependencies [de3d320]
- Updated dependencies [f1289fa]
- Updated dependencies [2148132]
- Updated dependencies [f9b646c]
- Updated dependencies [c498f66]
- Updated dependencies [5b2cd0d]
- Updated dependencies [b193d0c]
- Updated dependencies [bfe5398]
- Updated dependencies [fe66f1c]
- Updated dependencies [4abb2b9]
- Updated dependencies [c05ba68]
- Updated dependencies [b76dd79]
- Updated dependencies [47f4951]
- Updated dependencies [4122dc5]
- Updated dependencies [b902e4e]
  - @opengeni/react@6.38.0
  - @opengeni/contracts@6.38.0
  - @opengeni/sdk@6.38.0

## 6.37.3

### Patch Changes

- Updated dependencies [556abe5]
- Updated dependencies [d12b623]
- Updated dependencies [d12b623]
  - @opengeni/contracts@6.37.3
  - @opengeni/react@6.37.3
  - @opengeni/sdk@6.37.3

## 6.37.2

### Patch Changes

- Updated dependencies [3fc742f]
- Updated dependencies [c78d62c]
  - @opengeni/react@6.37.2
  - @opengeni/contracts@6.37.2
  - @opengeni/sdk@6.37.2

## 6.37.1

### Patch Changes

- Updated dependencies [601f949]
- Updated dependencies [a102af1]
  - @opengeni/react@6.37.1
  - @opengeni/contracts@6.37.1
  - @opengeni/sdk@6.37.1

## 6.37.0

### Patch Changes

- Updated dependencies [c778f4a]
- Updated dependencies [9eee30c]
- Updated dependencies [a2ad192]
- Updated dependencies [36f5f96]
- Updated dependencies [cf218c3]
- Updated dependencies [daaaaae]
- Updated dependencies [ee17f5d]
- Updated dependencies [9f7efdb]
- Updated dependencies [a0b9135]
  - @opengeni/sdk@6.37.0
  - @opengeni/contracts@6.37.0
  - @opengeni/react@6.37.0

## 6.36.0

### Patch Changes

- 1ecd2d1: When an agent asks for the same connection more than once, only the newest card stays a full card. Earlier copies from the same turn leave the timeline, Connected Machine requests included; copies from earlier turns are marked `AuthNeededItem.askedAgainLater`, which now applies to every connection card, and the stock chat and `AuthNeededRow` show them as one line. Cards with inputs are never folded.
- b1abd39: The sidebar is edited in place: drag rows to reorder (or drop an app from the Sessions list), **+** on a group adds an app, and row menus rename, set an icon, set how many apps a list shows, and remove. A project app's menu has **Add to sidebar**. Apps, links and groups take an optional `icon` from a curated set of lucide names (`SIDEBAR_ITEM_ICONS`); outside links without one show the site's icon through `GET /v1/workspaces/:workspaceId/sidebar-layout/link-icon` (`client.getSidebarLinkIcon`). The phone app shows item icons and site icons, and leaves out hidden built-in entries (Automations in the side menu; Artifacts, Meetings or Inbox in the tab bar). Layouts gain `options` (the `options` change): `sessionsShowApps`, `hiddenNavEntries` and `settingsMore`, set as the workspace default or per person; unset keeps today's behaviour. While a deploy rolls out, a write from an older API replica can drop saved `options`; set them again afterwards. Recent apps now count opens and the last 90 days of edits (read through a new index on app versions by author), and no longer come back empty: the read ran without the person's identity, so row-level security hid every open.
- Updated dependencies [f2c07c2]
- Updated dependencies [f2c07c2]
- Updated dependencies [f2c07c2]
- Updated dependencies [f2c07c2]
- Updated dependencies [53320fa]
- Updated dependencies [f2c07c2]
- Updated dependencies [8ace4d4]
- Updated dependencies [27832fd]
- Updated dependencies [23e52db]
- Updated dependencies [27832fd]
- Updated dependencies [7b90e00]
- Updated dependencies [27832fd]
- Updated dependencies [59235cb]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [e765d11]
- Updated dependencies [e3a0a3d]
- Updated dependencies [4e1a07f]
- Updated dependencies [86bef5d]
- Updated dependencies [55539f1]
- Updated dependencies [1ecd2d1]
- Updated dependencies [66fc51d]
- Updated dependencies [db606a9]
- Updated dependencies [27832fd]
- Updated dependencies [f2c07c2]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [188cef1]
- Updated dependencies [267e190]
- Updated dependencies [837e58f]
- Updated dependencies [b7b28cf]
- Updated dependencies [fa84236]
- Updated dependencies [92fb3ca]
- Updated dependencies [684587a]
  - @opengeni/react@6.36.0
  - @opengeni/contracts@6.36.0
  - @opengeni/sdk@6.36.0

## 6.35.0

### Patch Changes

- Updated dependencies [5fe41ba]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [fa938cd]
- Updated dependencies [74f4771]
- Updated dependencies [e7eb28c]
- Updated dependencies [5c3c4e6]
- Updated dependencies [8bf1ec2]
  - @opengeni/contracts@6.35.0
  - @opengeni/sdk@6.35.0
  - @opengeni/react@6.35.0

## 6.34.0

### Patch Changes

- 9a84b63: Assistant links in web and native chat no longer show or open with UTM tracking parameters. Other URL parameters, fragments, stored messages, and model inputs are unchanged.
- Updated dependencies [9a84b63]
- Updated dependencies [e292b4a]
  - @opengeni/contracts@6.34.0
  - @opengeni/react@6.34.0
  - @opengeni/sdk@6.34.0

## 6.33.0

### Patch Changes

- 13dd766: The mobile chat now shows the cards the web chat shows for long agent work. When the agent asks to use a machine you already connected, the card names it and offers Allow (or another machine), instead of only a link to open the chat on that computer. Goal changes, failed or skipped compaction, worker results, grouped machine updates and usage-limit notices get their own rows rather than plain dividers or nothing. The wording and grouping come from shared models that the web chat now uses too.
- Updated dependencies [03d58fd]
- Updated dependencies [3091618]
- Updated dependencies [0d394ec]
- Updated dependencies [a204fd7]
- Updated dependencies [13dd766]
  - @opengeni/contracts@6.33.0
  - @opengeni/sdk@6.33.0
  - @opengeni/react@6.33.0

## 6.32.0

### Patch Changes

- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [01663b4]
  - @opengeni/contracts@6.32.0
  - @opengeni/sdk@6.32.0
  - @opengeni/react@6.32.0

## 6.31.1

### Patch Changes

- @opengeni/contracts@6.31.1
- @opengeni/react@6.31.1
- @opengeni/sdk@6.31.1

## 6.31.0

### Patch Changes

- ee2f414: The in-chat connect card on mobile now offers your own login the way the web card does. When you already have exactly one login of your own for the service and it isn't set up in this workspace yet, the card's main action is "Use my <service> here". One tap turns the connector on for each person's own account, turns your login on here if it was off, and adds it to the conversation, with no new sign-in and no "Who can use this connection?" question. "Connect an account for everyone instead" and "Connect a different account" stay as secondary choices.
- 46d677b: When a Claude, ChatGPT or SuperGrok subscription account stops accepting its sign-in, the person who connected it now gets one inbox notice and phone notification, for example "Sign in to Claude again", with the account's email. If that person can no longer manage the account, the organization's owners and admins get it instead. The notice's "Sign in again" opens that account's own sign-in step. For Claude, the step names the email to sign in as, and the person signs in with Claude and pastes the code. The notice goes away once the account works again, and a later lapse gets a new notice.

  Each account's page shows how long ago it was signed in. A Claude account signed in 25 or more days ago shows a warning with "Sign in again" before Claude stops accepting the sign-in, which tends to happen around 28 to 30 days.

  `GET /v1/inbox` returns these notices in a new optional `notices` list (`InboxNotice`: shaped like a notification item, with `sessionId: null` and always a `link`). `items`, `needsYouCount` and `unreadCount` are unchanged. Subscription account listings carry an optional `signedInAt`. A phone notification about something other than a chat carries the address to open in `url`.

- Updated dependencies [c2fe398]
- Updated dependencies [f7a7736]
- Updated dependencies [8db7a16]
- Updated dependencies [9ecc26c]
- Updated dependencies [047b487]
- Updated dependencies [cafa73f]
- Updated dependencies [890c910]
- Updated dependencies [1f5ea5b]
- Updated dependencies [993bd7b]
- Updated dependencies [443b97b]
- Updated dependencies [46d677b]
  - @opengeni/contracts@6.31.0
  - @opengeni/react@6.31.0
  - @opengeni/sdk@6.31.0

## 6.30.1

### Patch Changes

- Updated dependencies [e9692c2]
- Updated dependencies [c3d6b66]
  - @opengeni/react@6.30.1
  - @opengeni/contracts@6.30.1
  - @opengeni/sdk@6.30.1

## 6.30.0

### Patch Changes

- Updated dependencies [133db2c]
- Updated dependencies [df0c5ac]
  - @opengeni/contracts@6.30.0
  - @opengeni/sdk@6.30.0
  - @opengeni/react@6.30.0

## 6.29.2

### Patch Changes

- @opengeni/contracts@6.29.2
- @opengeni/react@6.29.2
- @opengeni/sdk@6.29.2

## 6.29.1

### Patch Changes

- Updated dependencies [5b05b73]
- Updated dependencies [b23ec3f]
- Updated dependencies [825e714]
  - @opengeni/contracts@6.29.1
  - @opengeni/sdk@6.29.1
  - @opengeni/react@6.29.1

## 6.29.0

### Patch Changes

- Updated dependencies [6581a0f]
  - @opengeni/react@6.29.0
  - @opengeni/sdk@6.29.0
  - @opengeni/contracts@6.29.0

## 6.28.0

### Patch Changes

- d5cadac: Artifacts in the phone app. A bottom bar moves between Chats, Artifacts, Meetings and Inbox (with a count of what waits on you; Automations stays in the chats menu), and on iOS a swipe right from the left edge opens the chats menu. Artifacts lists the workspace's Sites, documents, presentations, spreadsheets, images and files as cards with a still, with search and type chips; a card opens a full-screen viewer with Share and the web library's menu (Open chat, Pin, Duplicate, Copy link, Download, Delete…). An artifact linked on its own line in a chat is a card that opens the same viewer.

  `createWebMarkdownRenderer` takes `renderOpenGeniLink` to draw a standalone Opengeni object link as a block. The native icon set adds `presentation`, `share` and `link`. `SiteViewRoute` takes `embedded` to show the Site alone, without its toolbar or chat. The inbox row's snooze fade no longer crashes dev builds with a non-increasing range, and `useNativeInbox` starts empty when its client changes (another account) instead of showing the last account's items, and takes `enabled` to read nothing while signed out. The client page list adds `native-view`.

- Updated dependencies [d5cadac]
- Updated dependencies [515bc72]
  - @opengeni/react@6.28.0
  - @opengeni/contracts@6.28.0
  - @opengeni/sdk@6.28.0

## 6.27.1

### Patch Changes

- Updated dependencies [02804ec]
  - @opengeni/contracts@6.27.1
  - @opengeni/react@6.27.1
  - @opengeni/sdk@6.27.1

## 6.27.0

### Patch Changes

- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
  - @opengeni/react@6.27.0
  - @opengeni/contracts@6.27.0
  - @opengeni/sdk@6.27.0

## 6.26.0

### Patch Changes

- Updated dependencies [6d7ea1e]
- Updated dependencies [8fae328]
- Updated dependencies [c8efcb0]
- Updated dependencies [20e4937]
  - @opengeni/contracts@6.26.0
  - @opengeni/sdk@6.26.0
  - @opengeni/react@6.26.0

## 6.25.0

### Patch Changes

- Updated dependencies [e126cb5]
- Updated dependencies [61abc98]
- Updated dependencies [81570f9]
- Updated dependencies [f99f940]
- Updated dependencies [e126cb5]
- Updated dependencies [f99f940]
- Updated dependencies [bfd2970]
  - @opengeni/contracts@6.25.0
  - @opengeni/sdk@6.25.0
  - @opengeni/react@6.25.0

## 6.24.1

### Patch Changes

- Updated dependencies [f041392]
- Updated dependencies [e5ce845]
- Updated dependencies [5fd2c21]
  - @opengeni/react@6.24.1
  - @opengeni/sdk@6.24.1
  - @opengeni/contracts@6.24.1

## 6.24.0

### Patch Changes

- Updated dependencies [c0248a5]
- Updated dependencies [0d981bd]
  - @opengeni/contracts@6.24.0
  - @opengeni/react@6.24.0
  - @opengeni/sdk@6.24.0

## 6.23.0

### Patch Changes

- f6f8c51: Links in chat replies are easy to see. A new `link` color token (`--og-color-link` on web, `link` in the native theme) colors every text link a calm blue in both themes, readable on every chat surface. The native chat now underlines links like the web chat, announces them as links and shows a soft wash while one is pressed. Web URLs, autolinked URLs, artifact, Site, chat and file links, and links in lists and tables all share the style. Hosts that rebranded links through `--og-color-accent-strong` set `--og-color-link` instead.
- bce18b7: The native chat shows the animated thinking orb again while a reply is being prepared, next to the status text, as the web chat does. It had been replaced by a small spinner. The orb still disappears on the first useful output, the status stays stable and says when a start takes longer than usual, a failed preparation stays visible, and a host's `renderPreparing` still replaces the default visual.
- Updated dependencies [c0089e1]
- Updated dependencies [9dd96b0]
- Updated dependencies [adc2409]
- Updated dependencies [f6f8c51]
- Updated dependencies [f6a7c28]
- Updated dependencies [c0089e1]
  - @opengeni/contracts@6.23.0
  - @opengeni/react@6.23.0
  - @opengeni/sdk@6.23.0

## 6.22.0

### Patch Changes

- Updated dependencies [d50092b]
  - @opengeni/contracts@6.22.0
  - @opengeni/sdk@6.22.0
  - @opengeni/react@6.22.0

## 6.21.0

### Minor Changes

- 177e342: Hosts can replace the composer's full model picker with two or three named levels. Pass `modelPickerProps.levels` to `SessionConversation`, `NewConversation` or `OpenGeniChat.conversationProps`: each `ModelLevel` is a label, one catalog model, one reasoning effort and whether it offers Ultrafast. The composer then shows a small inline level control that people tap or swipe; Ultrafast can be offered on any level and takes a deliberate press and hold (or a push past the end of the last level), and shows its usage cost when it turns on. Omitting `levels` keeps the full picker, levels the workspace cannot run are left out, a new chat starts on the first level, and an existing chat on another model keeps it and shows its name until a level is picked. `ModelLevelPicker` and `ComposerModelPicker` are exported from `@opengeni/react` and `@opengeni/react/composer`, the renderer-neutral `modelLevelsView` and `modelLevelChoice` from `@opengeni/react/model-levels`, and React Native hosts get the same control as `ModelLevelControl` from `@opengeni/react-native/timeline`, with `onSelectionFeedback` for haptics and `startOnFirstLevel` for new-chat screens.

### Patch Changes

- a19c047: Turn summary facets now learn when they see only part of a turn. `TurnSummaryContext.unloadedSteps` is true when some of the turn's steps are not loaded: before the turn is opened, until its earlier pages are read, and on a long live turn whose collapsed row keeps only its newest steps. A count over `items` or `toolCalls` is then too low and can go down while the turn runs, so a facet can omit it or show it as a lower bound. The signal reaches every turn row, in both the readable and the classic presentation, on web and React Native. `@opengeni/react/timeline-model` adds the helpers that renderers use for it: `timelineTurnsWithUnloadedSteps`, `activityHasUnloadedSteps` and `turnGroupHasUnloadedSteps`.
- Updated dependencies [177e342]
- Updated dependencies [7d0d52b]
- Updated dependencies [ef4c334]
- Updated dependencies [ce864c0]
- Updated dependencies [6ac2cd4]
- Updated dependencies [a19c047]
  - @opengeni/react@6.21.0
  - @opengeni/contracts@6.21.0
  - @opengeni/sdk@6.21.0

## 6.20.1

### Patch Changes

- @opengeni/contracts@6.20.1
- @opengeni/react@6.20.1
- @opengeni/sdk@6.20.1

## 6.20.0

### Patch Changes

- Updated dependencies [60a33cb]
- Updated dependencies [c624443]
- Updated dependencies [ed6b66c]
- Updated dependencies [ae3972e]
- Updated dependencies [e37485b]
- Updated dependencies [9c17a87]
  - @opengeni/react@6.20.0
  - @opengeni/sdk@6.20.0
  - @opengeni/contracts@6.20.0

## 6.19.0

### Patch Changes

- Updated dependencies [1e29039]
- Updated dependencies [a85adef]
- Updated dependencies [973329a]
- Updated dependencies [b349ca0]
- Updated dependencies [226fe73]
  - @opengeni/react@6.19.0
  - @opengeni/sdk@6.19.0
  - @opengeni/contracts@6.19.0

## 6.18.0

### Patch Changes

- a16189c: Slack replies no longer show Opengeni links as raw Markdown. An image or link to an artifact (`![Preview](artifact:<id>)`, `[deck](artifact:<id>)`), a chat (`session:<id>`) or a console path now becomes a Slack link to that page in Opengeni, and a `sandbox:` path becomes its label. A clickable thumbnail links with its alt text. Markdown tables become an aligned code block, with each link in a cell numbered and listed under it. Operations an earlier release bound to other bytes keep them on retry. The console's file page opens a Site when an `artifact:<uuid>` link names one, since Sites share the UUID format.

  Native app push registration now says why a deployment can't deliver to the app. `PUT /v1/native-app/push-device` answers 409 with `details.code` `native_push_unavailable` (`NATIVE_PUSH_UNAVAILABLE_DETAIL_CODE`, `isNativePushUnavailableError` in the SDK) when the app ID isn't in `OPENGENI_NATIVE_APP_IDS` or the platform has no push credentials, instead of a bare 400, or of accepting a registration that would never get a push. The iPhone app shows "This server isn't set up to send notifications to this app." instead of "Try again", shows a failed calls change under Calls from agents, and reports its APNs environment from its signing profile, also when it re-registers rotated tokens in the background (it re-registers a stored registration for the wrong environment too).

  The iPhone message field grows with its text again, up to six lines (four with large text on a small screen, and never more than half the room above the keyboard) before it scrolls. On the new architecture iOS reports a field's content size only when its layout changes, so the fixed height the composer set from it never grew past one line and earlier lines scrolled out of view.

- Updated dependencies [f313a0e]
- Updated dependencies [6813960]
- Updated dependencies [9188c1d]
- Updated dependencies [3bc721a]
- Updated dependencies [3b8f7da]
- Updated dependencies [d83e5f2]
- Updated dependencies [3105a8b]
- Updated dependencies [a16189c]
- Updated dependencies [73c3e82]
- Updated dependencies [89cf4ba]
- Updated dependencies [89cf4ba]
  - @opengeni/contracts@6.18.0
  - @opengeni/react@6.18.0
  - @opengeni/sdk@6.18.0

## 6.17.0

### Patch Changes

- c054f23: Android: starting or stopping a recording or a call can no longer crash the app with `RemoteServiceException: Context.startForegroundService() did not then call Service.startForeground()`. The recording and call services now start with `startService()` while the app is in the foreground, which leaves Android no `startForeground()` deadline to enforce, and use `startForegroundService()` only when Android refuses that from the background. A stop while such a start still owes `startForeground()` is deferred until the service has gone to the foreground, and the service stops itself then. A recording that fails to start at any step now releases the microphone, encoder, chunk file and service and rejects `start` with a recording error, `stop` always lets them go even when finishing the last chunk fails, and an unexpected error on the capture thread arrives as a `capture_failed` error instead of ending the app.
- 389de66: Signing out no longer leaves a person's unsent meeting and dictation recordings on the device. When recordings of theirs are still uploading, the console, the desktop app and the mobile app first ask whether to wait for the upload (they stay signed in) or discard the recordings and sign out; with nothing pending, sign-out is unchanged. Where nobody can be asked, such as a sign-out from another tab, the recordings are discarded. Signing out of one browser account removes only that account's recordings; the last account, or signing out of all, removes every one.

  For apps: stored recordings can carry an `ownerId` (`RecorderOptions`, `UploadRecordingAudioOptions` and `useRecorder`), which `localRecordingsOf` and `discardLocalRecordingsOf` use, and `useRecorder` finishes only its owner's recordings when it mounts. `prepareRecordingsForSignOut` (from `@opengeni/react/recordings` and `@opengeni/react/meetings-recorder`) runs the check before a sign-out, with `setSignOutRecordingsPrompt` for the question. On phones, the `opengeni-recordings` folder is kept off iCloud backups, the recording config plugin keeps it off Android backups and device transfers, and `forgetRecordingStore` deletes an account's folder.

- Updated dependencies [8073ab6]
- Updated dependencies [43aa19d]
- Updated dependencies [d189da5]
- Updated dependencies [b1b69fc]
- Updated dependencies [deccb54]
- Updated dependencies [668c5ed]
- Updated dependencies [a4ef243]
- Updated dependencies [e3cb3c1]
- Updated dependencies [389de66]
- Updated dependencies [42ef2a2]
- Updated dependencies [241ce71]
  - @opengeni/contracts@6.17.0
  - @opengeni/react@6.17.0
  - @opengeni/sdk@6.17.0

## 6.16.0

### Minor Changes

- 494d300: Voice commands: a person can call a chosen chat by name. `adapter.setCallCommands([{ id, workspaceId, sessionId, name }])` stores the chats they picked natively. On iOS the generated start-call App Intent gains an optional chat parameter whose entities are exactly those commands, with new parameterized App Shortcut phrases (`call.chatPhrases`, default `"Call {chat} in {app}"` and `"Talk to {chat} in {app}"`), and the app's App Shortcuts are refreshed whenever the commands change and at launch. On Android each command becomes a dynamic launcher shortcut, and `adapter.pinCallCommand(command)` pins one to the home screen. Start requests now carry an optional `workspaceId` (and a `requestId`), and `callFromOutside(sessionId, workspaceId)` calls a session in another workspace of the signed-in account. Pending start requests are kept until JavaScript takes them (up to a minute), so a request that launched the app is no longer lost to an early listener. The start-call intent now requires an unlocked device (`.requiresAuthentication`), and `INStartCallIntent` requests from a locked phone (Phone recents, "call … using") wait for an unlock for up to 30 seconds and are otherwise dropped (iOS reports a passcode-protected phone as locked about 10 seconds after its screen locks). CallKit handles for a named session are now `"<workspaceId>/<sessionId>"`; bare session handles from older recents still work.

### Patch Changes

- 55058af: The blocked-message notice reads more simply.

  - A paused machine owner gets one line, "Allow it for this chat. Your message starts when the chat is resumed.", instead of "starts right away" next to a separate paused note.
  - When other people in the workspace can see the chat (workspace visibility, outside a Personal workspace), the owner learns that allowing the machine lets them see what the agent does on it. On web the composer's shared-machine heads-up steps aside while this shows.
  - "Your message is saved" is gone from every state, since the message is already in the chat. After the chat moves to a machine it can use, the notice shows "Starting on the new machine" and "The message starts by itself." The machine picker's note for a waiting message keeps only "Use a workspace or cloud machine for this message."
  - Every "starts" line names the message: "Your message…" only in the machine owner's own lines, and "The message…" wherever someone else may be reading. The permission line says who can fix it first, and the machine-access lines drop "right now" and "You can".

  API changes:

  - `SessionAdmissionNotice` takes `sharedChat`. `useSessionStart` returns `sharedChat` while the owner is asked to allow the machine, reading the workspace kind through `getWorkspace` when the client has it; it is false otherwise and while the kind is unknown.
  - `sessionAdmissionMachineAccessCopy` accepts `paused` and `shared` options.
  - New message keys: `sessionAdmission.machineAccessOwnerPausedNext`, `sessionAdmission.machineAccessOwnerSettingsPausedNext` and `sessionAdmission.machineAccessSharedNote`. `sessionAdmission.machineChangedBody` is removed; drop it from custom translations.
  - `sessionAdmissionMachineChangedCopy` now returns an empty `next`. Skip rendering an empty `next`.

- Updated dependencies [55058af]
- Updated dependencies [fb19875]
- Updated dependencies [54dc5da]
- Updated dependencies [86e5358]
  - @opengeni/react@6.16.0
  - @opengeni/contracts@6.16.0
  - @opengeni/sdk@6.16.0

## 6.15.0

### Minor Changes

- e2a985d: Android apps that already have their own Firebase messaging service can now receive agents' call rings. Set `call.androidMessagingService: "app"` next to `call.androidSystemCall: true` in the config plugin: the plugin then declares no Opengeni messaging service (so the app's service stays the only `MESSAGING_EVENT` receiver) and sets the `dev.opengeni.call.APP_MESSAGING_SERVICE` meta-data flag, so `capabilities().incoming` is true and the shared call provider takes rings. The permissions, call service and ring screen are unchanged. The app's service calls `OpenGeniCallPush.handle(context, message.data)` first; it returns true when it consumed a ring or the end of a ring, and is now documented and callable from Java as a static method. The README documents the FCM payload (`data.opengeniCall` JSON with `type` `ring` or `ended`, high priority). The default, `"opengeni"`, behaves as before; an unknown mode, or `"app"` without `androidSystemCall`, fails the prebuild.
- 7d6e488: Android 14 and later: agents' calls can ask for the full-screen notification permission they need to ring over the lock screen. Play pre-grants `USE_FULL_SCREEN_INTENT` only to calling and alarm apps, so in other apps a ring was only a heads-up notification and nothing told the person why. The Android call module now reports `fullScreenRing` in its capabilities and can open the app's full-screen notification setting (falling back to its notification settings). The call adapter exposes this as `incoming.canRingFullScreen()` and `incoming.openFullScreenRingSettings()`, absent on iOS and older builds, where rings always show full screen. The new `useFullScreenRings(callAdapter)` hook keeps the answer current as the app returns to the foreground and has `ask()`, which explains the setting in an alert and offers to open it, for hosts to call when the person turns agent calls on. `@opengeni/react` adds the default English text for that prompt.
- 6a5023d: Videos can be attached from a phone. The Expo photo library offers photos and videos, and the camera records video as well as taking photos (iOS; Android's camera stays a photo camera). Library videos keep their original file, so nothing is re-encoded before sending. The composer shows a video as a tile with its length and the upload's percentage, and a sent video shows in the timeline as a video chip that opens in the system player. The agent receives it in its sandbox like a file uploaded on the web.

  Every picked file now uploads straight from disk through Expo's native upload task, which reports progress and keeps going while the app is in the background, so a long video never has to be read into memory. Files up to 20 MiB are still hashed on the device; larger ones upload without a client digest, as a plain REST upload does. Removing an attachment, or leaving the chat, stops its upload. Hosts with their own adapters can opt in through the new optional `NativeFileAdapter.uploadSource`; without it files are read into memory as before.

  `uploadFile` in the SDK accepts a `FileUploadSource` as `data` (`{ sizeBytes, send(target) }`) for callers that send the bytes themselves, and an optional `signal` that cancels the upload.

### Patch Changes

- ef25cae: Show a failed turn's error once, in the failed banner next to Retry. The work header says only "Failed", an attempt replaced by Retry becomes a quiet "Attempt failed · retried" row with its text behind the disclosure, and the "failed" and "work resumed" dividers no longer repeat a turn's own failure. The banner keeps the full recorded text behind Details. Without a banner, the turn's row or the failure's own notice shows the text once.
- 02ac654: Files attached in a private embedded chat are now the uploader's own (Only me), as in the Opengeni web app, instead of workspace files. The stock conversation hooks (`useSessionConversation`, and `useOpenGeniNativeSession` in React Native) pass the chat's upload scope, and `createSessionProxyHandler` adds `scope: "personal"` to an upload that names no scope unless `chats` is `"shared"`, so older or custom browsers get the same default. An explicit `scope` passes through unchanged, and shared chats keep workspace files. `uploadScopeForSession` is exported for custom layouts that call `useFileAttachments` themselves. `useNativeFileAttachments` takes an optional `scope`. Like any Only me file, these are read as their owner (`asUser`) or by the chat's agent; a server-key-only read no longer lists them. Files uploaded this way before the change stay workspace files.
- Updated dependencies [708848c]
- Updated dependencies [7d6e488]
- Updated dependencies [5525e63]
- Updated dependencies [60d067d]
- Updated dependencies [bf236a6]
- Updated dependencies [da60317]
- Updated dependencies [3bab763]
- Updated dependencies [1f2a7d0]
- Updated dependencies [9b75ec0]
- Updated dependencies [ef25cae]
- Updated dependencies [f92ff08]
- Updated dependencies [2107e6f]
- Updated dependencies [060c983]
- Updated dependencies [bf804ef]
- Updated dependencies [dfeab20]
- Updated dependencies [6a5023d]
- Updated dependencies [02ac654]
- Updated dependencies [b0fce89]
- Updated dependencies [2405d05]
- Updated dependencies [9885d37]
- Updated dependencies [2a7d92d]
- Updated dependencies [294b9d9]
- Updated dependencies [f22647a]
- Updated dependencies [7a83f9b]
- Updated dependencies [850b4d5]
  - @opengeni/contracts@6.15.0
  - @opengeni/sdk@6.15.0
  - @opengeni/react@6.15.0

## 6.14.0

### Patch Changes

- 618c2b7: An action the agent asked for from Code Mode can be approved in embedded chats again. Such an approval carries no arguments of its own, since they stay in the action's saved review on the server, and `SessionConversation` (and so `OpenGeniChat`) never read that review: a fresh request showed "The details of this older request couldn't be recovered" with only Decline, also when a host's `approvalProps.loadReview` resolved `null` for it. The conversation now reads the saved review (`getToolActionReview`, with `getToolReviewDetails` for its details) for every approval the host's own loader leaves to the standard card. `NativeSessionScreen` does the same when it is given the full `client`. A session client without these two methods keeps the old behaviour.
- c472500: A meeting transcript now says where a track recorded nothing, such as "Ingrid's microphone wasn't recording from 17:39 to 45:35. Everyone else was still recorded." Before, a microphone that was unplugged or tab sharing that ended left a voice missing with no explanation, so the transcript looked like it had skipped speech. Each track's new `unrecorded` field lists those stretches. The server works them out from the chunks' start times when a recording is finalized (migration 1353 adds the column). Older meetings get them the next time they are transcribed. Stretches under two seconds are ignored. The web and phone transcripts show a quiet line where each one starts, naming the person when the track carries one named voice and saying "Nothing was recorded" where every track was silent at once; no turn runs across one. `@opengeni/react/recordings` exports `transcriptUnrecordedMarks`, `interleaveUnrecordedMarks`, `trackSpeakerName` and `unrecordedMarkText` for embedders that render their own transcript, and `groupTranscriptTurns` takes the times no turn may run across.
- Updated dependencies [c976c87]
- Updated dependencies [6ae0528]
- Updated dependencies [4664732]
- Updated dependencies [618c2b7]
- Updated dependencies [3b853ca]
- Updated dependencies [dd11dad]
- Updated dependencies [dd11dad]
- Updated dependencies [55665bc]
- Updated dependencies [904eae7]
- Updated dependencies [91320a4]
- Updated dependencies [7c926f8]
- Updated dependencies [89a1793]
- Updated dependencies [c472500]
  - @opengeni/contracts@6.14.0
  - @opengeni/react@6.14.0
  - @opengeni/sdk@6.14.0

## 6.13.0

### Minor Changes

- 1c7aa2a: People on a plan that doesn't include their own subscriptions (Codex, Claude, SuperGrok) now hear it before Send instead of after it. The workspace model catalog returns `ownSubscriptionPlan` (`{ key, label, monthlyPriceMicros }`) and the same `requiredPlan` on each own-subscription model while the organization's plan doesn't include them. The plan is the cheapest self-service plan that does, from the plan catalog (`ownSubscriptionUpgradePlan` in `@opengeni/contracts/billing-origin`). Connect pages and onboarding say "Using your own subscription needs Pro ($20/month).". The web and React Native model pickers label those models "Needs Pro" (`requiredPlanHint`) and keep them selectable. The new-chat page shows a notice with one action when one is chosen, and a one-time dismissible heads-up to people who connected one earlier.

### Patch Changes

- b15212e: A message that couldn't start because of access now starts by itself once that is fixed. When its machine is allowed for the chat, the sender's workspace access is restored, or the chat moves to a machine it may use, the saved message is released and started exactly once. A paused, cancelled or edited chat is left alone, and a claim that raced the change is re-read instead of parked. The "Recheck access" button is gone. The notice says what is blocking the message and offers the one action that fixes it: the machine's owner gets "Allow for this chat", others learn who can allow it, and lost membership names a workspace admin. Only an unknown failure offers "Try again". A claim refused because a personal machine isn't approved now reads as "Machine access needed", not as a generic permission check. `useSessionStart` adds `allowMachine`, `needsMachineAccess` and `refresh`, and `@opengeni/react` exports `allowMachineForChat`, `sessionAdmissionNeedsMachineAccess` and `sessionAdmissionMachineAccessCopy`.
- Updated dependencies [460102f]
- Updated dependencies [b15212e]
- Updated dependencies [1c7aa2a]
  - @opengeni/react@6.13.0
  - @opengeni/contracts@6.13.0
  - @opengeni/sdk@6.13.0

## 6.12.0

### Minor Changes

- 6ba27af: Android voice calls can be system calls, and agents can ring Android phones. With the config plugin's new `call.androidSystemCall: true`, a call is a self-managed Telecom call with a call notification and a phone-call foreground service, so it keeps going with the screen off, a cellular call holds it, and headsets and watches answer and hang up. It starts on the loudspeaker (or a connected headset) before voice starts, so the route does not change under a live call. When the app uses expo-notifications, an agent's call push rings the phone with the incoming-call notification and a full-screen ring screen on the lock screen, and answering or declining reaches JavaScript through the same `incoming` adapter and events as on iOS.
- b742c7d: An optional iOS call audio device for WebRTC (config plugin option `call.iosAudioDevice`), so a call can connect while the phone rings without opening the microphone. With it, WebRTC's audio runs through Opengeni's device instead of its built-in one: while a CallKit call rings it sends silent audio frames and drops whatever the far end plays, so the connection is live and the far end hears a silent line; once CallKit activates the audio session on answer (at once for a call placed in the app, or without CallKit) it runs Apple's voice-processing I/O unit, as WebRTC's own device does, so echo cancellation, noise suppression and gain control are unchanged. It falls back to silence and recovers through audio interruptions, rebuilds itself after a media-services reset or a route change that alters the sample rate, and leaves loudspeaker toggles alone. Off by default; it needs react-native-webrtc.
- 906407a: Chat and agent avatars now show in native apps as they do on the web. `@opengeni/react-native/timeline` adds `SessionAvatar` (emoji, letters, icon or image avatars on their hue; image avatars load with the person's own access and fall back to the chat's initials) and `useNativeSessionIdentity`. Session rows show a chat's avatar beside its title when given an `avatarClient`, and `SessionHeaderTitle` takes `avatar` and `agentName`, so an agent's chat shows the agent's current icon and name. The shared rules (initials, fallback colours, tile colours, the agent behind a chat) are in the new `@opengeni/react/session-avatar-model` entry point.
- fcdf7de: Keep operator instructions, skill bodies and the full tool catalog out of default
  chat session responses through the explicit typed `client.withSessionResponse("chat")` opt-in
  and JSON content negotiation on the existing Accept header. SDK defaults and
  required Session fields stay unchanged. Console, mobile and packaged chat clients
  opt into the compact type. Settings and server-side integrations can explicitly read
  the full configuration with `getSessionConfiguration` and session-control authority.
  Server-owned session relays refuse browser configuration and model-context reads.

  Export `OPENGENI_BROWSER_RESPONSE_HEADERS`, share it between API CORS and the
  packaged relay, and warn once when required history response metadata is unreadable.
  Cross-origin hosts should use the export for `Access-Control-Expose-Headers`.

### Patch Changes

- 2e7c01e: Voice calls on Android now set up the phone's call audio, and a call that is silent on one side says so.

  - Android: `createExpoCallAdapter` no longer returns null. The package's call module now ships an Android side that, while a call runs, takes audio focus for voice communication, switches the phone into communication mode and routes the call to a connected headset or the loudspeaker (every call starts on the loudspeaker, as on iOS), then restores the previous audio state when the call ends. Before, WebRTC recorded and played as if no call were running, and on some phones the microphone handed the call nothing but silence, so the voice never heard the person. There is no system call screen on Android: the adapter reports `showsSystemCall: false`, `systemCall` stays false, and agent calls (`incoming`) remain iOS-only. The package's Android manifest adds `MODIFY_AUDIO_SETTINGS`, a normal permission with no prompt. Native Android builds need a rebuild to include the module.
  - SDK: while a call is live, the realtime controller reads the peer connection's audio statistics once a second. An unmuted microphone that delivers no sound at all for 8 seconds raises the recoverable `no_input_audio` diagnostic, and a finished reply whose audio never played raises `output_silent`; both set `error` with a plain message and clear once audio flows. Platforms whose statistics lack audio energy report nothing.
  - React Native: `useNativeRealtimeCall` returns a `notice` for these, and `OpenGeniNativeCallView` shows it under the call status.
  - React: the voice control shows "No sound from your microphone" or "Reply not played" beside the button, with the detail in its menu.

- f83dc50: iOS voice calls keep their audio route when voice starts. WebRTC used to apply its own audio session configuration (without the loudspeaker option) once call audio came up, which moved a loudspeaker call to the receiver a few seconds in. The call module now gives WebRTC the call's own configuration (and updates it when the person switches the speaker), so WebRTC finds the session already set up and changes nothing. The JavaScript workaround that switched the speaker back afterwards is removed; the call screen shows the actual route.
- fccf354: Keep native chat responsive on long or crafted messages: bound Markdown input to
  8,192 characters and show longer messages in selectable plain-text pages, with
  every character still available. Bound math normalization too. The mobile app
  pins patched Markdown/linkification and URI-decoding dependencies.
- 98938f0: Prepare native call data and microphone-free WebRTC offers while ringing, reuse the workspace voice selection, and overlap outgoing setup with admission. Keep provider calls and microphone capture behind Answer, release abandoned preparation, and expose server setup phase timings.
- 3929153: Prepare incoming voice connections while ringing only on phones with a native audio device that guarantees silence until Answer. Hold context delivery until the answering phone wins, release unused preparations silently, and retain connect-on-answer behavior on other hosts.
- 8099970: A subscription speech service that is out of credit now says so. Subscription transcription reads the provider's refusal instead of discarding it, so xAI's "run out of credits" answer becomes an out-of-credit error rather than a generic failure; a failed dictation keeps that reason, and the composer and phone dictation tell you the speech-to-text service is out of credit. Phone dictation no longer says to retry when you're back online after the speech service itself failed.
- bee1e4c: With `busySend: "steer"`, a message sent while a turn runs now always reaches that turn, even when the client's copy of the session is a few seconds behind. The composer used to pick Steer or Send from its own view of the session, so a Send right after a turn started could be queued and answered only after the turn finished. It now submits the new `delivery: "steer_or_send"` (accepted by `steerMessage` and draft submits), and the server resolves it under the same locks that start and settle turns: it steers a running or just-starting turn, starts a turn when the session is idle, and queues without resuming when it is paused. Only the resolved `steer` or `send` is recorded, so nothing the model sees changes. Exact retries replay the first decision. Plain `send` and explicit Queue are unchanged, and the composer falls back to its own choice against a server without `steer_or_send`.
- Updated dependencies [64fd53f]
- Updated dependencies [7332869]
- Updated dependencies [2e7c01e]
- Updated dependencies [b01c6c8]
- Updated dependencies [3c94d65]
- Updated dependencies [6c69279]
- Updated dependencies [81642f5]
- Updated dependencies [281af3a]
- Updated dependencies [2117a2d]
- Updated dependencies [b2c6c04]
- Updated dependencies [e9222e0]
- Updated dependencies [8cc1ddd]
- Updated dependencies [fccf354]
- Updated dependencies [906407a]
- Updated dependencies [c63eeb2]
- Updated dependencies [98938f0]
- Updated dependencies [3929153]
- Updated dependencies [60ed55d]
- Updated dependencies [2e1e9c6]
- Updated dependencies [2e749ad]
- Updated dependencies [fcdf7de]
- Updated dependencies [8099970]
- Updated dependencies [bee1e4c]
- Updated dependencies [65e1fb9]
- Updated dependencies [c0b9f88]
- Updated dependencies [00dd24b]
  - @opengeni/contracts@6.12.0
  - @opengeni/react@6.12.0
  - @opengeni/sdk@6.12.0

## 6.11.0

### Minor Changes

- d66e22b: `agentSignals` on `SessionConversation`, `MessageTimeline` and React Native's `NativeSessionScreen` now also takes an object of switches, `{ goal, agents, commands, turnDetail }`, each `true` unless set, so a host can hide one part of how the agent works without the rest. `agentSignals={{ goal: false }}` hides the goal pill and keeps queued messages, helper agents, the live step and the host's own `turnSummary` facets. `true` and `false` mean what they did. The row above `SessionConversation`'s composer (queue, wait, goal and agents chips) now sits in the composer's readable column, so it lines up with the composer in a wide panel instead of starting at the panel's left edge; a `chromeProps.className` is still added to it.
- 5dabaa2: Archived chats now read as Archived everywhere, never as "Cancelled". Archiving a chat stops its running work, which leaves the session's internal status `cancelled`; the chat header, sidebar row and hover card, session tiles, sub-agent list, inspector, conversation divider, empty state and composer placeholder (web and native) now show the archive instead, with the existing read-only notice and Continue in a new chat. `sessionDisplayStatus` returns the new `archived` display status for archived sessions, and `sessionArchived` and `sessionStatusItemDisplayStatus` are exported. The packaged conversation is read-only for archived chats too, and `session_get` reports the archive as soon as a chat is archived, before its content is stored.
- 9788ab8: Hosts can hide the agent's behind-the-scenes signals from end users. Pass `agentSignals={false}` to `SessionConversation`, `SessionConversationView` or `OpenGeniChat` (through `conversationProps`) to hide the goal pill and any agents or commands segments, and to React Native's `NativeSessionScreen` to hide its goal, agents and commands chips. Queued messages, approvals and the agent's questions still show; the default is unchanged.

  The goal pill's pause reasons ("Paused · agent", "· cap", "· manually" and the rest) and the agents chip's "2 running" / "1 paused" now come from the message catalog (`sessionChrome.pausedReason*`, `sessionAgentsModel.runningCount`, `sessionAgentsModel.pausedCount`), so a translated chat no longer shows them in English.

  Hosts can lead the live "Working" / "Waiting" / "Paused" turn row with their own mark, such as a small animated mascot: `turnSummary.renderLiveMark` on the web timeline (`SessionConversation` takes it through `timelineProps`) and `renderLiveMark` on React Native's `NativeSessionScreen` and `MessageTimeline`. It receives the row's state (`working`, `waiting` with `waitingOn: "you"` for an approval or question, or `paused`) and is removed when the turn settles. The default is no mark.

- 6c3fcf3: React Native hosts can now show readable approval cards. `NativeSessionScreen` and `ApprovalStrip` take `loadReview`, the same hook and the same `ToolActionReview` as the web `ApprovalSurface`: return the server's review from `client.getToolActionReview`, or your own plain title, consequence and the fields worth reading, so a write tool whose arguments are only identifiers no longer shows its raw title and identifiers. The review only changes what the card says; the approval decided is always the one the agent asked for, and a review for another approval is ignored. While it loads the card shows the tool's title and holds Approve (Reject still works); resolving `null` or a 404 keeps the standard card; any other failure shows the standard card, still decidable, with Try again. A loaded review's `availableActions`, `approvedBy`, samples and protected fields now show on the native card as they do on the web. On the web, `ApprovalSurface`'s `loadReview` may now resolve `null` to keep the standard card, so one loader serves both.

### Patch Changes

- 5962929: Attached images always show as images. A draft restored after a reload or opened on another device, a queued message, and a sent message viewed elsewhere now load their pictures from the server instead of showing a generic file chip, on web and native. Every surface reads previews the same way through the new `useStoredFiles`, `useStoredFilePreview` and `readStoredFilePreviewUrl` helpers, which share one signed URL per file until shortly before it expires and re-sign once when an image stops loading.
- 276001c: An automation run in a chat now reads as what happened, not as its instructions. A run shows one plain, centered line (the automation's name and what the event that started it says, for example "Ticket assigned to you: T-4907 Refund request from Contoso"), then the agent's answer. The pending and delivered events for a run now carry the automation's name as their summary, plus `automation: {name, eventSummaries, eventCount}` on the member, so the instructions never reach a chat; the agent still reads them in the update as before. Older runs read "Automation run".

  A run with nothing for the person stays out of the chat. New occurrences tell the agent to answer exactly `NO_REPLY` when nothing needs the person, and the web and native timelines then draw neither the run's line, its work nor its answer; the token itself is never drawn anywhere, even while it streams. `NO_REPLY_SENTINEL`, `isNoReplyText` and `mayBecomeNoReplyText` come from `@opengeni/contracts/no-reply`, shared with Slack replies.

  `agentSignals={false}` on `SessionConversation`, `MessageTimeline`, `NativeSessionScreen` and the native `MessageTimeline` now also keeps turn rows to their status (no step preview or host `turnSummary` facets) and shows an automation run as only its line and answer: no work row, nothing while it works, and nothing for a failure only an operator can fix. `automationRunOutcomesOnly`, `automationRunLine`, `isAutomationRunBatch` and `readableWorkIsEmpty` are exported for hosts that build their own timeline.

- 248da65: A voice call on iPhone stays on the loudspeaker or receiver the person sees, instead of switching to the receiver by itself a few seconds in. When call audio starts, WebRTC applies its own voice-chat audio configuration, which falls back to the receiver; the call treated that as a new route and showed it. The native module now reports why the route changed (`routeChanged` carries a `reason`), and `useNativeRealtimeCall` puts audio back on the person's choice when only the session's configuration changed, while route changes from the person (the call screen, Control Center) or a device (AirPods, headphones) are kept. This covers calls started in the app and agent calls answered on the system call screen; every call starts on the loudspeaker.
- b631728: An expired connector account is no longer invisible. When a refresh token is rejected and a connection moves to `needs_reauth`, the turn that hit it posts one inbox notice to the person who started that turn ("Gmail needs reconnecting", naming the account), deduplicated per connection. The turn notice for unavailable connectors now lists the accounts that need reconnecting with the day they stopped working, and `capability_catalog_search` says the same in the item's setup text and a new `setup.reconnect` list. `capability_authorization_request` takes an optional `connectionId` (picked automatically when exactly one account can be reconnected) and posts a card that reconnects that same account, instead of a fresh Connect card that could not finish because the account was already connected. The web and native cards show "Reconnect <service>" and skip the ownership choice.
- fde0171: A React Native app no longer crashes when it returns to the foreground. The native environment shim called its `window` and `document` listeners with no event, so the `pageshow` handlers read `event.persisted` on `undefined` and threw. Every shimmed listener now receives a browser-shaped event (`type`, `target`, `currentTarget`, `timeStamp`, the usual no-op methods, `persisted: false` for `pageshow` and `pagehide`, `relatedTarget: null` for `focus` and `blur`); listener objects and `{ once: true }` work; a listener that throws is logged and the rest still run, instead of failing the app-state callback. The shimmed `document` also has `hasFocus()`. The `pageshow` handlers in `@opengeni/react` now tolerate a missing or partial event.
- c8c10a8: A run with nothing for the person now leaves no trace for them. When a turn's answer is exactly `NO_REPLY` (for example an automation run that found nothing to do), the chat is not marked unread, no inbox reply item opens and no phone notification is sent. The run stays in the session's history. Migration 1289 changes the event cursor, inbox and push triggers; the web and native read-acknowledgement predicate follows the same rule.

  A finished turn's phone notification now carries its answer, the same text the chat shows, instead of "The agent replied."; a turn with no answer sends none. Events that arrive close together already start one run, so they give one answer and one notification.

  Internal IDs hidden from displayed system text no longer leave broken text behind. An ID now goes with what only named it: its label ("Organisation: <id>"), or a parenthetical that held only it ("(run <id>)"), and the punctuation around it is tidied, so "Connected. Organisation: <id>." reads "Connected." This applies to update summaries and to what an automation run's event says, on web and native.

- 42c5ebd: A running startup step in the chat timeline now says how long it has been running, updated every second in its title the way the turn header does ("Preparing runtime and model request · 1m 21s"), and a running environment setup step names the environment ("Setting up cloudgeni"). Before, a long environment setup showed only "Setting up sandbox environment" with no time, so a slow setup looked stuck. Startup phase items carry a new optional `subject`, the environment name from `rig.setup.*` events. Settled steps keep their final duration.
- 7f3617d: Selected text is clearly visible in dark and light themes. A new `--og-color-text-selection` token (a translucent blue) now drives the page selection, text fields (including the shared `Input` and `CopyField`, which had their own low-contrast selection colours), the code editor and the terminal. They used to take a translucent mix of the neutral grey accent, which in dark mode looked like one more grey surface. Hosts that want a branded selection colour override the new token; the selection no longer follows `--og-color-accent`. In the native composer, Android uses the token for the highlight, which was previously the opaque grey accent and left the selected text hard to read, while the caret and handles stay on the accent. On iOS the composer now uses the app's tint (system blue by default) instead of the grey accent.
- Updated dependencies [9bb1b56]
- Updated dependencies [d66e22b]
- Updated dependencies [7e92bda]
- Updated dependencies [71395d6]
- Updated dependencies [88de211]
- Updated dependencies [5dabaa2]
- Updated dependencies [80ff42d]
- Updated dependencies [5962929]
- Updated dependencies [d8e2bbc]
- Updated dependencies [276001c]
- Updated dependencies [52e1ed5]
- Updated dependencies [0e8b3b2]
- Updated dependencies [90b961f]
- Updated dependencies [f12070a]
- Updated dependencies [56801f4]
- Updated dependencies [f987b58]
- Updated dependencies [a505ce8]
- Updated dependencies [532751d]
- Updated dependencies [fff4a9f]
- Updated dependencies [840a780]
- Updated dependencies [9d52126]
- Updated dependencies [2a02889]
- Updated dependencies [06606ef]
- Updated dependencies [888aaf5]
- Updated dependencies [b631728]
- Updated dependencies [b05587f]
- Updated dependencies [3345899]
- Updated dependencies [9788ab8]
- Updated dependencies [11550b6]
- Updated dependencies [7e28f18]
- Updated dependencies [d96bc4d]
- Updated dependencies [7850181]
- Updated dependencies [6c3fcf3]
- Updated dependencies [fde0171]
- Updated dependencies [650e54a]
- Updated dependencies [7ab60df]
- Updated dependencies [e10e748]
- Updated dependencies [1b8dc89]
- Updated dependencies [7d86f8b]
- Updated dependencies [3f64150]
- Updated dependencies [f65d130]
- Updated dependencies [486e0bf]
- Updated dependencies [c8c10a8]
- Updated dependencies [cd349e6]
- Updated dependencies [ba482ea]
- Updated dependencies [6abf872]
- Updated dependencies [b1b8f58]
- Updated dependencies [6d81049]
- Updated dependencies [42c5ebd]
- Updated dependencies [1010518]
- Updated dependencies [5b15f1a]
- Updated dependencies [57748cf]
- Updated dependencies [04d36ce]
- Updated dependencies [3b81d9b]
- Updated dependencies [d355388]
- Updated dependencies [d8e2bbc]
- Updated dependencies [c82cbca]
- Updated dependencies [7f3617d]
- Updated dependencies [b9523c1]
- Updated dependencies [cf9358a]
- Updated dependencies [60a67e6]
  - @opengeni/contracts@6.11.0
  - @opengeni/sdk@6.11.0
  - @opengeni/react@6.11.0

## 6.10.0

### Patch Changes

- Updated dependencies [c9e5547]
- Updated dependencies [1fd358c]
- Updated dependencies [d4bc733]
- Updated dependencies [ed08f55]
- Updated dependencies [b032ab0]
- Updated dependencies [a143aaf]
- Updated dependencies [fb37d99]
- Updated dependencies [4fc9529]
- Updated dependencies [dfe42f6]
- Updated dependencies [f619179]
- Updated dependencies [15763a2]
- Updated dependencies [b089060]
- Updated dependencies [6674146]
- Updated dependencies [116acad]
- Updated dependencies [e551a50]
- Updated dependencies [f45ab2f]
- Updated dependencies [9cf9b58]
- Updated dependencies [d717b72]
  - @opengeni/contracts@6.10.0
  - @opengeni/sdk@6.10.0
  - @opengeni/react@6.10.0

## 6.9.0

### Patch Changes

- 54bf495: A paused chat no longer says it is working. Its turn row reads "Paused" with the clock stopped where the pause began, and switches back to working on Resume; paused time is not counted as work. This covers a chat's own Pause, a parent's and the workspace's. Sidebar rows mark paused work with a pause icon instead of the spinner, including a parent whose workers are paused, through the new `treeStats.pausedWorkDescendants` count. A sub-chat's descendant counts now also respect its ancestors' pauses. `MessageTimeline` in both `@opengeni/react` and `@opengeni/react-native` takes the live pause through its new `pause` prop (`timelineLivePause(session.effectiveControl)`); custom timelines can use `useTimelinePauses`.
- Updated dependencies [331bc5e]
- Updated dependencies [f1c6437]
- Updated dependencies [8572155]
- Updated dependencies [54bf495]
  - @opengeni/react@6.9.0
  - @opengeni/sdk@6.9.0
  - @opengeni/contracts@6.9.0

## 6.8.0

### Patch Changes

- Updated dependencies [58b04d1]
- Updated dependencies [fbb70bc]
- Updated dependencies [feaecf8]
- Updated dependencies [b393cac]
  - @opengeni/contracts@6.8.0
  - @opengeni/react@6.8.0
  - @opengeni/sdk@6.8.0

## 6.7.0

### Patch Changes

- cf35731: Only the owner of a personal (Only me) login can approve an action that runs on it. An approval runs on the accounts its message froze, so before this any member, workspace API key or Slack click by someone else could make an action happen as another person. The owner's personal API key and `asUser` tokens count as the owner. Approving such an action as anyone else now answers 403 with `details.code: "APPROVAL_REQUIRES_ACCOUNT_OWNER"` and a message naming who can approve (the SDK adds `isApprovalRequiresAccountOwnerError` and `APPROVAL_REQUIRES_ACCOUNT_OWNER_CODE`); declining stays open to anyone who can control the chat, and actions on workspace logins keep their ordinary rules. A tool review adds the optional `approvedBy` ("you" or "account_owner") and `accountOwnerLabel` fields, and the review card says who can approve, or tells the owner in a shared chat that the decision is theirs. Slack cards for anyone else offer only Decline, and the desktop and mobile apps show or route a refused approval instead of failing.
- Updated dependencies [c08233e]
- Updated dependencies [cb37e4d]
- Updated dependencies [0d04cf4]
- Updated dependencies [57237db]
- Updated dependencies [cf35731]
- Updated dependencies [4a7da4c]
  - @opengeni/contracts@6.7.0
  - @opengeni/sdk@6.7.0
  - @opengeni/react@6.7.0

## 6.6.0

### Patch Changes

- Updated dependencies [62198d1]
- Updated dependencies [fb49abf]
- Updated dependencies [2c76a2a]
- Updated dependencies [45f7296]
- Updated dependencies [80eb21d]
- Updated dependencies [09bc485]
- Updated dependencies [2e72a00]
- Updated dependencies [029497c]
- Updated dependencies [77bd008]
- Updated dependencies [1650d7c]
- Updated dependencies [4930632]
- Updated dependencies [3cb05f9]
  - @opengeni/react@6.6.0
  - @opengeni/sdk@6.6.0
  - @opengeni/contracts@6.6.0

## 6.5.1

### Patch Changes

- d5ce7de: Transcribing a meeting again also writes its notes again when nobody has touched them. Before, the built-in summary only ever wrote a meeting's first notes, so after a re-run the notes still described the transcript the re-run replaced, for example claiming one speaker after the new transcript found two. Now a re-run starts the built-in summary when the notes were last saved by an earlier summary chat of the same meeting in which every turn was the service's; `meetingSummaryCandidate` returns their revision as `replacesRevision`, and `meetingSummaryPrompt` takes it, telling the chat to save over exactly that revision and to keep anyone else's notes. Notes a person edited, an automation wrote, or someone talked to the notes chat about are never replaced. A first summary's message is unchanged. The Transcribe again description says so, under new message keys (`meetings.detailPage.makesANewTranscriptNotesToo`, `native.meetings.meetingView.aNewTranscriptAndNotesToo`) so hosts translate it again.
- Updated dependencies [485069a]
- Updated dependencies [8fb2596]
- Updated dependencies [7de2adf]
- Updated dependencies [f1998df]
- Updated dependencies [52403f0]
- Updated dependencies [a8273ce]
- Updated dependencies [3f9ef93]
- Updated dependencies [ebfd447]
- Updated dependencies [7a9c492]
- Updated dependencies [468e8c3]
- Updated dependencies [d5ce7de]
- Updated dependencies [e4484f1]
- Updated dependencies [7f3d037]
- Updated dependencies [f4f82c0]
- Updated dependencies [317fb4d]
- Updated dependencies [033cd63]
- Updated dependencies [05ce0d6]
- Updated dependencies [b18bd6c]
- Updated dependencies [83ccc2b]
- Updated dependencies [da9b7e5]
- Updated dependencies [0f7f559]
- Updated dependencies [0f7f559]
- Updated dependencies [de8fc61]
- Updated dependencies [dd7759c]
- Updated dependencies [70c726c]
- Updated dependencies [9d08d81]
- Updated dependencies [4682263]
- Updated dependencies [c77bf12]
- Updated dependencies [6826a21]
- Updated dependencies [cf6c808]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [abb4af1]
- Updated dependencies [c17e9a6]
- Updated dependencies [b4eeaf6]
- Updated dependencies [86e35f1]
- Updated dependencies [0f7f559]
  - @opengeni/react@6.5.0
  - @opengeni/contracts@6.5.0
  - @opengeni/sdk@6.5.0

## 6.4.0

### Minor Changes

- b4e780e: Meetings from audio recorded elsewhere, such as a phone call recorded with the phone's own record button or a voice memo. Share it to the app, or pick it with the phone Meetings list's new Import a recording button, and it becomes a meeting with a transcript and notes. It is saved on the phone first and uploaded in the background.

  - `useRecorder().importAudio(...)` (React) makes a meeting from a file.
  - `@opengeni/react-native/meetings` adds `useSharedAudioImport`, `sharedAudioRedirect` for expo-router's `+native-intent`, `importAudioFile`, and the config plugin option `audioImport: true`. With that option, iOS accepts audio documents and Android shows the app under "Open with" for audio.
  - `uploadRecordingAudio` reads an M4A file's length and recording date from its header when they aren't given (`audioFileDurationMilliseconds`, `audioFileCreatedAt`), and its recording now ends after the audio's length rather than when the upload started.

### Patch Changes

- c698d85: A phone meeting keeps recording with the screen locked. While the app was in the background, the recording screens still redrew several times a second (the level meter ran on the JavaScript thread and every clock, level and live-transcript change re-rendered the screens), which used enough CPU that iOS ended the app and the recording with it. Now the level meter is scaled on the native side and stops in the background, and `MeetingRecorderProvider` tells the screens nothing while the app is in the background; they get the latest state when it is back in front. Capture and upload are unchanged.
- bf3cf84: Live transcripts on a model the deployment pays for now cost credits while credit billing is active: the payer is admitted before the live secret is minted (402 without credits, 403 `policy_blocked` when credits are turned off or the payer can't be identified), and each save charges the track's audio from its charged mark (`recording_tracks.live_charged_milliseconds`, migration 1131) to its streamed total at the model's voice price. The charge's usage receipt is recorded and the mark moved in the save's own transaction, so overlapping saves and retries charge each range once and a failed receipt fails the save for the recorder to retry; the debit follows the commit, and a failed one is applied from its receipt when the meeting is finalized or by the next voice admission. The duration is the recorder's report, recorded with basis `client_reported_duration`. The SDK reports a track's streamed total about every minute while streaming (silence too), on pause and resume, and before asking for another session; a track charged in credits gets no more live sessions once the time between those reports (counted for the track only up to a report of more audio, at most that audio plus a minute and 3 minutes each, so pauses never count) runs more than 10 minutes plus a quarter ahead of what it reported, once 4 sessions went unreported, or after 20 sessions plus one per 5 minutes reported (at most 100), or when the new session's hour would take the person's time no reported audio accounts for (pauses, unreported sessions, and time beyond the audio reported, without the track's minute of slack, so a trickle of audio doesn't cover it) in the last 24 hours in that workspace past 4 hours plus six times the live audio charged in credits (`LIVE_UNBACKED_PER_CHARGED`, so meetings of about 9 minutes or longer never use the day up and free provider time stays at most 4 hours plus six times what was paid), counted only within an hour of each session's start since a provider session runs at most an hour, with each session's whole hour counted up front and swapped at each report for what it actually left unaccounted plus what it could still run (so an abandoned session costs its hour, and one the provider never started gives it back), and stored per person and hour for tracks charged in credits only (`recording_live_unbacked_hours`, migration 1131; every API key of a workspace shares one bound, as keys record no person, while personal keys and delegated sessions count as their person; session requests of one bound, and saves on a session a previous release started, are serialized by an advisory lock, so a burst can't run over it; a session's time stays in the hour it began in, and hour rows are locked oldest first so concurrent requests can't deadlock) (409 `live_grant_limit` / `live_streamed_behind`); an honest recorder isn't refused for silence, long pauses, or quick pause and resume cycles (only a day with more pauses shorter than a session than the bound allows, or many live meetings under about 9 minutes, loses the live preview), the SDK asks for no new live session while paused, and the React Native recorder now reports its pauses, resumes and interruptions to the live transcript. `live.costUsd` stays the list price of everything streamed, and usage allowances that price unbilled use count only audio not charged in credits (`live_charged_cost_usd_micros`, and a same-signature `count_unbilled_model_allowance_debit()`), so charged audio never counts twice, also after a switch to an uncharged model (audio saved through a previous-release pod during the rollout is the exception, documented). Live-transcript refusals have their own wording. A live model with no credit price isn't served then (503 `model_unavailable`, `retryable: false`). The deployment's Azure Speech account without a voice input MAI price (OPENGENI_VOICE_INPUT_MAI_PRICING_JSON) doesn't transcribe meetings while credits are billed: the default and automatic choice move to a model that can run (a priced deployment model, a subscription or the workspace's key), `GET …/recording-models` lists it `available: false` with `unavailableReason: "unpriced"`, and a meeting that names it fails with `model_unavailable`, which the app explains and offers another model for. Credit admission's own policy refusal (credits off, unidentified payer) is now a 403 `policy_blocked` on meeting transcripts too, not a 500. The SDK's live transcriber treats 402, 429 and any `retryable: false` refusal as final instead of reconnecting all meeting, and retries its last save when recording stops. Legacy billing accounts (OPENGENI_BILLING_LEGACY_ACCOUNT_IDS, CloudGeni) keep today's behaviour: no admission, no charge, no price shown on live-only models, and unpriced models still served.
- 3c16116: Deciding several parallel tool approvals now just works. A decision for an approval that is still undecided is accepted while the turn resumes from a sibling decision, instead of failing with "no unhandled approval is pending". One resume applies every decision made before it, so each decision no longer restarts the turn and asks the rest again, and an already decided approval is never asked again. Deciding the same approval twice is accepted once, and a real conflict says why: already approved or declined, already finished, or the turn ended. The chat, the sub-session card, the phone app and the embedded chat keep the undecided approvals up and decidable while the turn resumes. `approvalsDecidable(status)` is exported from `@opengeni/react` and `@opengeni/react/session`.
- Updated dependencies [1f918a4]
- Updated dependencies [106652b]
- Updated dependencies [75d3c08]
- Updated dependencies [de928fa]
- Updated dependencies [92f419c]
- Updated dependencies [000c023]
- Updated dependencies [1e0a7ed]
- Updated dependencies [641fd9e]
- Updated dependencies [bc5c6d5]
- Updated dependencies [e132b96]
- Updated dependencies [9416f77]
- Updated dependencies [b4e780e]
- Updated dependencies [952d1d9]
- Updated dependencies [61107a3]
- Updated dependencies [06adef4]
- Updated dependencies [ace882b]
- Updated dependencies [dcb2352]
- Updated dependencies [894121c]
- Updated dependencies [73f01eb]
- Updated dependencies [f3e6835]
- Updated dependencies [0b19c29]
- Updated dependencies [b098518]
- Updated dependencies [a853c7a]
- Updated dependencies [a7b05f9]
- Updated dependencies [a99a7d6]
- Updated dependencies [c2f978b]
- Updated dependencies [c59d7f8]
- Updated dependencies [237329e]
- Updated dependencies [bf3cf84]
- Updated dependencies [3c16116]
- Updated dependencies [d784716]
- Updated dependencies [d55f740]
- Updated dependencies [4a48589]
- Updated dependencies [cdb9d27]
- Updated dependencies [0d409a7]
- Updated dependencies [1e98c19]
- Updated dependencies [cfce969]
- Updated dependencies [df44bd8]
- Updated dependencies [cf9415d]
- Updated dependencies [4bd54f1]
- Updated dependencies [3b9a997]
- Updated dependencies [1efa378]
- Updated dependencies [237329e]
- Updated dependencies [af8a173]
- Updated dependencies [184b5d7]
- Updated dependencies [aaf1758]
- Updated dependencies [c825e31]
  - @opengeni/contracts@6.4.0
  - @opengeni/react@6.4.0
  - @opengeni/sdk@6.4.0

## 6.3.1

### Minor Changes

- d91058a: Agents can call a person. The new `call_user` tool rings the person's phones with the system's incoming-call screen (CallKit on iOS, through a PushKit VoIP push) when something cannot wait, waits up to 40 seconds while it rings, and returns `answered`, `declined`, `missed` or `cancelled`. Answering opens the chat's voice call, which starts by saying why the agent called. Nothing rings until the person turns on "Let agents call this iPhone" on that phone (native push rule `call`); "Teammates' agents too" (`call_members`) lets agents of other workspace members call them. One call rings a person at a time, a chat calls at most three times an hour, and after a decline it cannot call again for 15 minutes. A missed call leaves a "Missed call" notification. New: `session.agentCall.ringing` and `session.agentCall.settled` events (also subscribable by workspace webhooks, so a product can ring its own app with its own push credentials), `GET /v1/workspaces/:workspaceId/agent-calls/:callId` with `/answer` and `/decline`, the SDK's `getAgentCall`, `answerAgentCall` and `declineAgentCall`, the native push device's `voipToken`, and in `@opengeni/react-native` `useIncomingAgentCalls` and `useNativeVoipToken`.
- c35704f: Meetings name themselves. Nobody has to type a name: a meeting started without one is named after the event on its owner's connected Google or Outlook calendar at the time it started, or else, once its notes are written, from what was said (the built-in summary passes a short name to `meeting_notes_save` as the new `title`). A name someone types, at start or by renaming, always wins and is never replaced. Recordings carry `titleSource` (`person`, `calendar`, `conversation`, `app` or `default`; migration 1132 adds it, and existing recordings are `person`), and create requests may pass `titleSource: "app"` for a title the app only guessed, such as the desktop app's "Zoom meeting". The web and phone recorders no longer send a made-up date name, the recorder shows the calendar name once the server has it (`serverTitle` in the upload status), and the meeting page shows the new name when the notes arrive. Private, declined, cancelled and all-day events are never used, and the calendar lookup never holds up capture.

### Patch Changes

- Updated dependencies [d5db2de]
- Updated dependencies [d91058a]
- Updated dependencies [b5c112c]
- Updated dependencies [32bc3e9]
- Updated dependencies [923c161]
- Updated dependencies [ced76d5]
- Updated dependencies [40b79c9]
- Updated dependencies [3972ff6]
- Updated dependencies [d872b12]
- Updated dependencies [d010825]
- Updated dependencies [c35704f]
- Updated dependencies [b9d38df]
- Updated dependencies [c0b945b]
- Updated dependencies [d39663d]
- Updated dependencies [008d073]
- Updated dependencies [d0295f8]
- Updated dependencies [e8b24d1]
- Updated dependencies [99159e9]
- Updated dependencies [f4ad926]
- Updated dependencies [e53c5ad]
- Updated dependencies [d3f93eb]
- Updated dependencies [a550481]
- Updated dependencies [af8fb16]
- Updated dependencies [375ea76]
- Updated dependencies [139a2be]
- Updated dependencies [21390fc]
- Updated dependencies [1afdda0]
  - @opengeni/sdk@6.3.0
  - @opengeni/contracts@6.3.0
  - @opengeni/react@6.3.0

## 6.2.1

### Patch Changes

- Updated dependencies [cbfd911]
- Updated dependencies [7c94b6e]
- Updated dependencies [7af3643]
  - @opengeni/contracts@6.2.0
  - @opengeni/sdk@6.2.0
  - @opengeni/react@6.2.0

## 6.1.1

### Patch Changes

- d60e6ec: Command steps in a chat's activity read as what they did in plain words ("Downloaded email-review.json", "Read report.md", "Ran make_chart.py", or the tool an `ogtool call` ran, such as "Search messages") instead of the raw `$ command`. The full command stays one click away, at the top of the step's output. Signed and token-bearing links (storage signatures such as `sig=` or `X-Amz-Signature=`, and `token=`-style parameters) never show their query as text, in commands, command output or tool payloads. Credentials are hidden too: well-known token formats, `Authorization` and `Cookie` headers (including `[name, value]` header pairs), `.netrc` passwords, password flags such as `mysql -p…`, `sshpass -p` and `docker login -p`, and values under secret-looking names. Command fields are read as commands, while output and prose are read as text, so code (calls, member access, constants) and ordinary words stay visible, and saved secret references stay intact. `@opengeni/react/timeline-model` exports `commandStepTitle`, `redactSignedUrls`, `redactPayload` and the `CredentialContext` type, and the English catalog gains the `timeline.commandStep.*` keys. Plain tool details are unchanged.
- Updated dependencies [0422c7b]
- Updated dependencies [9f02c05]
- Updated dependencies [d60e6ec]
- Updated dependencies [6573dc7]
- Updated dependencies [9cf4bc0]
  - @opengeni/contracts@6.1.0
  - @opengeni/sdk@6.1.0
  - @opengeni/react@6.1.0

## 6.0.2

### Minor Changes

- 1271da5: Cancel throws a dictation away. Cancel, Escape and the phone's cancel now delete the dictation under way, while it records or while it is being transcribed, so no composer offers it again. Before, speech longer than a few seconds was kept and the composer offered it later. A dictation an earlier page left only stops being retried when cancelled, and dictations that fail are still kept and offered as before.

  The desktop app keeps a cancelled dictation's speech in Recent dictations, marked "Cancelled, not transcribed", to play or transcribe again there; the retry shortcut transcribes it and types it. `useVoiceInput` gives `onAudio` the cancelled copy with `cancelled: true`, the `cancelled` desktop dictation report carries its `audio`, and history entries have `cancelled: true` until they are transcribed again.

  `useVoiceInput` has a new `setAside()` for interruptions other than the person's Cancel, such as live voice taking over or another chat opening: capture stops and the speech stays saved to insert later, as `cancel()` did before. The composer's cancel button reads "Discard dictation".

- 7b98d86: Agents can offer options as an interactive answer. An `opengeni-ui` fence holds one JSON object with the options, the fields to compare, an optional chart field and whether the person may pick; the conversation draws it as cards, a sortable table (web) and a bar chart, with filter chips, the best value per field marked, and a pick bar that sends the choice as the person's next message. The answer grows in place while it streams and stays read only in ended sessions. `InteractiveAnswer`, `InteractiveAnswerProvider` and `browserInteractiveAnswerStore` are exported from `@opengeni/react`, the renderer-neutral model from `@opengeni/react/interactive-answer-model`, and `NativeSessionScreen` accepts an `answerStore`. The bundled `visualize` Skill describes the fence.
- cebc433: Question cards offer "Let the agent decide". On every ordinary question (never a secret, a Skill review or a secret approval; tool approvals stay human-only) one secondary action replaces Skip and settles the request as `{ outcome: "skipped", agentDecides: true }`, accepted even when the request does not allow an ordinary skip. The agent's tool result carries a note to make its own best choice and say in one sentence what it chose, and the settled card reads "You let the agent decide". On a sub-session's question shown in a parent chat, the action instead sends the parent's own agent a message naming the exact request; the card says "Your agent is deciding" and stays answerable, and the message shows what the agent decided once the sub-session's request settles. `HumanInputForm` takes `onLetAgentDecide` and `agentDeciding`, `HumanInputSurface` forwards them, and `humanInputAgentMayDecide` tells which requests qualify.

  A sub-session's blocking question now also wakes a parent whose goal is completed (the goal is not reopened), so the parent agent can answer it before the person has to. Before, such a parent kept the notice unread and the person was the only one asked. Agents are told to answer a child's question from their task context before the person has to, and to do the agent work it asks for (such as starting a reviewer) and then answer. The `request_human_input` description tells a sub-session to message its parent agent, rather than ask the person, when what it needs is agent work.

- 449bcae: An MCP server can now ask the person a question in the middle of a tool call (MCP form elicitation, revision 2026-07-28, multi round-trip): a confirmation or a form to fill in. Model calls to third-party MCP servers declare that they can answer forms (form mode only; URL mode is not offered, and a server that asks for a page anyway ends the call with an error result). When the server answers `input_required`, the call pauses as an approval of the same call, the person answers in the approval card (possibly hours later, including in unattended runs), and the call is retried with the answer and the server's byte-exact `requestState`. Declining is sent to the server too (`action: "decline"`), so it can release what it was holding and finish the call its own way; the model then sees the server's result followed by a short note that the person declined. The model never sees the question or the answers. `session.requiresAction` approvals carry a new `elicitation` field (`{ server, round, requests }`); `user.approvalDecision` takes `content` and `elicitationRound`. Approving an approval with `elicitation` requires `elicitationRound` to be the current question's round, and the API checks `content` against the server's form (422 with the reason otherwise), so a stale card or a surface that never showed the question cannot answer a newer one. The question shows on every approval surface: the session card (web and native), the inbox (the question as the title; Allow for a short confirmation, Answer for a form), phone push ("<server> asks: …", opening the app, with no lock-screen actions) and private Slack cards (Allow for a confirmation, a link to answer a form in Opengeni). Connector action records gain `input_round`, so a tool with an Ask policy or saved rule can be asked more than once and answered in a later worker attempt. New exports: the `McpElicitation*` schemas, `MCP_ELICITATION_MAX_ROUNDS` and helpers in `@opengeni/contracts` (also at `@opengeni/contracts/mcp-elicitation`), and their types including `McpElicitationAnswer` in `@opengeni/sdk`; `InboxItem.serverQuestion` (`{ server, kind, round }`); `sendApprovalDecision` accepts `content` and `elicitationRound`; React `ApprovalSurface` renders the question and passes `{ content, elicitationRound }` to `onApprove` as its second argument, and `McpElicitationRequest` is exported from `@opengeni/react/session-ui`; React Native `ApprovalStrip`'s `onDecide` receives the same answer as its third argument; `@opengeni/testing/mcp-elicitation-server` is a fake server for client tests. See `docs/mcp-elicitation.md`.
- d215541: The phone meeting screen can now teach Opengeni your voice, as the web page does. Naming a speaker offers "It's me", and naming yourself asks once whether to remember your voice so later meetings suggest your name. A name suggested from a voice shows as Suggested and is confirmed or turned down from its speaker (with Undo), and a named person's voice is remembered or forgotten from their speaker. Someone outside the workspace is remembered only after confirming they agreed. A new name typed on the phone now joins the people directory, as on the web, so their voice can be remembered too. `useMeetingView` gains `viewer` and `voiceRecognition` options for this, and `recordings` to use a recordings client of the host's own.
- ce001ee: Agents can mark one option of a question as recommended, ask a yes/no question whose two buttons use their own words (`confirm: true` with two options, the action first), and attach a short preview to each option, such as the exact text a choice would send. The web and phone question cards show a "Recommended" badge, the two decision buttons and the previews.
- 71bcf11: A saved message that was sent for one of the person's machines no longer leaves the chat at a dead end after the chat moves to another of their machines. The chat now names the machine the message was sent for, offers "Run it on …" (move back, then one recheck), and explains how to send it again on the current machine instead of offering a recheck that can't pass. `SessionMachineAccess` gains `queuedTurnNotApprovedHere` and `queuedTurnApprovedMachines` (machine names only for the message's sender), and `@opengeni/react/session` exports the shared model. The generic "not approved for this chat" wording no longer tells the owner to ask the owner.

### Patch Changes

- 73d6402: A question card with one question now says "Send answer" instead of "Send answers", on the web and on the phone. `HumanInputFormMessages` gains an optional `submitOne` label for that case. A host that sets its own `submit` label keeps it for single questions too unless it also sets `submitOne`.
- 9d2f49f: Follow-ups to "Let the agent decide":

  - `HumanInputFormMessages.letAgentDecide` and `agentDeciding` are optional. A host's complete message set written before they existed type-checks again, and the card uses the default copy for any key the host leaves unset.
  - The chat record of a hand-off stops reading the sub-session's question once it is settled.
  - The record's words, and the text of the hand-off message, come from the host's messages (`humanInputDelegation.message`, `humanInputDelegation.messageWithMore`, `messageTimeline.agentDecided`, `messageTimeline.agentDecidedSummary`, `messageTimeline.answeredSummary`).
  - A hand-off another member sent no longer reads "You let the agent decide". It reads "Let the agent decide" under that member's name.
  - A hand-off that fails to send shows the API's own message on the card (for example "The service is updating. Try again in a moment."). It no longer shows the generic "The request could not be completed."

- 66d1e08: Approvals waiting in the inbox and in phone and desktop notifications now say what the action does and where it runs ("Move 3 messages to Trash", Gmail) instead of the raw tool name ("batch_modify_messages"). A pending approval's `display.title` is set to the same title its review card shows, an inbox approval's `body` names the integration (and the account when there are several), and the push reads "Needs your approval: … (Gmail)". The inbox shows that integration in the row's details line instead of a code chip.
- 7400009: Opening a chat no longer loads MathJax up front. The built timeline imported it as the module loaded, which crashed release builds whose global `document` is partial; MathJax now loads only when a message first shows math.
- 4b0dd0b: Approval cards for long HTML emails now list every link target the reader doesn't show in full, however long the message is: a "Links:" line leads the preview, and past its limit it says "Details lists every link": the message's Details now lead with every link target, one per row. Link addresses decode exactly as a browser does (every named reference, numeric references without a semicolon), a form's submit destination counts as a link, and paragraph and line breaks read as breaks. Operation titles: Stripe-style ids such as `PostChargesChargeCapture` read "Capture charge", and `users.user.sendMail` reads "Send an email".

  The integration Connect card keeps every line true: when it can no longer see the sign-in window while waiting (closed, or cut off by the provider's page, as Google's sign-in pages do) it keeps waiting and says "Finish signing in to {name}. If you closed the sign-in window, open it again." with an Open sign-in window button, the "You can close the sign-in window." reminder goes once the window closes, and keyboard focus stays on the card after connecting. The code step reads in order (code, a button-styled "Open the sign-in page", then what to do there) on web and phone, and "Waiting for authorization" now reads "Waiting for you to sign in".

- a227067: A phone approval card now shows each field in full, as the web card does, so a person can read the whole message before approving. Only a value the server cut short keeps a 6-line clamp, with all of it under Details. When the review body is taller than its window, its scroll bar flashes once on iOS and stays visible on Android.
- fd80817: A person's message no longer waits behind a turn parked on a subscription usage limit (or an account that needs reconnecting). Sending a message now replaces the parked turn and starts right away on the model it was sent with, the same way a message replaces a pending decision. A paused chat, a chat held by used-up Opengeni allowance or credits, a queued-prompt edit, and agent or machine input keep ordinary queueing. `@opengeni/react` adds `promptSendDestination`, which web, embedded and native composers use to show such a message in the chat instead of the queue; the console keeps Pause available while a turn is parked.
- Updated dependencies [e1ebd25]
- Updated dependencies [83ed5c0]
- Updated dependencies [44ba53b]
- Updated dependencies [d4fd76d]
- Updated dependencies [20f51f3]
- Updated dependencies [f385091]
- Updated dependencies [7a5395e]
- Updated dependencies [d8a1b83]
- Updated dependencies [aa6b340]
- Updated dependencies [f2e1953]
- Updated dependencies [d96e0c9]
- Updated dependencies [f0fe215]
- Updated dependencies [12b773f]
- Updated dependencies [7f627c9]
- Updated dependencies [a4d583d]
- Updated dependencies [f0708a1]
- Updated dependencies [1271da5]
- Updated dependencies [3fc010b]
- Updated dependencies [e8bc121]
- Updated dependencies [ecc876a]
- Updated dependencies [f6c6c0f]
- Updated dependencies [dfc7190]
- Updated dependencies [9d2eca5]
- Updated dependencies [09972b5]
- Updated dependencies [73d6402]
- Updated dependencies [a6004c8]
- Updated dependencies [7b98d86]
- Updated dependencies [9d2f49f]
- Updated dependencies [cebc433]
- Updated dependencies [0ba40f0]
- Updated dependencies [5c0e0cc]
- Updated dependencies [449bcae]
- Updated dependencies [37538aa]
- Updated dependencies [bd7200d]
- Updated dependencies [1b856da]
- Updated dependencies [c6ba725]
- Updated dependencies [5a3ed41]
- Updated dependencies [a02dca4]
- Updated dependencies [a1a060b]
- Updated dependencies [60c6c56]
- Updated dependencies [177de8d]
- Updated dependencies [a2d28b5]
- Updated dependencies [d166d88]
- Updated dependencies [047bf8c]
- Updated dependencies [d215541]
- Updated dependencies [66d1e08]
- Updated dependencies [6c5a6b5]
- Updated dependencies [36c1fea]
- Updated dependencies [accee33]
- Updated dependencies [399757b]
- Updated dependencies [21856c5]
- Updated dependencies [4b0dd0b]
- Updated dependencies [ce001ee]
- Updated dependencies [3c0113c]
- Updated dependencies [71bcf11]
- Updated dependencies [942fcc1]
- Updated dependencies [fb41dfd]
- Updated dependencies [31e07a6]
- Updated dependencies [fd80817]
- Updated dependencies [a744c56]
- Updated dependencies [717284e]
- Updated dependencies [a895f0b]
- Updated dependencies [ad1dc82]
- Updated dependencies [4246602]
- Updated dependencies [b0f7062]
- Updated dependencies [579964c]
- Updated dependencies [670913f]
- Updated dependencies [3aaf6ed]
- Updated dependencies [0f77b2d]
- Updated dependencies [77f483f]
- Updated dependencies [2d026a5]
- Updated dependencies [a1e75dc]
- Updated dependencies [a84f101]
- Updated dependencies [b12e9db]
- Updated dependencies [5cab358]
- Updated dependencies [35387c2]
- Updated dependencies [af0437b]
- Updated dependencies [149a15c]
  - @opengeni/contracts@6.0.0
  - @opengeni/react@6.0.0
  - @opengeni/sdk@6.0.0

## 5.5.1

### Minor Changes

- e473f84: Products that embed meetings get the workspace's own choices without extra wiring, and a meetings-only phone app no longer gets call setup.

  - The recorder on `MeetingsListPage` (web) and `MeetingsList` (React Native) starts with the live transcript on when the workspace's `recordings.liveTranscript` setting says so. `GET /v1/workspaces/:workspaceId/recording-models` now returns `liveTranscript`, and `useRecordingModels` returns it too (undefined until the server answers, or from an older server). A host's own `liveTranscriptDefault` still wins; before, a host that passed none always started with it off, and a phone app had no way to follow the setting at all.
  - The Expo config plugin sets up calls only when asked: `["@opengeni/react-native", { "recording": true }]` now adds just the background recording setup, without the `voip` background mode, the `INStartCallIntent` activity or the generated Siri and Shortcuts intent. Add `call` to set up calls as well, or pass `"call": false` to leave them out of any entry. The plugin without options still sets up calls, as before.
  - On phones, "No sound is reaching the microphone" no longer appears during ordinary pauses. It now shows only when a recording has delivered digital silence since it started or resumed, which is what a muted, blocked or broken microphone delivers; a microphone that has picked up any sound is working, however long the pause.

### Patch Changes

- c866336: Connecting a computer that isn't connected yet is now an obvious action in the in-chat Connected Machine card. The card ends with an **Another computer** row whose **Connect** opens the connect flow, instead of a small link under everything else, and no listed machine gets the primary button just because it is the only one online. Screen control and the Chrome extension rows show only for the machine this chat runs on, so steps about a machine the person may not mean no longer compete with choosing or connecting the right one. Without a host connect callback, the embedded card's **Connect another computer** opens in place as a disclosure that says the steps happen on the other computer.

  On the web, the shared `ThisComputerCard` keeps **Connect another computer** as a secondary action beside a connected computer when the host supplied a connect path (`onConnect`, `downloads`, `openAppUrl` or `downloadUrl`). On the phone, `useNativeInChatConnect` accepts an optional `shareConversation` callback; with it, the computer offer explains that a computer connects from the computer itself and offers **Share link to this chat**.

- a4b57e6: In-chat connection requests now read the same to the person and to the agent, and the sign-in window ends cleanly in embedded chats. When the person in the chat can't connect the requested integration from the card (their access doesn't allow it), `capability_authorization_request` now tells the agent so, instead of the generic "posted for confirmation" message, so it no longer asks them to use a card that can't help them. Results for people who can connect are unchanged. The card and the server share one rule for this decision (`inChatCapabilitySetup` in contracts), and the server applies it to the same access the person's chat has: what their sign-in could do when they sent the turn's message, or their latest message in that chat for a turn the platform started for them, such as a wake-up, a child's result or a goal continuation (an embed token narrows it, and their own workspace counts without a membership). Without such a message it falls back to their membership (`readTurnSenderAccess` in db). The console's chat card uses the same rule, so it no longer offers Connect to a member the agent was told can't connect.

  In-chat connect cards also start sign-in with a new optional `finishInPopup: true` flag on `POST /v1/workspaces/:workspaceId/connect/attempts`. The provider's callback then lands on a small server page that closes the sign-in window (or tells the person they can close it) instead of loading a second copy of the host page in the popup. Without the flag the return URL behaves as before. Against an older server that rejects the unknown field, `ConnectController.begin` starts again without it, so sign-in keeps working and returns to the host page as before. Browser cards set it, because they sign in through a popup. Phone cards don't, because the system sign-in browser returns to the app.

  Reviewed catalog integrations no longer carry an "MCP server" label on their connection cards and dialogs, on the web and on the phone. They read as the service itself, with its name and provider. Servers someone added by hand, and registry entries nobody reviewed, keep the label (`showsMcpServerLabel` in `@opengeni/react/in-chat-connect-model`).

- Updated dependencies [fa7516a]
- Updated dependencies [23fb6ef]
- Updated dependencies [f23588a]
- Updated dependencies [1600e2d]
- Updated dependencies [c866336]
- Updated dependencies [e555018]
- Updated dependencies [22b129b]
- Updated dependencies [9180cf8]
- Updated dependencies [1908715]
- Updated dependencies [a4b57e6]
- Updated dependencies [133a221]
- Updated dependencies [729329e]
- Updated dependencies [2483f32]
- Updated dependencies [cc59c02]
- Updated dependencies [e473f84]
- Updated dependencies [4a86d4d]
- Updated dependencies [220c431]
- Updated dependencies [d569481]
- Updated dependencies [8382bdb]
- Updated dependencies [1cc657b]
- Updated dependencies [fbcc3cd]
- Updated dependencies [18c7cfa]
- Updated dependencies [52a0439]
- Updated dependencies [b1673ab]
- Updated dependencies [b56bf3f]
- Updated dependencies [031e173]
- Updated dependencies [81502bb]
- Updated dependencies [5ea8c5c]
- Updated dependencies [a56e1ea]
- Updated dependencies [9c8a5d5]
  - @opengeni/sdk@5.5.0
  - @opengeni/contracts@5.5.0
  - @opengeni/react@5.5.0

## 5.4.2

### Minor Changes

- 3a2f020: Chat messages now render math. Inline and display TeX written with `$…$`, `$$…$$`, `\(…\)` or `\[…\]` is typeset with KaTeX on the web and as SVG (MathJax's TeX font, no WebView) in the native timeline, instead of showing as source with its backslashes stripped. Single dollars follow Pandoc's rule, so prices such as `$5 and $10` stay text, and code spans and fenced code are never touched. The math renderer loads on the first message that contains math: KaTeX is a separate lazy chunk on the web, and the native MathJax engine is evaluated only on first use. Invalid TeX shows its source instead of breaking the message. The shared delimiter handling is exported as `@opengeni/react/markdown-math` (`prepareMathMarkdown`, `mayContainMath`).
- 0408d62: When an agent asks for a connection in chat, the phone app now shows the same connect card as the web chat instead of a dead-end "needs to be reconnected" note. OAuth opens the system sign-in browser and returns to the conversation; key-based setup uses the native secure field; the card follows the setup's saved state, and the agent continues once the connection is ready. A first connection no longer says "reconnect". The card choice, setup state and sign-in window handling now live in renderer-neutral modules that the web and native cards share (`@opengeni/react/in-chat-connect-model`). Native approvals show app actions as the readable confirmation card the web shows, a settled approval shows a check instead of a warning, and question cards render their Markdown, help text and option descriptions as on the web. React Native's `AbortController` gains the standard abort reason and `signal.throwIfAborted()` when the runtime lacks them, which the connect flow relies on.
- 6a280a7: New `@opengeni/react-native/meetings` entry, so an app can add meetings to its phone app with the same screens the Opengeni app uses. `MeetingRecorderProvider` holds one recorder above the screens (recording keeps going while the person moves around the app or locks the phone), `MeetingsList` is the meetings page with the recorder on top, and `useMeetingView` gives one meeting's transcript plus the actions for the host's own header menu. They read the client and workspace from `OpenGeniProvider`, take an `externalRef` to scope a list (and new recordings) to something in the host, and every label comes from the shared Opengeni catalog under `native.meetings.*`, so hosts translate them like the rest.
- 70623d6: Phone apps can walk people through starting a voice call with a spoken phrase of their own, such as "Hey Opengeni". iPhone (iOS 18 and later) runs a Siri request when the person says a phrase they taught it under Settings › Accessibility › Vocal Shortcuts; apps cannot create those phrases themselves. The new `WakePhraseGuide` shows the three steps, copies the Siri request that starts the app's call shortcut ("Talk to <name>" by default, so it must match one of the call plugin's phrases), and opens Settings. `wakePhraseSetupAvailable()` says whether the phone supports it. The Opengeni phone app offers it in Settings as Set up "Hey Opengeni". The guide's text uses new `native.realtime.wakePhrase.*` message keys.

### Patch Changes

- d30a243: The live transcript preview can stream to gpt-4o-transcribe and gpt-4o-mini-transcribe on OpenAI or Azure OpenAI, so a deployment that keeps audio in one region (for example Azure in the EU) can offer it. `OPENGENI_RECORDING_LIVE_TRANSCRIPTION` (`provider/model`) names the deployment's live model; with `OPENGENI_SPEECH_TO_TEXT_PINNED`, the preview goes only to the pinned provider or this model, while meetings and dictation stay on the pin. Live sessions use the new `openai.realtime` protocol: the grant carries a short-lived client secret (`token`) and a `webrtcUrl`. A browser recorder sends a copy of each track over WebRTC, muted while paused and after Stop; React Native streams PCM over a WebSocket signed in with a header. `createLiveTranscriber` takes `mediaTrack`, `RTCPeerConnection`, `fetch`, `now` and `webSocketHeaders`, and the transcriber has `setPaused`. Audio held while connecting is resampled when the session's rate differs. The Azure OpenAI voice input provider can sign in with the deployment's own Microsoft Entra identity when its endpoint or deployment is named for voice input and it has no key.
- 454ca0a: A transcript that failed because its model's provider has no key now names the model and that provider ("Scribe v2 needs ElevenLabs, which isn't connected…"), on the web and on phones, instead of saying that no transcription provider is connected. It suggests trying another model only when the deployment offers more than one, and for a provider the deployment itself pays for it points to whoever runs the deployment rather than to Organization settings. `transcriptErrorText` takes an optional third argument with the model's and provider's names, and optionally its `funding` and whether the deployment is `pinned`.
- 454ca0a: A meeting recording no longer stops when the person switches to another workspace. The recorder stays with the workspace the recording started in until it stops, then moves to the workspace shown. On the web and in the desktop app the recorder is also kept through a dropped connection or an update. After Stop, a recording made in another workspace opens in its own workspace. `MeetingRecorderProvider`'s `onOpenMeeting` now also receives the meeting's workspace ID. `useMeetingRecorder()` returns the recorder's `workspaceId` and `openMeeting`, and `createMeetingRecorderStore` takes an optional second argument that opens a meeting in its workspace. `MeetingRecorderProvider` takes an optional `scope`, such as the signed-in person's id, for a host that mounts it above sign-in: a new value ends a recording at once, and null means nobody is signed in, so nothing records and a desktop "Record" request is not kept for whoever signs in next. The console passes the signed-in person, so signing out or another person signing in ends a recording at once. `MeetingRecorderStore`'s new `workspaceId` and `openMeeting` members are optional, so stores made by hand still type-check.
- 627bcd6: Meetings started without a title show a local, readable title instead of the server's UTC stand-in. `meetingTitle` is exported from `@opengeni/react/recordings`.
- 2a29ac1: Meetings say less, more plainly. Explanations of how things work inside (versions, model words, where audio is kept, "pieces of audio") are gone; each state says the one thing that matters and what to do. While recording in the desktop app the panel just says what it records, and an unnamed meeting started on the web is named after when it starts ("Meeting, Oct 26, 12:15") instead of getting the server's "Recording 2026-10-26 11:15 UTC".

  Form dialogs, confirm dialogs and detail sheets read their default Cancel, Close, Loading and Working… text from the host's messages (`formDialog.*`), so a translated product no longer shows them in English.

- a8b429e: Meeting model prices now show only where the workspace pays them. `GET /recording-models` returns `usdPerHour` for a model on the workspace's own key, and for a deployment's model only where its use is charged in credits; otherwise it is null. The recorder's live transcript switch, on web and phone, then says nothing about cost instead of "Uses extra transcription credit", so people whose deployment covers transcription no longer see a provider's list price.
- 26c3bc6: Meetings no longer say "Uploading" while a meeting is recorded or after Stop. Audio uploads while it records, so a meeting's page opened from Take notes now shows the recording's clock with Pause and Stop, and after Stop it reads Transcribing on the page and in the list. A paused recording reads Paused in the list, and the recorder's own line after Stop reads "Saving the rest of the audio." on web and phones. A meeting still being recorded elsewhere reads In progress; only a lost connection or a refused upload is called out. Adds `meetingHereStatus` to `@opengeni/react/recordings`; the list label for a recording in progress uses the new `meetings.recordings.inProgress` key instead of `meetings.recordings.uploading`, the recorder's `meetings.recorderPanel.uploadingCountPiecesOfAudio` and `finishingTheUpload` keys become `meetings.recorderPanel.savingTheRestOfTheAudio`, and the meeting page's unused `meetings.detailPage.uploading*` and `stillUploading` keys are removed. Hosts that translate the catalog should rename their `meetings.recordings.uploading` translation to `meetings.recordings.inProgress`, add `savingTheRestOfTheAudio` and drop the removed keys.
- 8a9e320: The meetings list and meeting screens from `@opengeni/react-native/meetings` now let iOS keep their content clear of the navigation bar, tab bar and home indicator (`contentInsetAdjustmentBehavior="automatic"`), so they also work under a translucent header. `bottomInset` is now only extra space, such as Android's bottom safe-area inset.
- de51e66: `MeetingsList` takes `onRefresh`, called when the person pulls the list, comes back to the screen or returns to the app, so a host's own state shown there (such as whether recording is on) refreshes with it.
- 9e0569f: `MeetingRecorderProvider` from `@opengeni/react-native/meetings` now runs its recorder beside the screens instead of around them. A new `storeScope` or workspace starts a fresh recorder without remounting everything below it, so an app can switch account or organization without a `key` that resets its navigation. The live snapshot only re-renders the components that read it, not the whole app several times a second while recording. `workspaceId` may be `null` while the app is still finding it.
- 6c11af5: Recording on Android 13 and later asks to post notifications right after the microphone is allowed, so the ongoing "Recording audio" notification shows, and the `recording` config plugin declares the permission. The notification and status bar now show a microphone instead of the app icon, which Android draws as a blank disc.
- Updated dependencies [931325b]
- Updated dependencies [d649005]
- Updated dependencies [5aa883b]
- Updated dependencies [4488c59]
- Updated dependencies [5a48fe7]
- Updated dependencies [3ee89da]
- Updated dependencies [f6298be]
- Updated dependencies [3a2f020]
- Updated dependencies [58d272f]
- Updated dependencies [768b175]
- Updated dependencies [801743c]
- Updated dependencies [cb5f4d7]
- Updated dependencies [01188c9]
- Updated dependencies [415c32b]
- Updated dependencies [995c16f]
- Updated dependencies [53e1fe5]
- Updated dependencies [ebf148a]
- Updated dependencies [d30a243]
- Updated dependencies [659f5a4]
- Updated dependencies [5b9feb9]
- Updated dependencies [454ca0a]
- Updated dependencies [de7087a]
- Updated dependencies [454ca0a]
- Updated dependencies [a2ae2ce]
- Updated dependencies [cb15454]
- Updated dependencies [627bcd6]
- Updated dependencies [a5a9336]
- Updated dependencies [0da62e3]
- Updated dependencies [2a29ac1]
- Updated dependencies [a8b429e]
- Updated dependencies [627bcd6]
- Updated dependencies [26c3bc6]
- Updated dependencies [4e83a4d]
- Updated dependencies [464f57b]
- Updated dependencies [57cfc37]
- Updated dependencies [f20b8fb]
- Updated dependencies [96502c5]
- Updated dependencies [d3d8ccf]
- Updated dependencies [0408d62]
- Updated dependencies [8be9be2]
- Updated dependencies [b18d187]
- Updated dependencies [7bb67e3]
- Updated dependencies [936d9e0]
- Updated dependencies [5f332c1]
- Updated dependencies [69a05bd]
- Updated dependencies [6a280a7]
- Updated dependencies [24b71c6]
- Updated dependencies [d8ae831]
- Updated dependencies [1320698]
- Updated dependencies [54c2f9e]
- Updated dependencies [936d9e0]
- Updated dependencies [4651b0d]
- Updated dependencies [f1579d6]
- Updated dependencies [30b9cd2]
- Updated dependencies [a48504a]
- Updated dependencies [70623d6]
  - @opengeni/contracts@5.4.0
  - @opengeni/sdk@5.4.0
  - @opengeni/react@5.4.0

## 5.3.1

### Minor Changes

- 31bca3c: Composer dictation is now a recording with `purpose: "dictation"`, recorded, uploaded and kept by the same local-first pipeline as meetings, so a closed tab, a killed phone app, a dropped connection or a failed transcription never loses what was said. A dictation has one microphone track, is always private, is transcribed and billed as voice input, sends no webhook events, never appears with meetings, and is deleted a day after it is heard. `GET …/recordings?purpose=dictation` (and `listRecordings({ purpose })`) lists the caller's own kept dictations, so the next composer offers text an earlier page left behind.

  `useVoiceInput` records through the recordings API when the client can and the deployment advertises `voiceInput.resumable`, inserts the text once (taking it deletes the dictation first, so two tabs never insert it twice), keeps anything longer than three seconds on Cancel or Escape, and hears a failed dictation again on Retry. It is also exported from `@opengeni/react/recordings`, and `useNativeDictation` in `@opengeni/react-native/recordings` brings the same dictation to phones on the native recorder. A client with only `transcribeAudio` records in memory and sends one request, as before. `ComposerTranscriptionControl` accepts `recordings` and `platform`; `createRecordingStore` and `createOwnerId` are deprecated and ignored.

  The `transcription-recordings` routes and their SDK methods are deprecated, answer with `Deprecation` and `Sunset` headers, and are kept until January 26, 2027. See https://docs.opengeni.ai/integrate/meetings#moving-from-transcription-recordings.

- 1cac78f: Record meetings on phones. `@opengeni/react-native` adds native microphone capture for iOS and Android that keeps recording in the background and writes AAC chunks to the device before they are uploaded, an on-device chunk store, and an Expo config plugin for the microphone permission and background audio. `useRecorder` from `@opengeni/react/recordings` takes a `platform`, so the same hook drives the browser and the phone recorder; the meeting list and transcript view models are shared from `@opengeni/react/recordings`.

  The SDK's `RecordingUploader` no longer leaves a recording that captured no audio stuck uploading: it removes it, on the server and on the device, and reports `discarded`. Stopping a recording while a chunk is still being uploaded can no longer be lost. The worker accepts AAC tracks and remuxes them before transcription.

  Speakers nobody named now read the same on the server and in every client: `defaultRecordingSpeakerName` from `@opengeni/contracts` gives "Speaker 2" for a diarized `speaker_1` and "Microphone" or "Shared audio" for a whole-track label, and the API's speaker `name` uses it. A speaker counts as named only when it has an assignment (`source` is set). Transcript versions report BCP 47 language tags, so ElevenLabs' `eng` is now `en`.

  An upload refused with 401, 408, 425 or 429 is retried with backoff instead of failing, since a sign-in that loads late or is refreshed, a timeout or rate limiting doesn't make the recording bad. `useRecorder` sends its uploads through the latest client it was given, so a recorder created before the app's sign-in token loaded no longer uploads without it, and only the current recording updates what the hook shows.

  `RecordingUploadStatus.created` says when the server has a new recording, so a list can refresh then and show it while it is still being recorded. `languageName` names ISO 639-2 codes such as `eng` on engines that don't canonicalize them, like Hermes.

- 9efd19f: The phone app shows and manages a session's full access like the web header does. `SessionHeaderTitle` takes `fullAccess` and then shows a small shield and "Full access" on its status line. The new `@opengeni/react/session-admin-access-model` entry point shares the offered time limits (`ADMIN_ACCESS_DURATIONS`, `adminAccessDurationHours`), `endsText`, `adminAccessGrantedByText` and the grant description between web and native.
- 021130f: Phones show the live transcript too. With `liveTranscript: true`, the native recorder streams the microphone to the workspace's live speech model and fills `snapshot.live`, as the browser recorder does. The native capture module sends a 16 kHz copy of the audio (`onPcm`) only while it is asked for (`setLivePcm`); paused audio is not sent, and an app build without the new module records as before with no live text. The live text helpers `groupLiveTurns`, `tidyLiveText` and `tidyPartialText` are now in `@opengeni/react/recordings`, so a phone and a web page join live text the same way.

### Patch Changes

- 58cb43d: Build the `./recordings` entry so the published package ships `dist/recordings/index.js`.
- 314522c: A meeting can be renamed while it records. `Recorder.rename(title)` (and `rename` from `useRecorder`) stores the title with the recording on the device: before the server has the recording it goes out with its creation, after that with the next upload pass, so a dropped connection only delays it; once the recording is finalized it goes straight to the server. The recorder snapshot now has the `title`. `RecordingTransport` may include `updateRecording`, which renaming needs once the server has the recording. The web recorder shows the meeting's name while recording, with Rename.
- Updated dependencies [c8ddf55]
- Updated dependencies [de7e142]
- Updated dependencies [1988e97]
- Updated dependencies [0676499]
- Updated dependencies [e7f5d38]
- Updated dependencies [c5974ea]
- Updated dependencies [15b4701]
- Updated dependencies [b4acabd]
- Updated dependencies [adeb323]
- Updated dependencies [7ae955f]
- Updated dependencies [e3782bb]
- Updated dependencies [e1838ff]
- Updated dependencies [5a256f4]
- Updated dependencies [3046e82]
- Updated dependencies [7e88548]
- Updated dependencies [8e20038]
- Updated dependencies [eb30cb4]
- Updated dependencies [ce72530]
- Updated dependencies [4c6bf32]
- Updated dependencies [f3d19a2]
- Updated dependencies [45cddc7]
- Updated dependencies [f6f112a]
- Updated dependencies [2dc5e41]
- Updated dependencies [9f6cab2]
- Updated dependencies [d806f0f]
- Updated dependencies [6f6c356]
- Updated dependencies [d502ba3]
- Updated dependencies [8da1f14]
- Updated dependencies [8b34e6d]
- Updated dependencies [cccd692]
- Updated dependencies [3fa5c6e]
- Updated dependencies [d6c7c4a]
- Updated dependencies [dca33ef]
- Updated dependencies [392db50]
- Updated dependencies [3b9f0e5]
- Updated dependencies [dcbe25d]
- Updated dependencies [31bca3c]
- Updated dependencies [1d5bc4e]
- Updated dependencies [6acfbd3]
- Updated dependencies [21e7ecf]
- Updated dependencies [fb90446]
- Updated dependencies [0826dfd]
- Updated dependencies [627b2f1]
- Updated dependencies [6168cfe]
- Updated dependencies [bd57ea7]
- Updated dependencies [c307566]
- Updated dependencies [a97c71b]
- Updated dependencies [90e52dc]
- Updated dependencies [8bd2c99]
- Updated dependencies [406d1b9]
- Updated dependencies [2806e31]
- Updated dependencies [2c34440]
- Updated dependencies [c992791]
- Updated dependencies [87d1b8a]
- Updated dependencies [1cac78f]
- Updated dependencies [826b002]
- Updated dependencies [4998a79]
- Updated dependencies [78ff3e6]
- Updated dependencies [9efd19f]
- Updated dependencies [1477b70]
- Updated dependencies [4695d41]
- Updated dependencies [d6c7c4a]
- Updated dependencies [021130f]
- Updated dependencies [68b195d]
- Updated dependencies [e0f94c2]
- Updated dependencies [9be821d]
- Updated dependencies [fcb58f9]
- Updated dependencies [ca88f26]
- Updated dependencies [f9f0607]
- Updated dependencies [75348a5]
- Updated dependencies [cc319f3]
- Updated dependencies [314522c]
- Updated dependencies [3b1d8c1]
- Updated dependencies [ee4df07]
- Updated dependencies [7d419e2]
- Updated dependencies [e5446f1]
- Updated dependencies [83682c3]
- Updated dependencies [a9809ee]
- Updated dependencies [acac580]
- Updated dependencies [f3d19a2]
- Updated dependencies [198d6f5]
- Updated dependencies [31c3308]
- Updated dependencies [e509f04]
- Updated dependencies [34f54fe]
- Updated dependencies [4e44f04]
- Updated dependencies [b7a14bd]
- Updated dependencies [119f33d]
- Updated dependencies [c194abb]
- Updated dependencies [1b99a18]
- Updated dependencies [0383280]
- Updated dependencies [1534f12]
- Updated dependencies [7c02dbd]
  - @opengeni/contracts@5.3.0
  - @opengeni/react@5.3.0
  - @opengeni/sdk@5.3.0

## 5.2.1

### Patch Changes

- Updated dependencies [fb72b9d]
- Updated dependencies [b3a641c]
- Updated dependencies [2d6484c]
- Updated dependencies [c4d18a1]
  - @opengeni/react@5.2.0
  - @opengeni/contracts@5.2.0
  - @opengeni/sdk@5.2.0

## 5.1.2

### Patch Changes

- Updated dependencies [5d377a7]
- Updated dependencies [9c72069]
  - @opengeni/sdk@5.1.0
  - @opengeni/react@5.1.0
  - @opengeni/contracts@5.1.0

## 5.0.2

### Patch Changes

- Updated dependencies [ca3f931]
- Updated dependencies [487bd43]
- Updated dependencies [a9d20b3]
- Updated dependencies [171cdb7]
- Updated dependencies [3083c1e]
- Updated dependencies [6d29c01]
- Updated dependencies [f975174]
- Updated dependencies [4afe92f]
- Updated dependencies [1320d6c]
- Updated dependencies [929ca26]
- Updated dependencies [217ed52]
- Updated dependencies [ce7f5f3]
- Updated dependencies [f7dfe7a]
  - @opengeni/sdk@5.0.0
  - @opengeni/react@5.0.0
  - @opengeni/contracts@5.0.0

## 4.8.0

### Patch Changes

- fd953dc: A sub-session question that an agent (such as the parent) answered or skipped is now shown as agent work instead of conversation: one quiet "Asked Target branch → main" row inside the turn's "Worked for" details, which opens to the question, who answered, and the answer. Nothing appears on the person's side any more. Questions a person answered, system skips (a scheduled run's unanswered question), and expired, cancelled or still pending questions look as before. `@opengeni/react/timeline-model` exports `isAgentWorkHumanInput` and `agentWorkHumanInputSummary` so custom renderers make the same decision. React Native: `NativeTimelineMessages.humanInputOutcome` and `OpenGeniNativeLabels.humanInputOutcome` gain an optional `agentSkipped` (defaults to `skipped`), and host overrides of `agentAnswered` still apply to the new row. `OpenGeniNativeSessionView`, which has no turn work details, shows the question as a compact step.
- Updated dependencies [fd953dc]
- Updated dependencies [3089aaf]
- Updated dependencies [bcce117]
- Updated dependencies [e2a641c]
- Updated dependencies [85fb89e]
  - @opengeni/react@4.8.0
  - @opengeni/sdk@4.8.0
  - @opengeni/contracts@4.8.0

## 4.7.2

### Patch Changes

- 8301382: A sub-session's question can now be answered by the person or by the parent agent, and the first answer wins. The parent's `child_requires_action` notice now carries each question's id, kind, prompt and option ids and labels (never secret specs), so the parent can answer with `session_human_input_respond` without reading the sub-session's history. The notice now also wakes an idle parent that has no goal. An agent whose answer arrives after someone else's gets `outcome: "unchanged"` with `alreadyAnswered: true`, who answered, and a warning not to answer again; before, it got a success-looking `replayed` result. The `user.humanInputResponse` event records whether a person, API key, agent or the system answered. The agent instructions and the `request_human_input` and `session_human_input_respond` descriptions now say that a parent answers when it can from its task context, leaves questions only a person can answer (decisions, preferences, credentials, approvals) to the person, and never answers on the person's behalf. The conversation now says "Agent answered" instead of "You answered" when an agent gave the answer.
- Updated dependencies [c6499fc]
- Updated dependencies [a6a1dac]
- Updated dependencies [8301382]
- Updated dependencies [e423d8f]
- Updated dependencies [b3fc68b]
- Updated dependencies [ee5020c]
  - @opengeni/contracts@4.7.2
  - @opengeni/sdk@4.7.2
  - @opengeni/react@4.7.2

## 4.7.1

### Patch Changes

- @opengeni/contracts@4.7.1
- @opengeni/react@4.7.1
- @opengeni/sdk@4.7.1

## 4.7.0

### Patch Changes

- Updated dependencies [f6d388d]
- Updated dependencies [28a7a33]
- Updated dependencies [31095f1]
- Updated dependencies [c09c85e]
- Updated dependencies [0b378e8]
- Updated dependencies [a0a7916]
  - @opengeni/react@4.7.0
  - @opengeni/contracts@4.7.0
  - @opengeni/sdk@4.7.0

## 4.6.1

### Minor Changes

- d0eb91c: A session's sub-agents now come back newest first at each level, and the 200-agent cap keeps direct agents and newer ones before deeper or older ones (it used to keep an arbitrary subset ordered by id). `sessionAgentAttention` and `formatWaitingSince` in `@opengeni/react/session-agents-model` give the word a manager must act on (Needs you · 10h, Failed, Stuck, Paused) for web and native. The phone's agents sheet shows that word in place of the time, and folds each agent's own agents behind a count.

### Patch Changes

- Updated dependencies [e7ca55f]
- Updated dependencies [d0eb91c]
  - @opengeni/sdk@4.6.0
  - @opengeni/react@4.6.0
  - @opengeni/contracts@4.6.0

## 4.5.0

### Minor Changes

- 1d65f48: The mobile app can search chats across all of a person's workspaces, like ⌘K on the web. A search button on the home screen opens the chat search, which matches chat titles in the current workspace first and in the person's other workspaces after, labelling each chat from another workspace with its workspace's name. Matching workspaces appear too, so a search can also switch workspace. Opening a chat from another workspace switches to that workspace. `SessionRow` accepts an optional `workspaceName`, and `@opengeni/react` exports the chat-title ranking helpers `rankLabel`, `foldForSearch` and `LOOSE_MATCH_BELOW`.

### Patch Changes

- 7e5e08f: Every first-party tool step in the timeline now draws an icon that matches its words (a globe for the browser, a monitor for the screen, a spreadsheet for Excel, an hourglass for waiting, and so on) instead of the generic wrench. The mapping lives in one shared table keyed by tool step, so the web app, React Native and embedded chats all get the same icons; a new step without an icon fails to compile. Connector and custom tools keep their family icon or the wrench.
- c64be29: A link the host draws as a block card now spans the message width when it is alone in its paragraph, instead of sizing to its content. A list item whose only content is such a card drops its bullet or number and indent, so it lines up with the same card on its own line.
- Updated dependencies [f838cb7]
- Updated dependencies [6f9b6f5]
- Updated dependencies [7e5e08f]
- Updated dependencies [1d65f48]
- Updated dependencies [debd64e]
- Updated dependencies [0910456]
- Updated dependencies [3e4426e]
- Updated dependencies [68c3907]
- Updated dependencies [e38f20d]
- Updated dependencies [e22eeca]
- Updated dependencies [4e8a749]
- Updated dependencies [d0bc2d6]
- Updated dependencies [60e9756]
- Updated dependencies [0b3b079]
- Updated dependencies [d8179be]
  - @opengeni/contracts@4.5.0
  - @opengeni/sdk@4.5.0
  - @opengeni/react@4.5.0

## 4.4.1

### Minor Changes

- e3c07bc: Embedded chats can now explain why a message didn't start. When a shared chat still runs on someone else's personal computer and another participant's message is held, `SessionStartNotice` from `@opengeni/react/session-ui` says why in the reader's language, lists the machines they're allowed to use, and offers one recheck once the chat has moved. The saved message is kept and is never sent twice, and access rules are unchanged. `useSessionStart` and the matching model helpers are available from `@opengeni/react/session` for custom layouts, and all text comes from the new `sessionAdmission.*` message keys. The React Native session screen shows the same explanation and machine choices. The hosted app now uses these same components.
- 0043cc8: Native chat Markdown can now draw the host's own links, like `renderLink` on the web. Pass `renderLink` to `createWebMarkdownRenderer` to draw links with your own scheme (`myapp:order/42`), in-app paths or web URLs yourself; return `undefined` to keep the default link. A link that is the only content of its paragraph or list item arrives with `standalone: true` and may be drawn as a block, such as a card. Inline links sit inside text, so draw them with `Text`. Opengeni object links (`artifact:`, `sandbox:`) still go to `onOpenGeniLink`.

### Patch Changes

- 996e6b4: On the React Native session screen, Try again on a message that couldn't start shows as busy while it rechecks again, and a second tap before the recheck finishes no longer sends a second request.
- Updated dependencies [dd61c8d]
- Updated dependencies [efd4df0]
- Updated dependencies [4ff99bd]
- Updated dependencies [23dfcb2]
- Updated dependencies [b800b7f]
- Updated dependencies [e697879]
- Updated dependencies [a506901]
- Updated dependencies [dfa5df0]
- Updated dependencies [565253c]
- Updated dependencies [11e56da]
- Updated dependencies [2a2acb2]
- Updated dependencies [343c1aa]
- Updated dependencies [524ddde]
- Updated dependencies [b58a428]
- Updated dependencies [e3c07bc]
- Updated dependencies [182eff6]
- Updated dependencies [926e0b8]
- Updated dependencies [73132c4]
- Updated dependencies [85c0948]
- Updated dependencies [67ce6ff]
- Updated dependencies [25d1500]
- Updated dependencies [dbc847f]
- Updated dependencies [b81d318]
- Updated dependencies [7157f58]
- Updated dependencies [d295544]
- Updated dependencies [614c744]
- Updated dependencies [201c380]
- Updated dependencies [81a516c]
- Updated dependencies [60e031c]
- Updated dependencies [486abe4]
- Updated dependencies [9c0c6d1]
- Updated dependencies [a75f55e]
- Updated dependencies [67882a3]
- Updated dependencies [84c8b32]
- Updated dependencies [b7943f4]
- Updated dependencies [886dc39]
- Updated dependencies [f7f7987]
- Updated dependencies [84b1a18]
  - @opengeni/react@4.4.0
  - @opengeni/contracts@4.4.0
  - @opengeni/sdk@4.4.0

## 4.3.1

### Minor Changes

- 83a467d: Opening a turn's steps now reads large tool outputs as bounded previews instead of whole payloads, so a long turn's steps load in a fraction of the bytes. A row reads its full output once, when it is expanded or when its renderer needs the exact result (screenshots, images, receipts, search results, and custom renderers). Until then its body says the full output is loading, and if that read fails it says the body is a preview and offers Retry. Presented results such as images, published files and Skill or Knowledge writes are still read in full. `listEventPage` and `listEvents` accept `toolOutputs: "preview"`; servers that predate it return exact outputs. `ToolCallItem.outputPreview` and the `ToolOutputPreview` type are new and additive.

  `useSessionEvents().events` now carries those previews for opened turns until a row's exact output is read. A previewed `agent.toolCall.output` payload is marked with `outputPreview` (`truncated: true`, `shape`, `originalBytes`, `previewBytes`); with `shape: "text"` its `output` is the head and tail of the output's text rather than the original value. Code that reads tool outputs from `events` should treat a payload with `outputPreview` as partial, and read the exact event with `listEventPage` when it needs it.

- 67262de: Adds the Ultrafast speed for GPT-6 Astra and GPT-6.1 Sol. When a model offers it, the model picker replaces the Fast toggle with a Speed choice (Standard, Fast, Ultrafast) and shows what the faster speeds cost: 8× usage on a ChatGPT/Codex plan, or the rate multiple on metered routes. A Codex account offers Ultrafast only when its own model list advertises the tier, so the picker shows it only when some account serving the workspace can run it, and an Ultrafast turn is placed only on such an account. Ultrafast requests use `service_tier: "ultrafast"`, and a response served at a lower tier is not counted as Ultrafast. Turns accepted before a model declared Ultrafast keep running unchanged.

### Patch Changes

- Updated dependencies [49f2177]
- Updated dependencies [579239a]
- Updated dependencies [bb438b0]
- Updated dependencies [0e135b2]
- Updated dependencies [03947ed]
- Updated dependencies [6dd3785]
- Updated dependencies [f1fd83b]
- Updated dependencies [659c01a]
- Updated dependencies [bf39d5e]
- Updated dependencies [cc0792a]
- Updated dependencies [540d75b]
- Updated dependencies [20b0aad]
- Updated dependencies [fda625e]
- Updated dependencies [2963eca]
- Updated dependencies [374dd81]
- Updated dependencies [91329fc]
- Updated dependencies [46a2ef3]
- Updated dependencies [579239a]
- Updated dependencies [ffe09c2]
- Updated dependencies [ee83178]
- Updated dependencies [1b57d74]
- Updated dependencies [277c99c]
- Updated dependencies [b20c9b2]
- Updated dependencies [70f0522]
- Updated dependencies [c236847]
- Updated dependencies [23fed2a]
- Updated dependencies [eeab39f]
- Updated dependencies [e4915c1]
- Updated dependencies [7ed4d2b]
- Updated dependencies [16781e5]
- Updated dependencies [7517fbc]
- Updated dependencies [6f150d1]
- Updated dependencies [9976132]
- Updated dependencies [427f2a5]
- Updated dependencies [6b08cbe]
- Updated dependencies [b45d380]
- Updated dependencies [724b529]
- Updated dependencies [2058cd3]
- Updated dependencies [c6a3493]
- Updated dependencies [3915617]
- Updated dependencies [908c0d3]
- Updated dependencies [4fadd37]
- Updated dependencies [9508318]
- Updated dependencies [a1265ca]
- Updated dependencies [f2ec8b4]
- Updated dependencies [fe99ea2]
- Updated dependencies [b95784c]
- Updated dependencies [5f5fe8d]
- Updated dependencies [83a467d]
- Updated dependencies [b603f10]
- Updated dependencies [67262de]
  - @opengeni/sdk@4.3.0
  - @opengeni/react@4.3.0
  - @opengeni/contracts@4.3.0

## 4.2.0

### Patch Changes

- 8c38fe4: An embedded conversation marks itself read while the person watches it.

  - `@opengeni/react`: `SessionConversation` and `SessionConversationView` acknowledge each delivered reply, question or failure for the signed-in person while the timeline is on screen, the page is visible and the window focused (once per reply, never per streamed token, with `acknowledgedThroughSequence` so a late request never hides a newer reply). Unread state, and notifications a server derives from it, then skip replies the person already saw. A hidden timeline, background tab or unfocused window acknowledges nothing; `readAcknowledgement={false}` turns it off. `useSessionReadAcknowledgement` (from `@opengeni/react/session`) does the same for custom layouts. `createEmbeddedSessionClient` passes an optional `updateSessionAttention` through.
  - `@opengeni/react-native`: the native session uses the same acknowledgement implementation, which now retries a transient failure once after a short delay and stops after a permanent rejection.
  - `@opengeni/sdk`: `createSessionProxyHandler` forwards `PUT …/sessions/{sid}/attention` with only `{ unread: false, acknowledgedThroughSequence? }`.

- Updated dependencies [641e179]
- Updated dependencies [8c38fe4]
- Updated dependencies [5252d01]
- Updated dependencies [e018445]
- Updated dependencies [a868e17]
- Updated dependencies [5715a3e]
- Updated dependencies [64e6d6b]
- Updated dependencies [47eeb80]
- Updated dependencies [f6cb82d]
- Updated dependencies [44dc72a]
  - @opengeni/contracts@4.2.0
  - @opengeni/sdk@4.2.0
  - @opengeni/react@4.2.0

## 4.1.3

### Patch Changes

- Updated dependencies [404e017]
  - @opengeni/sdk@4.1.2
  - @opengeni/react@4.1.2
  - @opengeni/contracts@4.1.2

## 4.1.1

### Minor Changes

- 843bd39: Products that embed the chat can give people one Send and nothing to learn. With `busySend: "steer"` (web `composerOptions`, native `useOpenGeniNativeSession`), a message sent while the agent works is read as soon as it can, and the stock screens show no Queue choice beside Send and no Queue or Steer words: paused or lined-up messages show as waiting messages, without Steer actions. `offerQueue: true` brings the Queue choice back. `SingleSendWording` applies the same wording around your own composition of the parts.

### Patch Changes

- 395e2ff: Shared chat fixes for embedding products:

  - Counted labels no longer crash on Hermes (React Native), which has no `Intl.PluralRules`. Without it, 1 uses the `_one` form and every other count `_other`, so no polyfill is needed.
  - The voice button no longer names the voice model: it reads "Start voice", "Try voice again" and "Talk live with the agent." The React Native call screen no longer shows the model as its subtitle. Hosts can name the action after their assistant through `messages`, for example `"realtime.realtimeControl.startVoice": "Talk to Ava"`. The keys `realtime.realtimeControl.startVoiceWithLabel`, `tryVoiceAgainWithLabel` and `talkLiveWithModellabel` are replaced by `startVoice`, `tryVoiceAgain` and `talkLiveWithTheAgent`.
  - A turn that stops because automatic capacity recovery ran out now shows a translatable explanation (`lib.format.capacityRecoveryExhausted`) instead of the server's English text. The stored event is unchanged.

- 9be9a82: Steer reaches the agent within seconds and no longer kills work in progress. A model request still generating when a Steer arrives is cut short: assistant messages the provider had completed stay in history, unfinished text and unstarted tool calls are dropped, and the next request carries the Steer on the unchanged history. Short tool calls finish; long `exec_command`/`write_stdin`, `command_wait`/`command_read` and `session_wait` waits return early with their handle while the work keeps running (`session_wait` reports kind `steer`). The turn then hands over (`turn.superseded` with reason `steer`, `atModelStep: true` and, for a cut-off answer, `cutOffText`) and the Steer runs next. Several Steers are read together, in the order they were sent. Agent Steer (`session_steer`) behaves the same way. Queue (an ordinary Send) is unchanged and still runs after the whole turn. Custom model transports can honour preemption with the exported `isModelPreempted` and `preemptedResponseDone`.

  The web and React Native session screens show a Steer only as the person's message: no status row, chip or "Send now". API callers can still stop the running attempt with `interrupt: true` on `steerQueueItem` on the turn that `steerMessage` returned. A new workspace setting `busySend` (`queue` by default, or `steer`) and a matching `busySend` option on `useComposer`, `SessionConversation` composer options and `useOpenGeniNativeSession` let a product make a normal Send act as Steer while the agent is busy; Cmd/Ctrl+Enter then does the other one.

- Updated dependencies [1e16831]
- Updated dependencies [afff3f9]
- Updated dependencies [04019de]
- Updated dependencies [34081e9]
- Updated dependencies [395e2ff]
- Updated dependencies [57e3a3e]
- Updated dependencies [843bd39]
- Updated dependencies [9be9a82]
  - @opengeni/react@4.1.0
  - @opengeni/contracts@4.1.0
  - @opengeni/sdk@4.1.0

## 4.0.4

### Major Changes

- 911c0b1: Apps can now show the components in their own words and languages. Every label, notice and user-facing error in `@opengeni/react` and `@opengeni/react-native` comes from one typed message catalog: pass `locale` and `messages` to `OpenGeniProvider` (or `OpenGeniMessagesProvider` from the new DOM-free `@opengeni/react/messages` entry), with plural forms chosen per language and English as the fallback. `englishMessages` is the full default catalog for translation tooling, and `OpenGeniMessageCatalog` types a complete translation.

  Breaking: default label objects that used to be constants are now functions of the translator (for example `defaultChatComposerMessages(t)`, `SESSION_GROUP_LABELS(t)`, `DEFAULT_SESSION_USAGE_LIMIT_LABELS(t)`, `defaultNativeTimelineMessages(t)`, `DEFAULT_OPENGENI_NATIVE_LABELS(t)`), and exported helpers that produce text take the translator first (for example `buildTimeline(t, events)`, `machineDisplayName(t, machine)`, `orgLabel(t, accountId, grants)`). Get it with `useOpenGeniText()` in components, or `createOpenGeniText()` elsewhere.

### Patch Changes

- 5b10fc9: Opening a conversation reads each resource once, and reopening a recently viewed one draws at once.

  - Session, queue, lineage, goal and human-input reads now report the session sequence they reflect (`X-OpenGeni-Session-Sequence`), so the shared event feed's opening burst no longer re-reads what the first read already covers. Opening one conversation drops from 11 requests (16 inside `OpenGeniProvider`) to 7 (8 with the provider's contract check). Older servers that do not send the header keep the previous refresh behaviour.
  - `OpenGeniProvider` no longer runs its reconnect repair on the first open of a conversation; reconnects still repair every view.
  - When the host retains reads (`OpenGeniProvider retainReadsAcrossMounts` or the new `useRetainedReads(client)`), reopening a conversation draws its last timeline, details, queue, goal, lineage and open questions from memory on the first render and refreshes behind it, with no spinner. Retained conversations are kept in memory only, per client object, within the event-browser byte budget; the composer draft is always read fresh.
  - Workspace-scoped client config reads join one request per client and workspace (`readClientConfig`).

- Updated dependencies [e7113e3]
- Updated dependencies [2f6b8bd]
- Updated dependencies [9482fe0]
- Updated dependencies [2a81601]
- Updated dependencies [2a93842]
- Updated dependencies [911c0b1]
- Updated dependencies [71dfe30]
- Updated dependencies [f010292]
- Updated dependencies [9fb9db3]
- Updated dependencies [5581036]
- Updated dependencies [79ec9fd]
- Updated dependencies [5927aae]
- Updated dependencies [6ab7b55]
- Updated dependencies [3e061d6]
- Updated dependencies [a22ed79]
- Updated dependencies [5b10fc9]
- Updated dependencies [b99865a]
- Updated dependencies [e2e75c0]
- Updated dependencies [24b346d]
- Updated dependencies [a5a5500]
  - @opengeni/contracts@4.0.0
  - @opengeni/sdk@4.0.0
  - @opengeni/react@4.0.0

## 3.4.0

### Patch Changes

- Updated dependencies [28844d8]
- Updated dependencies [ceaf911]
- Updated dependencies [60191f6]
- Updated dependencies [c594c1d]
- Updated dependencies [7998676]
- Updated dependencies [7998676]
  - @opengeni/contracts@3.4.0
  - @opengeni/sdk@3.4.0
  - @opengeni/react@3.4.0

## 3.3.0

### Patch Changes

- Updated dependencies [38ac98e]
  - @opengeni/sdk@3.3.0
  - @opengeni/contracts@3.3.0
  - @opengeni/react@3.3.0

## 3.2.2

### Patch Changes

- Updated dependencies [c30cf85]
- Updated dependencies [a0c35a1]
  - @opengeni/react@3.2.0
  - @opengeni/contracts@3.2.0
  - @opengeni/sdk@3.2.0

## 3.1.2

### Patch Changes

- Updated dependencies [17d61c6]
- Updated dependencies [74a259d]
- Updated dependencies [1e67711]
- Updated dependencies [0bdb953]
- Updated dependencies [79af429]
- Updated dependencies [9f92b60]
- Updated dependencies [e332bc1]
- Updated dependencies [877c70d]
- Updated dependencies [86df483]
  - @opengeni/contracts@3.1.0
  - @opengeni/sdk@3.1.0
  - @opengeni/react@3.1.0

## 3.0.0

### Patch Changes

- 11e8fe5: The native session composer now removes a message's attachments as soon as Send is acknowledged locally, the same as the web composer. Before, the tray kept the photos until the server accepted the message, so tapping Send again in that window re-sent the same files as an extra file-only message. Only the files that send captured are removed, so attachments added while it is in flight stay for the next message.
- Updated dependencies [99ab991]
- Updated dependencies [9a15dda]
- Updated dependencies [be83e73]
- Updated dependencies [1c1aa30]
- Updated dependencies [501bb83]
- Updated dependencies [664368a]
- Updated dependencies [2077293]
- Updated dependencies [db3efc5]
- Updated dependencies [bfa1754]
- Updated dependencies [f7abc0b]
- Updated dependencies [957f6ee]
- Updated dependencies [6339cec]
- Updated dependencies [37169cd]
- Updated dependencies [d367818]
  - @opengeni/react@3.0.0
  - @opengeni/sdk@3.0.0
  - @opengeni/contracts@3.0.0

## 2.0.1

### Patch Changes

- Updated dependencies [2ea5f7b]
- Updated dependencies [e8d18da]
  - @opengeni/contracts@2.0.1
  - @opengeni/sdk@2.0.1
  - @opengeni/react@2.0.1

## 2.0.0

### Minor Changes

- 445baf4: Default generic native calls to fresh sessions while preserving explicit session entry. Add non-authoritative selected-session context and exact Send/Steer delivery-to-result tracking without transferring the call.
- 9701372: Agents can notify another member of their workspace. `notify_user` takes an optional `recipient` (email or member name); it reaches that member only while they allow other members' agents to notify them in that workspace, a per-person setting that is off by default (`GET`/`PUT /v1/workspaces/:workspaceId/inbox/member-notifications`, `getMemberNotifications` and `updateMemberNotifications` in the SDK). Otherwise the agent gets a clear refusal, as it does for non-members and for sessions that work for no person. Inbox items now carry `sender` (who the notification came from) and `sessionAvailable`: another member's private session is never linked, titled or opened from the inbox or the phone notification. Inbox items are kept per recipient, so one key can reach the owner and a teammate separately, and `notification_withdraw` can withdraw one member's copy.
- 3a3fb43: Links in native timelines, notes and previews can open inside the host app. `OpenGeniReactNativeAdapters` takes an optional `links: { openUrl(url) }` adapter, and the new `useOpenNativeLink()` hook returns it, falling back to `Linking.openURL`. `useNativeAgentCall().callSession(sessionId, workspaceId?)` now accepts the session's own workspace, for sessions opened outside the current one.
- f44a0c8: Add an Expo config plugin for system voice calls: it sets the Info.plist keys CallKit needs (`audio` and `voip` background modes, `INStartCallIntent`, microphone purpose, optional Siri app-name synonyms) and generates an App Intent with App Shortcut phrases, so Siri, Spotlight, the Shortcuts app and the Action button can start a call with the agent. `OpenGeniCallLauncher.requestStart()` is the public native entry point.
- e7f6a53: Native chat media at web parity. `@opengeni/react-native/timeline/previews` adds `createNativePreviewRenderers`: retained-file images load inline (tap for a zoomable full-screen view), and `opengeni-html` / `opengeni-site` previews render in a sandboxed web view sized to their content, with the web's animated "Preparing preview…" surface while the assistant is still writing them, plus incomplete and error states. `createWebMarkdownRenderer` gains `renderImage` and `renderInteractiveBlock`, plain image URLs load, and wide tables scroll sideways with an edge hint. `@opengeni/react/native-previews` exposes the DOM-free pieces (`inlineHtmlDocument`, `previewLoadingDocument`, `loadSiteSnapshot`, `paintPreviewLoading`).
- df46749: The native composer can start a voice call: with a `call` prop, an empty, idle composer's trailing action becomes a call button (audio lines; call-green when that conversation is already on a call), so a new conversation can begin as a call. `NativeSessionScreen` passes it through its composer slots. Hosts can also replace the rotating loading copy beside the orb with `loadingPhrases` in the native timeline messages, matching the web timeline's loading `phrases` option. The call button's labels are the new `startCall` and `returnToCall` messages.
- 46f6181: Localizable native session surfaces: every string the native timeline, session screen, signals, actions, queue dock and dictation strip draw now comes from `NativeTimelineMessages` (English defaults), overridable with `NativeTimelineMessagesProvider` or the session screen's `timelineMessages` prop. `NativeSessionScreen` also gains `renderComposer`, which receives the exact `SessionComposer` props so a host can restyle the composer or supply its own.
- ae0d52d: `@opengeni/react-native` is now published to npm. It adds realtime voice calls with your agent:

  - `useNativeSessionRealtime` runs the web's `useSessionRealtime` (same SDK controller, admission rules and lifecycle recovery) on native WebRTC.
  - `useNativeRealtimeCall` keeps a system call (CallKit on iOS) and the voice session in lockstep, mirroring hang-up and mute both ways.
  - `OpenGeniNativeCallView` is a full-screen call screen in the web theme.
  - `createExpoCallAdapter` (from `./expo`) uses the package's own Expo module, which autolinking picks up: CallKit calls listed in Recents, an audio session that keeps working with the phone locked and follows AirPods, and start requests from Siri, the Phone app and a home-screen action.
  - The opt-in `./webrtc` entry wires `react-native-webrtc` (an optional peer) to the voice controller and the call audio session.

### Patch Changes

- 04ebc42: A session whose next turn the runtime refused to start (an admission block, such as a rejected database claim) no longer reads as "Waiting on you" with nothing to answer. It now reads as "Stuck" in the session header, lists, hover details, sub-agent rows and the timeline divider, on the web and in the native app. The web session notice is titled "Stuck" and, for a rejected claim, says nothing is needed from the person. The native session screen shows a matching card with a Try again action (Resume), and its composer offers Send instead of Stop while the session is stuck. Session list entries now carry `admissionBlock`, and the SDK's `Session` type gains the optional `admissionBlock`. New helpers `sessionDisplayStatus` and `sessionAdmissionBlocked` return the display status `blocked`, and the native timeline messages gain `stuckTitle`, `stuckBody`, `stuckAccessBody`, `stuckRetry` and `stuckRetryFailed` for hosts that swap copy.
- 5f8d2e2: A turn blocked on model subscription capacity now reads "Limit reached" on its work row, with one quiet line saying it continues automatically, instead of a long separate warning. Once the turn resumes or settles the warning is gone, and "Worked for" no longer counts the time spent waiting for capacity. The `waiting_capacity` session status label is now "Limit reached". Waits that need a person (an ineligible pinned account, a disallowed model, accounts disabled for allocation, or an account that needs reconnecting) keep their recorded reason.
- c960696: Long orchestration runs no longer stack identical "Agent update / Worked for / Waited" rows. Two or more consecutive quiet cycles (routine input, work without a visible reply, a finished wait) fold into one row such as "8 updates over 5h 54m · 30 steps", with the latest wait reason under it on the web. Expanding it shows the original rows unchanged. Visible replies, people's messages and the turns they open, failed turns, approvals, live work and the current wait are never folded.
- a876a1d: `useOpenNativeLink` moves to its own module so the native environment module no longer imports `react-native` at runtime, and the API derives the session MCP permission identity through the approved `@opengeni/runtime/workspace-tool-gateway` entrypoint instead of the runtime barrel.
- a60eae4: `useNativeRealtimeCall` keeps talking when the system refuses the call (no CallKit in the region, the simulator): voice starts as an in-app call, and the new `systemCall` field says whether the system shows it.
- db0fdfc: A call started from a brand-new session shows the host's untitled label instead of an ID-derived session reference.
- 6b72e46: Document the `voip` background mode that CallKit requires for system calls, warn when the system refuses a call instead of failing silently, and use a host-neutral connection error message.
- 7279f9a: The scroll-edge cover under a floating Liquid Glass composer now actually paints. It was an SVG gradient that drew nothing on device, so conversation text still showed through the glass and between the composer and the screen edge. It is now drawn with plain views: a short fade into the page color just above the composer, then a solid page-color block behind and below it.
- 2f8ae60: The native timeline shows each live progress note once: while a running turn's work row is open, the copies of its notes above the row fold away, as on the web, and the row stays where the reader tapped it. `TurnSummary` gains `onOpenStateChange`. Under a floating Liquid Glass composer, the conversation now fades into the page color just above the composer and is covered behind and below it, so text no longer shows through the glass or between the composer and the screen edge.
- 9a78a48: The native app shows and changes the person's pinned chats, the same personal pins as the web. The sessions list has a Pinned section above the projects, the home list shows pins first as the web home does, and both load every pin through the pin-aware session page. A long press on a row (or its accessibility action) pins or unpins it: the row moves at once and the server's answer settles it. `SessionRow` and `SessionRowList` gain `onTogglePin`, and pinned rows show a small pin mark. `@opengeni/react` adds `applySessionPinToLists`, which moves a session between the pinned and ordinary lists and ignores pin answers older than the row shown. The native messages gain `pinned` and `pinFailed`.
- 568b8df: The session timeline loads older history as the reader scrolls up (keeping their place), collapses long sent messages behind "Show more" like the web, and lets a drag take over from follow while a turn is live instead of snapping back to the end.
- Updated dependencies [fc57bd2]
- Updated dependencies [04ebc42]
- Updated dependencies [e03f1ff]
- Updated dependencies [14a9340]
- Updated dependencies [c2f4153]
- Updated dependencies [d4c17b3]
- Updated dependencies [de2d721]
- Updated dependencies [055015d]
- Updated dependencies [d8a4e8e]
- Updated dependencies [1ee99c1]
- Updated dependencies [1756cfe]
- Updated dependencies [40e2542]
- Updated dependencies [f36484a]
- Updated dependencies [5f8d2e2]
- Updated dependencies [dfee983]
- Updated dependencies [6861501]
- Updated dependencies [c69d74d]
- Updated dependencies [561c701]
- Updated dependencies [7f2446f]
- Updated dependencies [bfed4f1]
- Updated dependencies [4532435]
- Updated dependencies [851cbdc]
- Updated dependencies [4f18b7e]
- Updated dependencies [c960696]
- Updated dependencies [c9f2c11]
- Updated dependencies [dc38882]
- Updated dependencies [fb298ad]
- Updated dependencies [f96605f]
- Updated dependencies [496ce55]
- Updated dependencies [c08dfcd]
- Updated dependencies [3822e5f]
- Updated dependencies [3962da3]
- Updated dependencies [c4dd318]
- Updated dependencies [8017d94]
- Updated dependencies [64c4dd3]
- Updated dependencies [ce7b403]
- Updated dependencies [445baf4]
- Updated dependencies [285968f]
- Updated dependencies [121f6ed]
- Updated dependencies [f3aa7f2]
- Updated dependencies [5b4a738]
- Updated dependencies [5baab79]
- Updated dependencies [334c470]
- Updated dependencies [96d7167]
- Updated dependencies [f7d53b2]
- Updated dependencies [0c6f5c4]
- Updated dependencies [c13d080]
- Updated dependencies [061ae01]
- Updated dependencies [810d1d9]
- Updated dependencies [8e7cb8d]
- Updated dependencies [6313dd8]
- Updated dependencies [945490f]
- Updated dependencies [4d8eb5e]
- Updated dependencies [8e878ac]
- Updated dependencies [ea7428d]
- Updated dependencies [9701372]
- Updated dependencies [0c763f2]
- Updated dependencies [bc40348]
- Updated dependencies [5eb1c32]
- Updated dependencies [da01634]
- Updated dependencies [35fb6fd]
- Updated dependencies [ab3306a]
- Updated dependencies [4cb80a9]
- Updated dependencies [e7f6a53]
- Updated dependencies [9a78a48]
- Updated dependencies [eb68b58]
- Updated dependencies [38b1ba1]
- Updated dependencies [6960770]
- Updated dependencies [e125c0c]
- Updated dependencies [3426850]
- Updated dependencies [412671a]
- Updated dependencies [63bf721]
- Updated dependencies [3a4a435]
- Updated dependencies [14343e4]
- Updated dependencies [2b8ee21]
- Updated dependencies [78c28ca]
- Updated dependencies [d6ea462]
- Updated dependencies [71c42bf]
- Updated dependencies [5cb9c49]
- Updated dependencies [588b90f]
- Updated dependencies [541a359]
- Updated dependencies [2a19988]
- Updated dependencies [a390b9e]
- Updated dependencies [8f02eb2]
- Updated dependencies [945c247]
- Updated dependencies [2fb5ec6]
- Updated dependencies [b9ae380]
- Updated dependencies [6861501]
- Updated dependencies [a81a567]
- Updated dependencies [6861501]
- Updated dependencies [6861501]
- Updated dependencies [5441ac9]
- Updated dependencies [945c247]
- Updated dependencies [322f26c]
- Updated dependencies [945c247]
- Updated dependencies [cb9e426]
- Updated dependencies [e8c3557]
- Updated dependencies [5cdfbaa]
- Updated dependencies [5cb6d71]
- Updated dependencies [732a788]
- Updated dependencies [8cf9e0a]
- Updated dependencies [7852cda]
- Updated dependencies [726bdc1]
- Updated dependencies [11779ba]
- Updated dependencies [11779ba]
- Updated dependencies [66b3026]
- Updated dependencies [844c089]
- Updated dependencies [a51c96e]
- Updated dependencies [7f3f19f]
- Updated dependencies [7ce535f]
- Updated dependencies [ef1f78d]
- Updated dependencies [35fb6fd]
- Updated dependencies [35fb6fd]
- Updated dependencies [7bf1a02]
- Updated dependencies [27287ee]
- Updated dependencies [a13bf1a]
- Updated dependencies [27db84b]
- Updated dependencies [615480c]
- Updated dependencies [2499dd2]
- Updated dependencies [945c247]
- Updated dependencies [c676ae8]
- Updated dependencies [a91718c]
  - @opengeni/contracts@2.0.0
  - @opengeni/sdk@2.0.0
  - @opengeni/react@2.0.0
