# @opengeni/desktop

## 6.61.1

### Patch Changes

- @opengeni/agent-host@6.61.1
- @opengeni/sdk@6.61.1

## 6.61.0

### Patch Changes

- Updated dependencies [b6c33b5]
- Updated dependencies [6058c5a]
- Updated dependencies [e0a076c]
- Updated dependencies [9409a8e]
- Updated dependencies [c82720a]
  - @opengeni/sdk@6.61.0
  - @opengeni/agent-host@6.61.0

## 6.60.0

### Patch Changes

- Updated dependencies [fce46ac]
- Updated dependencies [2d6cc67]
- Updated dependencies [7686dd4]
  - @opengeni/sdk@6.60.0
  - @opengeni/agent-host@6.60.0

## 6.59.1

### Patch Changes

- @opengeni/agent-host@6.59.1
- @opengeni/sdk@6.59.1

## 6.59.0

### Patch Changes

- Updated dependencies [95fbc4a]
  - @opengeni/sdk@6.59.0
  - @opengeni/agent-host@6.59.0

## 6.58.0

### Patch Changes

- Updated dependencies [fb22da1]
- Updated dependencies [9719678]
- Updated dependencies [6ff4131]
  - @opengeni/sdk@6.58.0
  - @opengeni/agent-host@6.58.0

## 6.57.0

### Minor Changes

- 944b52e: Desktop meeting cards wait for the person. The "Join and start recording" reminder now stays until 15 minutes after the meeting starts (or until it ends, if sooner) instead of 5, and its line keeps time ("Started 4 min ago"), growing the card if the line wraps. It is no longer lost when the active account switches and back, or when the previous call's "Meeting over?" question briefly takes its place; it comes back once that question is answered, unless a call has taken the microphone again. While it waits it follows the calendar: Join opens the meeting's current link, and a renamed meeting's card shows the new name. The card asks the system to keep it out of screen shares (some macOS capture apps still show it), and names a private meeting only "Private meeting". `listUpcomingMeetings` lists meetings that started up to 15 minutes ago (was 5), and with `complete: false` says which calendars couldn't be read in time (`unread`, matching each meeting's new `source`), so a moved meeting's old entry from a calendar that was read goes, even with two accounts on one service; a desktop app reading an older server still loses the card 5 minutes in, as before.

  The app no longer asks "Meeting over?" from the calendar alone while the call still holds the microphone: it asks only once the calendar meeting has ended and nobody else has been heard on the computer's audio for 15 minutes (`QUIET_CALL_MS`), and takes the question back if someone is heard again. That silence is read through the new `MeetingDetection` option `audioQuietSince`: an app embedding `@opengeni/desktop` that doesn't pass it (or records no computer audio) never gets this calendar question. Asking when the call app lets go of the microphone, and the automatic stop after 10 minutes unanswered, are unchanged.

- c019bfa: The meeting screen picker works in any Electron app that shows Opengeni's meetings, not only in the Opengeni desktop shell. `@opengeni/desktop/screen-picker` has `createScreenPicker()` and `handleScreenPickerIpc()` for the main process, and `exposeScreenPicker()` from `@opengeni/desktop/preload/screen-picker` defines `window.opengeniScreenPicker` in the preload. `getDesktopScreenPicker()` in `@opengeni/sdk/desktop-bridge` finds it, and the picker can now ask for Screen Recording and say when it changes on its own. The Opengeni desktop shell uses the same handler.
- 88dcf8c: Pick a window or screen to add to a meeting. In a desktop app built on the Opengeni desktop kit, Add image on the live recorder and on a recording meeting's page opens a list of the windows and screens on the computer, each with a small picture; clicking one adds a screenshot of it at that moment. The app's own window stays where it is, so a window behind it can be picked too, and Choose a file still adds a picture from the computer. On macOS a picked window carries its app, title, text and a browser's page address, as the screenshot shortcut's capture does. The desktop bridge gains the `screenPicker` capability, with `screenPicker.sources()` and `screenPicker.capture(id)`.

### Patch Changes

- 447ee93: The screen picker now treats every window of the app as its own, including a main window built from a `BaseWindow` with `WebContentsView`s. Before, only `BrowserWindow`s were left out of the window list and stepped aside, so in such an app a whole-screen picture showed the app's window with the open picker.

  Taking a picture also asks the system once more when it gives the picked screen or window no picture (which can happen while it is still busy listing windows), instead of at once saying the source has gone, and every failed picture is logged with its kind and how long it took.

- Updated dependencies [7c35d1a]
- Updated dependencies [90509d5]
- Updated dependencies [ee2dcc8]
- Updated dependencies [f7081ae]
- Updated dependencies [8f2b2bb]
- Updated dependencies [944b52e]
- Updated dependencies [c019bfa]
- Updated dependencies [f61efe5]
- Updated dependencies [78fa43e]
- Updated dependencies [f61efe5]
- Updated dependencies [3535671]
- Updated dependencies [88dcf8c]
- Updated dependencies [308f03b]
- Updated dependencies [1f3dab6]
- Updated dependencies [65b1206]
- Updated dependencies [408194d]
- Updated dependencies [bfb4eda]
- Updated dependencies [4e641c5]
- Updated dependencies [aeebe5f]
- Updated dependencies [f051e3b]
  - @opengeni/sdk@6.57.0
  - @opengeni/agent-host@6.57.0

## 6.56.1

### Patch Changes

- Updated dependencies [5888465]
  - @opengeni/sdk@6.56.1
  - @opengeni/agent-host@6.56.1

## 6.56.0

### Patch Changes

- @opengeni/agent-host@6.56.0
- @opengeni/sdk@6.56.0

## 6.55.1

### Patch Changes

- Updated dependencies [4303499]
  - @opengeni/sdk@6.55.1
  - @opengeni/agent-host@6.55.1

## 6.55.0

### Patch Changes

- Updated dependencies [3ecd3f2]
- Updated dependencies [c8cc9dc]
- Updated dependencies [daead38]
  - @opengeni/sdk@6.55.0
  - @opengeni/agent-host@6.55.0

## 6.54.0

### Patch Changes

- d162fe5: Add pictures to a meeting from the Meetings list while it records, not only from the meeting's own page: the live recorder now has an Add image button, and pasting a screenshot works there too. In a desktop app, a line under the recording controls names the screenshot shortcut, or offers to turn it on, and Meetings settings has its switch. Any app that records meetings with these components now adds shortcut screenshots taken during a meeting to that meeting, also when the app has no chats; the desktop notification then only says where the screenshot went.
- Updated dependencies [d162fe5]
- Updated dependencies [e329042]
  - @opengeni/sdk@6.54.0
  - @opengeni/agent-host@6.54.0

## 6.53.1

### Patch Changes

- Updated dependencies [0ff0917]
  - @opengeni/sdk@6.53.1
  - @opengeni/agent-host@6.53.1

## 6.53.0

### Patch Changes

- a1bc39f: A meeting is named after a calendar event only when it is that meeting. A recording started before an event begins is named once it ends, after the event at least half of it fell in, so a quick call that ended before the next meeting keeps its own name while a meeting joined a few minutes early still gets its event's. A new optional `callApp` on create (`CreateRecordingRequest`, `createRecorder`, `useRecorder` and the desktop bridge's record request) names the app the call is in, such as "Slack"; a calendar event whose links all join other services then never names the meeting. The desktop app sends it for call apps, not browsers.
- Updated dependencies [a1bc39f]
- Updated dependencies [2b9baf6]
  - @opengeni/sdk@6.53.0
  - @opengeni/agent-host@6.53.0

## 6.52.0

### Patch Changes

- Updated dependencies [79ae8ba]
- Updated dependencies [2eb6fba]
  - @opengeni/sdk@6.52.0
  - @opengeni/agent-host@6.52.0

## 6.51.1

### Patch Changes

- @opengeni/agent-host@6.51.1
- @opengeni/sdk@6.51.1

## 6.51.0

### Patch Changes

- Updated dependencies [68d6d49]
- Updated dependencies [21a4479]
  - @opengeni/sdk@6.51.0
  - @opengeni/agent-host@6.51.0

## 6.50.0

### Patch Changes

- Updated dependencies [b5cf9bd]
- Updated dependencies [c94d160]
- Updated dependencies [dc3542d]
  - @opengeni/sdk@6.50.0
  - @opengeni/agent-host@6.50.0

## 6.49.0

### Patch Changes

- f809da2: Inbox badge numbers count only what waits on you: questions, approvals, paused goals and connection cards, read or not, so opening the Inbox no longer lowers them. This applies to the web rail, the desktop Dock, the phone's tab bar and its app icon. Unread notes, replies and notices show as a dot on the Inbox in the web rail and the phone's tab bar, with no number. A hidden Inbox entry in the web rail comes back only when something waits on you. `inboxBadgeCount` now returns the needs-you count. The SDK adds `inboxHasUpdates`, `@opengeni/react` replaces `inboxAttentionCount` with `inboxRailBadge` (`{ count, updates }`), and `@opengeni/react-native` adds `nativeInboxHasUpdates`. Which items send a notification is unchanged.
- 9b64628: The inbox counts the same everywhere and follows changes live. `GET /v1/inbox` adds `attention: { needsYou, updates }` (over items and notices; billing notices are not counted), items add `needsYou` and, for a schedule's current note, `thread` (how many earlier notes it replaced and the newest of them). The SDK exports `inboxAttention`, `inboxResponseAttention`, `inboxBadgeCount` and `inboxEntryNeedsYou` (also as `@opengeni/sdk/inbox-attention`), and the workspace live stream adds `workspace.inbox.changed`, sent to the inbox's owner whenever it changes and after a lost connection; the web app, the desktop app and the mobile app (while in front) re-read on it (`useNativeInbox` takes `liveWorkspaceId`, and its data carries `readStartedAt`, so the phone only clears notifications that reached it before the read). The web rail, the desktop Dock and the phone's badge count from the same shared rule (connection cards now count as needing you), and a timed or manual schedule's repeated notes collapse into one current note, and an unchanged repeat of the last unread alert sends no phone notification (a read or time-sensitive repeat still alerts). On iPhone a schedule keeps one notification; on Android the app clears a schedule's older notifications when it next reads the inbox. A late note from an older, overlapping run is kept under the newer one, silently; event-triggered runs stay separate alerts. Existing fields keep their meaning.
- Updated dependencies [b628998]
- Updated dependencies [2e865cf]
- Updated dependencies [f809da2]
- Updated dependencies [9b64628]
- Updated dependencies [290c776]
  - @opengeni/sdk@6.49.0
  - @opengeni/agent-host@6.49.0

## 6.48.0

### Minor Changes

- 17e669e: Meetings can hold images pinned to moments of the recording. Add them on the meeting page (the image button while recording, Add image or paste afterwards), or with the desktop app-shot shortcut while a meeting records, which leaves the window in place and offers to send the screenshot to a chat instead. Images show in the transcript, on the player and in an Images list. New API routes under `…/recordings/:recordingId/images`, the SDK's `addRecordingImage`, React's `useRecordingImages`, and a `recording.images.updated` event.

### Patch Changes

- ea3b79e: A recording started from the meeting-detection card, or without asking, is now named in the app's own words instead of always in English. A browser call is named with `untitledMeeting`. A call in a native app uses the new optional `callTitle` word (for example `"{app}-møte"`, where `{app}` is the call's app). An app whose words don't have `callTitle` yet gets its own `untitledMeeting`. With the English words, each app keeps its own name for its calls ("Zoom meeting", "Slack huddle").
- 5a03283: The desktop app's reminder to join a calendar meeting now shows 30 seconds before the meeting starts, instead of up to a minute early. It is never early: a reminder due between the app's periodic checks gets its own timer and shows at that moment. It still stays up until five minutes after the start. Which meeting a recording belongs to, and how often the calendar is read just before a meeting, are unchanged.
- Updated dependencies [5c2a4cc]
- Updated dependencies [424ac05]
- Updated dependencies [77d5478]
- Updated dependencies [35cec06]
- Updated dependencies [e04f06b]
- Updated dependencies [9ffd844]
- Updated dependencies [2d4bdd5]
- Updated dependencies [92930e6]
- Updated dependencies [66a28db]
- Updated dependencies [5d37061]
- Updated dependencies [17e669e]
- Updated dependencies [b68dfb7]
- Updated dependencies [5a03283]
- Updated dependencies [3bff237]
- Updated dependencies [7a982a4]
- Updated dependencies [5c90dd0]
- Updated dependencies [8dd0422]
- Updated dependencies [9c839d3]
- Updated dependencies [580f8b7]
- Updated dependencies [8a877ea]
- Updated dependencies [634f78c]
- Updated dependencies [9737669]
- Updated dependencies [6d14672]
- Updated dependencies [cca5130]
- Updated dependencies [3d4986c]
  - @opengeni/sdk@6.48.0
  - @opengeni/agent-host@6.48.0

## 6.47.0

### Patch Changes

- Updated dependencies [bb9580e]
  - @opengeni/sdk@6.47.0
  - @opengeni/agent-host@6.47.0

## 6.46.1

### Patch Changes

- Updated dependencies [a33cfa9]
  - @opengeni/sdk@6.46.1
  - @opengeni/agent-host@6.46.1

## 6.46.0

### Patch Changes

- 6bd83aa: Dictation and meetings say when the microphone sends no sound. The browser recorder now watches each microphone for digital silence (exact zeros, which a working microphone never sends, even in a quiet room): after 2.5 seconds with nothing heard it opens the microphone again from scratch, once per recording, which usually brings back a Bluetooth headset whose microphone link didn't come up; if it is still silent, the track is marked `silent` in the recorder snapshot. `useVoiceInput` exposes `microphoneSilent` and `microphoneLabel`, and a dictation that comes back with no words now ends in an error (`no_sound` when the microphone sent nothing, `no_speech` otherwise) instead of silently inserting nothing. The composer shows the warning while recording and the error after; the desktop dictation pill shows the warning in place of its label and names the microphone in the failure. The meeting recorder panel reads the snapshot's `silent`. `SILENT_MICROPHONE_LEVEL`, `SILENT_MICROPHONE_AFTER_MS`, `SILENT_MICROPHONE_REOPENS`, `MicrophoneSilence` and `microphoneSilenceWatch` move to `@opengeni/sdk/recordings` and are still exported from `@opengeni/react`. Client timings take an optional `microphoneSilent`, logged as `recordingMicrophone`; the worker logs each completed transcript's segment and character counts (never its words) and counts empty ones in `opengeni_recording_empty_transcripts_total`, and audio refused for running past its declared length logs both lengths.
- Updated dependencies [f7f8bcb]
- Updated dependencies [6e8b232]
- Updated dependencies [3b5a4e9]
- Updated dependencies [aa863a7]
- Updated dependencies [6bd83aa]
- Updated dependencies [d3122ae]
- Updated dependencies [03f8484]
- Updated dependencies [ab466be]
- Updated dependencies [2abbfc8]
- Updated dependencies [12bfd00]
- Updated dependencies [641c896]
- Updated dependencies [92a123a]
- Updated dependencies [92118df]
- Updated dependencies [61ee612]
- Updated dependencies [fe60567]
- Updated dependencies [8d971d0]
- Updated dependencies [4ce4d70]
- Updated dependencies [1cb7489]
- Updated dependencies [8ba3032]
- Updated dependencies [11788d3]
  - @opengeni/sdk@6.46.0
  - @opengeni/agent-host@6.46.0

## 6.45.1

### Patch Changes

- @opengeni/sdk@6.45.1
- @opengeni/agent-host@6.45.1

## 6.45.0

### Patch Changes

- Updated dependencies [e2a6007]
  - @opengeni/sdk@6.45.0
  - @opengeni/agent-host@6.45.0

## 6.44.0

### Patch Changes

- Updated dependencies [eb6c41f]
- Updated dependencies [b2df3ed]
- Updated dependencies [da4e39d]
- Updated dependencies [e0a40f3]
- Updated dependencies [14e743f]
- Updated dependencies [93ab3bf]
- Updated dependencies [c59e09a]
  - @opengeni/sdk@6.44.0
  - @opengeni/agent-host@6.44.0

## 6.43.0

### Patch Changes

- Updated dependencies [bc56bf0]
- Updated dependencies [240a57e]
- Updated dependencies [2d054b6]
- Updated dependencies [b9a1fd6]
- Updated dependencies [78df5ae]
- Updated dependencies [1450728]
- Updated dependencies [214dec3]
- Updated dependencies [3b59865]
  - @opengeni/sdk@6.43.0
  - @opengeni/agent-host@6.43.0

## 6.42.1

### Patch Changes

- @opengeni/agent-host@6.42.1
- @opengeni/sdk@6.42.1

## 6.42.0

### Patch Changes

- Updated dependencies [9d0896d]
- Updated dependencies [bf87544]
- Updated dependencies [cd461f0]
- Updated dependencies [42dc05c]
- Updated dependencies [826dcce]
- Updated dependencies [b7064b0]
- Updated dependencies [ebca2a8]
  - @opengeni/sdk@6.42.0
  - @opengeni/agent-host@6.42.0

## 6.41.0

### Patch Changes

- Updated dependencies [bbbeecf]
  - @opengeni/sdk@6.41.0
  - @opengeni/agent-host@6.41.0

## 6.40.0

### Patch Changes

- Updated dependencies [8a8579a]
- Updated dependencies [2a4f625]
  - @opengeni/sdk@6.40.0
  - @opengeni/agent-host@6.40.0

## 6.39.0

### Patch Changes

- Updated dependencies [e4598af]
- Updated dependencies [e4598af]
- Updated dependencies [fb71d94]
- Updated dependencies [b8a49e1]
  - @opengeni/sdk@6.39.0
  - @opengeni/agent-host@6.39.0

## 6.38.0

### Patch Changes

- Updated dependencies [f1289fa]
- Updated dependencies [5b2cd0d]
- Updated dependencies [b193d0c]
- Updated dependencies [47f4951]
- Updated dependencies [b902e4e]
  - @opengeni/sdk@6.38.0
  - @opengeni/agent-host@6.38.0

## 6.37.3

### Patch Changes

- @opengeni/sdk@6.37.3
- @opengeni/agent-host@6.37.3

## 6.37.2

### Patch Changes

- @opengeni/sdk@6.37.2
- @opengeni/agent-host@6.37.2

## 6.37.1

### Patch Changes

- @opengeni/agent-host@6.37.1
- @opengeni/sdk@6.37.1

## 6.37.0

### Patch Changes

- Updated dependencies [c778f4a]
- Updated dependencies [a2ad192]
- Updated dependencies [ee17f5d]
- Updated dependencies [9f7efdb]
- Updated dependencies [a0b9135]
  - @opengeni/sdk@6.37.0
  - @opengeni/agent-host@6.37.0

## 6.36.0

### Patch Changes

- d7cdd12: When a recorded call ends, the desktop app's "Meeting over?" card, which stays until answered, now also posts a system notification saying the recording continues. Clicking it shows the recording. The notification goes away when the card is answered or the recording stops. If the card is still unanswered after 10 minutes, and at that point no call is on the microphone and the app can watch the microphone, the recording stops by itself, and the card and a notification say "Recording stopped". Pressing OK on that card also removes its notification. If a call takes the microphone again for a few seconds while the card is up (a rejoin, not a blip), the card goes away and is shown again when that call ends. Keep recording still keeps the recording going, and recordings started without asking still stop when their call ends.

  When a meeting tab keeps the microphone after the meeting, the call never seems to end. If the recording is of a meeting on the active account's calendar (calendar reminders on), the same card asks once, 5 minutes after that meeting's scheduled end. A meeting joined from its reminder counts as the recorded one even while the previous meeting still runs. This card doesn't stop the recording by itself while a call still holds the microphone, since the meeting may be running over, and it gives way to the next meeting's reminder.

  API additions: `MeetingDetectionOptions` takes optional `notify` and `words`. `createMeetingDetection` posts Electron notifications through the new `postMeetingNotice`, unless it is given `notify: false`. `MeetingWords` adds the optional `calendarEnded`, `autoStopped` and `autoStoppedReason` (with `{minutes}`). `STOP_UNANSWERED_MS`, `CALENDAR_OVERRUN_MS` and `UnansweredStop` are exported, and `CalendarReminders.meetingRecorded()` is new.

  `MeetingPrompt` has a new `"stopped"` kind, and the stop prompt has an optional `calendar` flag. Code that maps every kind exhaustively needs a `"stopped"` entry. A custom `MeetingPromptView` gets an empty `action` for it and should show only the dismiss button.

- Updated dependencies [f2c07c2]
- Updated dependencies [8ace4d4]
- Updated dependencies [27832fd]
- Updated dependencies [27832fd]
- Updated dependencies [27832fd]
- Updated dependencies [59235cb]
- Updated dependencies [b1abd39]
- Updated dependencies [7c70b38]
- Updated dependencies [e765d11]
- Updated dependencies [4e1a07f]
- Updated dependencies [86bef5d]
- Updated dependencies [55539f1]
- Updated dependencies [66fc51d]
- Updated dependencies [db606a9]
- Updated dependencies [27832fd]
- Updated dependencies [f2c07c2]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [b7b28cf]
- Updated dependencies [92fb3ca]
  - @opengeni/sdk@6.36.0
  - @opengeni/agent-host@6.36.0

## 6.35.0

### Patch Changes

- b626e29: Branded browser extensions use their own native host registration so they can run alongside Opengeni Browser and connect to their own desktop runtime. Update the branded extension and its agent together; the standard Opengeni Browser host name is unchanged.
- Updated dependencies [5fe41ba]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [b626e29]
- Updated dependencies [fa938cd]
- Updated dependencies [e7eb28c]
- Updated dependencies [5c3c4e6]
- Updated dependencies [8bf1ec2]
  - @opengeni/sdk@6.35.0
  - @opengeni/agent-host@6.35.0

## 6.34.0

### Patch Changes

- Updated dependencies [e292b4a]
  - @opengeni/sdk@6.34.0
  - @opengeni/agent-host@6.34.0

## 6.33.0

### Patch Changes

- Updated dependencies [03d58fd]
  - @opengeni/sdk@6.33.0
  - @opengeni/agent-host@6.33.0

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
  - @opengeni/sdk@6.32.0
  - @opengeni/agent-host@6.32.0

## 6.31.1

### Patch Changes

- @opengeni/agent-host@6.31.1
- @opengeni/sdk@6.31.1

## 6.31.0

### Patch Changes

- 46d677b: When a Claude, ChatGPT or SuperGrok subscription account stops accepting its sign-in, the person who connected it now gets one inbox notice and phone notification, for example "Sign in to Claude again", with the account's email. If that person can no longer manage the account, the organization's owners and admins get it instead. The notice's "Sign in again" opens that account's own sign-in step. For Claude, the step names the email to sign in as, and the person signs in with Claude and pastes the code. The notice goes away once the account works again, and a later lapse gets a new notice.

  Each account's page shows how long ago it was signed in. A Claude account signed in 25 or more days ago shows a warning with "Sign in again" before Claude stops accepting the sign-in, which tends to happen around 28 to 30 days.

  `GET /v1/inbox` returns these notices in a new optional `notices` list (`InboxNotice`: shaped like a notification item, with `sessionId: null` and always a `link`). `items`, `needsYouCount` and `unreadCount` are unchanged. Subscription account listings carry an optional `signedInAt`. A phone notification about something other than a chat carries the address to open in `url`.

- Updated dependencies [cafa73f]
- Updated dependencies [993bd7b]
- Updated dependencies [46d677b]
  - @opengeni/sdk@6.31.0
  - @opengeni/agent-host@6.31.0

## 6.30.1

### Patch Changes

- @opengeni/agent-host@6.30.1
- @opengeni/sdk@6.30.1

## 6.30.0

### Patch Changes

- Updated dependencies [133db2c]
- Updated dependencies [df0c5ac]
  - @opengeni/sdk@6.30.0
  - @opengeni/agent-host@6.30.0

## 6.29.2

### Patch Changes

- @opengeni/agent-host@6.29.2
- @opengeni/sdk@6.29.2

## 6.29.1

### Patch Changes

- Updated dependencies [5b05b73]
- Updated dependencies [825e714]
  - @opengeni/sdk@6.29.1
  - @opengeni/agent-host@6.29.1

## 6.29.0

### Patch Changes

- @opengeni/sdk@6.29.0
- @opengeni/agent-host@6.29.0

## 6.28.0

### Patch Changes

- @opengeni/sdk@6.28.0
- @opengeni/agent-host@6.28.0

## 6.27.1

### Patch Changes

- @opengeni/sdk@6.27.1
- @opengeni/agent-host@6.27.1

## 6.27.0

### Patch Changes

- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
  - @opengeni/sdk@6.27.0
  - @opengeni/agent-host@6.27.0

## 6.26.0

### Patch Changes

- Updated dependencies [6d7ea1e]
- Updated dependencies [c8efcb0]
- Updated dependencies [20e4937]
  - @opengeni/sdk@6.26.0
  - @opengeni/agent-host@6.26.0

## 6.25.0

### Patch Changes

- Updated dependencies [e126cb5]
- Updated dependencies [81570f9]
- Updated dependencies [bfd2970]
  - @opengeni/sdk@6.25.0
  - @opengeni/agent-host@6.25.0

## 6.24.1

### Patch Changes

- Updated dependencies [e5ce845]
  - @opengeni/sdk@6.24.1
  - @opengeni/agent-host@6.24.1

## 6.24.0

### Patch Changes

- Updated dependencies [e6c9e45]
  - @opengeni/agent-host@6.24.0
  - @opengeni/sdk@6.24.0

## 6.23.0

### Patch Changes

- Updated dependencies [f6a7c28]
  - @opengeni/sdk@6.23.0
  - @opengeni/agent-host@6.23.0

## 6.22.0

### Patch Changes

- Updated dependencies [aff49c5]
- Updated dependencies [3bf1c71]
- Updated dependencies [d50092b]
  - @opengeni/agent-host@6.22.0
  - @opengeni/sdk@6.22.0

## 6.21.0

### Patch Changes

- Updated dependencies [ef4c334]
- Updated dependencies [6ac2cd4]
  - @opengeni/sdk@6.21.0
  - @opengeni/agent-host@6.21.0

## 6.20.1

### Patch Changes

- @opengeni/agent-host@6.20.1
- @opengeni/sdk@6.20.1

## 6.20.0

### Patch Changes

- Updated dependencies [c624443]
- Updated dependencies [e37485b]
  - @opengeni/sdk@6.20.0
  - @opengeni/agent-host@6.20.0

## 6.19.0

### Patch Changes

- Updated dependencies [65cb26f]
- Updated dependencies [227650c]
- Updated dependencies [a85adef]
  - @opengeni/agent-host@6.19.0
  - @opengeni/sdk@6.19.0

## 6.18.0

### Patch Changes

- 3105a8b: Admin changes that need a passkey now work from the desktop app. The app can't show passkey prompts (Electron has no passkey UI on macOS or Linux, so the prompt never opened and the dialog spun forever), so confirming now opens the person's own browser on the same server. There they use their passkey, with their password manager or device, and the browser then shows a one-time code to type into the app. Only the app session that started the confirmation can use that code, a few wrong codes void it, and it expires after ten minutes, so a forwarded link can't confirm anyone else's session. In the app, Add passkey opens the browser's security page, and passkey sign-in is hidden there. Signing a signed-out account in again from the app's sign-in page now uses that account's own server instead of the app's default one. Passkey prompts and step-up requests that never answer now end with a clear message instead of waiting forever.
- Updated dependencies [f313a0e]
- Updated dependencies [6813960]
- Updated dependencies [9188c1d]
- Updated dependencies [bd21ead]
- Updated dependencies [3105a8b]
- Updated dependencies [a16189c]
  - @opengeni/sdk@6.18.0
  - @opengeni/agent-host@6.18.0

## 6.17.0

### Patch Changes

- Updated dependencies [43aa19d]
- Updated dependencies [deccb54]
- Updated dependencies [389de66]
- Updated dependencies [42ef2a2]
- Updated dependencies [241ce71]
  - @opengeni/sdk@6.17.0
  - @opengeni/agent-host@6.17.0

## 6.16.0

### Patch Changes

- Updated dependencies [86e5358]
  - @opengeni/sdk@6.16.0
  - @opengeni/agent-host@6.16.0

## 6.15.0

### Patch Changes

- Updated dependencies [708848c]
- Updated dependencies [60d067d]
- Updated dependencies [f92ff08]
- Updated dependencies [060c983]
- Updated dependencies [bf804ef]
- Updated dependencies [6a5023d]
- Updated dependencies [02ac654]
- Updated dependencies [b0fce89]
- Updated dependencies [9885d37]
- Updated dependencies [7a83f9b]
  - @opengeni/sdk@6.15.0
  - @opengeni/agent-host@6.15.0

## 6.14.0

### Minor Changes

- 904eae7: Dictation from anywhere now has one workspace of its own. Settings → Dictation gains a Workspace row (shown when the person can use more than one workspace), and every shortcut dictation goes to that workspace and is billed to it, whichever workspace the window shows. The recorder runs outside the workspace screens, so switching workspace mid-dictation no longer stops it. When the person has left that workspace, voice input is off there, or it doesn't offer a shortcut's model, the setting says so on the row at fault and the popup offers "Open settings"; a dictation never falls back to another workspace. The desktop bridge's dictation settings carry the chosen workspace (`DesktopDictationWorkspace`).

### Patch Changes

- 91320a4: A page whose sign-in is gone now stops instead of polling on. A request refused because its sign-in expired, was revoked or its cookie lapsed answers HTTP 401 `unauthenticated` with `details.code` `session_missing` (no sign-in sent) or `session_expired` (a sign-in cookie or app credential that no longer signs anyone in); another credential that is not accepted, such as an API key, is `credential_invalid`. Route-rejection metrics and logs carry the same reason instead of `unclassified`. The web app hears the first such refusal, confirms with the session read, and leaves the signed-in app at once, so its polling and streams stop and the sign-in page shows; inside the desktop app the window's sign-in is renewed and the page reloads.

  The desktop app also stops its window being signed out while the app stays signed in. Its window shares the device's session, which is renewed at most once a day by whichever request comes first. When that was one of the app's own requests (it polls the inbox, also right after the computer wakes), the renewal never reached the window's cookie, so the cookie lapsed a week after it was last set. The app now sends its own requests with the window's cookies, and a request that renews the session returns the renewed window cookie with it.

  `@opengeni/contracts` adds `AUTHENTICATION_REQUIRED_REASONS`, `AuthenticationRequiredReason` and `isSignInLostRejection`. `@opengeni/core` adds `AuthenticationRequiredRefusal`. The app state's host can pass `subscribeSignInLost`.

- Updated dependencies [c976c87]
- Updated dependencies [904eae7]
- Updated dependencies [7c926f8]
  - @opengeni/sdk@6.14.0
  - @opengeni/agent-host@6.14.0

## 6.13.0

### Patch Changes

- Updated dependencies [1c7aa2a]
  - @opengeni/sdk@6.13.0
  - @opengeni/agent-host@6.13.0

## 6.12.0

### Patch Changes

- Updated dependencies [64fd53f]
- Updated dependencies [2e7c01e]
- Updated dependencies [281af3a]
- Updated dependencies [e9222e0]
- Updated dependencies [8cc1ddd]
- Updated dependencies [98938f0]
- Updated dependencies [3929153]
- Updated dependencies [2e1e9c6]
- Updated dependencies [2e749ad]
- Updated dependencies [fcdf7de]
- Updated dependencies [bee1e4c]
- Updated dependencies [65e1fb9]
- Updated dependencies [c0b9f88]
  - @opengeni/sdk@6.12.0
  - @opengeni/agent-host@6.12.0

## 6.11.0

### Patch Changes

- 635cc6b: A "connect this computer" link to a server the app has not used before now asks the person to approve that server, named in the dialog and defaulting to Cancel, before any sign-in starts. Links to the app's own or installed-from server, or to a server that already has an account in the app, work as before.
- 83399c2: The macOS install script no longer refuses to update when an iOS simulator is running an app with the same name: it only waits for the desktop app itself to close.
- 840a780: The desktop app now opens a link to any page of the web app, not only workspaces and sessions. Before, a connector sign-in started in the desktop app finished in the browser, and the browser's "Back to Opengeni" page handed the app the page it started on (for example a workspace's plugins page with the connection result in its address), but the app only read workspace and session links, so it just came forward on whatever page it was showing and never showed the result. Now the app opens that page, with its query kept, on the account for that server and workspace; a page on a server without an account here opens in the browser. `parseAppLink` takes a new `anyPage` option for apps that show the whole web app, and `AppWebPaths` gets an optional `workspaceOf` that reads the workspace any page belongs to (`OPENGENI_WEB_PATHS` reads `/workspaces/:id/…`). Without `anyPage` nothing changes, so phone apps still open those pages in the browser.
- Updated dependencies [9bb1b56]
- Updated dependencies [cd52481]
- Updated dependencies [7e92bda]
- Updated dependencies [71395d6]
- Updated dependencies [d8e2bbc]
- Updated dependencies [a505ce8]
- Updated dependencies [840a780]
- Updated dependencies [9d52126]
- Updated dependencies [2a02889]
- Updated dependencies [888aaf5]
- Updated dependencies [d677983]
- Updated dependencies [d96bc4d]
- Updated dependencies [7ab60df]
- Updated dependencies [e10e748]
- Updated dependencies [1b8dc89]
- Updated dependencies [7d86f8b]
- Updated dependencies [3f64150]
- Updated dependencies [486e0bf]
- Updated dependencies [cd349e6]
- Updated dependencies [ba482ea]
- Updated dependencies [6abf872]
- Updated dependencies [b1b8f58]
- Updated dependencies [6d81049]
- Updated dependencies [57748cf]
- Updated dependencies [3b81d9b]
- Updated dependencies [d355388]
- Updated dependencies [42cd370]
- Updated dependencies [d8e2bbc]
- Updated dependencies [b9523c1]
- Updated dependencies [cf9358a]
  - @opengeni/sdk@6.11.0
  - @opengeni/agent-host@6.11.0

## 6.10.0

### Patch Changes

- c19768e: Not now on the desktop app's meeting card now ends the question for the whole call. An app that drops the microphone for a while, for example when muted or switching devices, is no longer asked about again. Inside a calendar meeting the question doesn't come back until the meeting ends. Outside one, it comes back only after the app has been off the microphone for five minutes. Not now on a call that started shortly before a calendar meeting also covers that meeting, so its "Join and start recording" reminder no longer appears for a meeting the person is already in. The card no longer holds itself up after Not now. Chromium replays the pointer onto a window shown again, which made the next card never time out. The pointer's position now comes from the main process, so a card holds only once the pointer moves onto it. Escape closes the question like Not now does, and a card window closed from outside counts as Not now. `MeetingPromptCard` takes an optional `pointerMs`.
- b5201d5: Dependency security updates: sharp 0.35.5 (bundled libvips fixes), Electron 44.10.1, @azure/msal-node 7.1.2, undici 6.29.1, @grpc/grpc-js 1.14.7, and patched transitive versions of dompurify, ip-address, js-yaml, proxy-addr, fast-uri, seroval, follow-redirects and body-parser. This clears the critical and most high advisories reported by `bun audit` for server and desktop code.
- 15763a2: Stop recording on the desktop meeting card now stops the recording in the account where it started, even while the window shows another account. Before, the stop could go to the account on screen, which ignored it, and the meeting kept recording. If a recording hasn't stopped a few seconds after Stop, the app shows its account, asks it again and logs this. Meeting detection, system audio and dictation now forget a page only when it really leaves its document (a committed navigation, an error page or a lost renderer), not when a navigation starts and is cancelled, such as a link opened in the browser. With several accounts, the stop card names the account that records and the account menu marks it.

  API: `MeetingDetection` and `createMeetingDetection` take optional `revealPage`, `describePage`, `recordingChanged` and `stopConfirmMs`. `MeetingDetection` adds `isRecording()`. The stop prompt has an optional `where`, `MeetingWords` an optional `callEndedIn` and `DesktopAccount` an optional `recording`. Code that declares a `Required<MeetingWords>` object must now include `callEndedIn`.

- f2b5205: Picking the wrong account no longer forces a sign-in. In the phone app, picking a signed-out account opens its sign-in over the account in use, so Cancel goes back. The account menus mark signed-out accounts. When the account in use is signed out, the sign-in screen lists the other accounts, so one tap returns to a signed-in one. In the desktop app, Cancel on the sign-in page returns to the account you came from, not the first signed-in one.
- Updated dependencies [b72f388]
- Updated dependencies [c9e5547]
- Updated dependencies [1fd358c]
- Updated dependencies [fb37d99]
- Updated dependencies [f619179]
- Updated dependencies [6900fce]
- Updated dependencies [15763a2]
- Updated dependencies [e551a50]
- Updated dependencies [f45ab2f]
- Updated dependencies [9cf9b58]
- Updated dependencies [d717b72]
  - @opengeni/agent-host@6.10.0
  - @opengeni/sdk@6.10.0

## 6.9.0

### Minor Changes

- 8572155: The desktop app can remind you about a minute before a calendar meeting with a Google Meet, Zoom, Teams or Webex link: a card in the corner says "<title> · Starts in 1 min" with Join and start recording, which opens the meeting and records it, named after the calendar event. While another meeting is being recorded it offers Join and record this one. Only the active account reminds, each meeting once, and Settings → Computer use → Voice has a switch for it, with a link to connect a calendar when none is.

  New `GET /v1/workspaces/:workspaceId/upcoming-meetings` lists the caller's own meetings about to start with their join links (`listUpcomingMeetings` in the SDK). Creating a recording accepts `calendarEvent` (`{ provider, id }`), which names it after that event and is kept in `metadata.calendarEvent`. `createMeetingDetection` takes a `calendar` option and has `accountChanged()`, `refreshCalendar()` and `shutdown()`.

### Patch Changes

- Updated dependencies [f1c6437]
- Updated dependencies [8572155]
- Updated dependencies [54bf495]
  - @opengeni/sdk@6.9.0
  - @opengeni/agent-host@6.9.0

## 6.8.0

### Patch Changes

- Updated dependencies [feaecf8]
  - @opengeni/sdk@6.8.0
  - @opengeni/agent-host@6.8.0

## 6.7.0

### Minor Changes

- cb37e4d: A meeting being recorded shows in the desktop app's menu bar (the tray on Windows and Linux). While one records, the icon becomes a recording badge (a dictation under way still shows its own icon first), and the menu starts with the meeting: whether it records or is paused, for how long, its name (or when it started), and the account it records in when the window shows another. "Open Live Transcript" brings that account up and opens the meeting; "Stop Recording" stops it. Nothing about meetings shows while none records. `DesktopMeetingDetection.setRecording()` takes an optional `DesktopRecordingMeeting` (title, recorded time, paused), and `DesktopMeetingRequest` adds `{ kind: "open" }`, sent only to a page that described its recording. The meeting recorder in `@opengeni/react` describes its recording and opens it on `open`. `MeetingDetection` adds `recording()`, `onRecording()`, `openRecording()` and `stopRecording()`.

### Patch Changes

- cf35731: Only the owner of a personal (Only me) login can approve an action that runs on it. An approval runs on the accounts its message froze, so before this any member, workspace API key or Slack click by someone else could make an action happen as another person. The owner's personal API key and `asUser` tokens count as the owner. Approving such an action as anyone else now answers 403 with `details.code: "APPROVAL_REQUIRES_ACCOUNT_OWNER"` and a message naming who can approve (the SDK adds `isApprovalRequiresAccountOwnerError` and `APPROVAL_REQUIRES_ACCOUNT_OWNER_CODE`); declining stays open to anyone who can control the chat, and actions on workspace logins keep their ordinary rules. A tool review adds the optional `approvedBy` ("you" or "account_owner") and `accountOwnerLabel` fields, and the review card says who can approve, or tells the owner in a shared chat that the decision is theirs. Slack cards for anyone else offer only Decline, and the desktop and mobile apps show or route a refused approval instead of failing.
- Updated dependencies [c08233e]
- Updated dependencies [cb37e4d]
- Updated dependencies [0d04cf4]
- Updated dependencies [cf35731]
  - @opengeni/sdk@6.7.0
  - @opengeni/agent-host@6.7.0

## 6.6.0

### Minor Changes

- 2c76a2a: Each desktop dictation shortcut can pick its own speech-to-text model, such as one for English and another for Norwegian. The client config lists the models a dictation can use (`voiceInput.models`), a dictation recording may name its `providerId` and `model`, and it is then heard by exactly that model with no fallback to another provider. Escape no longer cancels a dictation, on the desktop or in the composer: only the Cancel button and the cancel shortcut do, so a stray Escape never loses speech or is taken from the app being typed in. The dictation window no longer draws a drop shadow around its pill.

### Patch Changes

- Updated dependencies [fb49abf]
- Updated dependencies [2c76a2a]
- Updated dependencies [09bc485]
- Updated dependencies [3cb05f9]
  - @opengeni/sdk@6.6.0
  - @opengeni/agent-host@6.6.0

## 6.5.1

### Minor Changes

- a977392: Dictation shows in the menu bar (the tray on Windows and Linux). While a dictation starts, listens, transcribes or has failed, the icon changes to match (a microphone, a record button, moving sound bars, a warning sign; a brief check when the text is delivered), and the tooltip and the first menu line say how it is going. The menu starts each dictation shortcut, showing its keys, and copies the last dictation again; while dictating it offers Finish and Cancel, and after a failure Retry (when possible) and Dismiss. The menu bar item now stays while dictation is on, even when this computer isn't connected. `Dictation` adds `activity()`, `onActivity()`, `menu()` and `menuAction()`.

### Patch Changes

- 8811409: The dictation pill and the meeting card no longer stop appearing after their page's process is killed or hangs, for example when the system reclaims memory. A window whose page is gone, hangs, fails to render or doesn't answer within five seconds is thrown away and built again (once) showing the current state, and the failure is logged instead of being swallowed. `DictationHud` and `MeetingPromptCard` take an optional `log`.
- Updated dependencies [7a9c492]
- Updated dependencies [e4484f1]
- Updated dependencies [7f3d037]
- Updated dependencies [f4f82c0]
- Updated dependencies [317fb4d]
- Updated dependencies [033cd63]
- Updated dependencies [b18bd6c]
- Updated dependencies [83ccc2b]
- Updated dependencies [da9b7e5]
- Updated dependencies [0f7f559]
- Updated dependencies [0f7f559]
- Updated dependencies [de8fc61]
- Updated dependencies [dd7759c]
- Updated dependencies [4682263]
- Updated dependencies [52c8c3b]
- Updated dependencies [abb4af1]
- Updated dependencies [86e35f1]
- Updated dependencies [0f7f559]
  - @opengeni/sdk@6.5.0
  - @opengeni/agent-host@6.5.0

## 6.4.0

### Minor Changes

- 0d409a7: Desktop meeting detection can record calls without asking. With the new "Record without asking" switch on (off by default), a call in a call app starts recording by itself, a card in the corner says so with a Stop recording button, and the recording stops when the call ends. A meeting in a browser still asks first. `DesktopMeetingDetectionStatus` gains `autoRecord`, `update` accepts it, and `MeetingWords` gains the optional `recordingStarted`, `callRecording` and `ok`, which fall back to English.

### Patch Changes

- Updated dependencies [92f419c]
- Updated dependencies [bc5c6d5]
- Updated dependencies [b4e780e]
- Updated dependencies [ace882b]
- Updated dependencies [dcb2352]
- Updated dependencies [f3e6835]
- Updated dependencies [0b19c29]
- Updated dependencies [b098518]
- Updated dependencies [a853c7a]
- Updated dependencies [a99a7d6]
- Updated dependencies [c2f978b]
- Updated dependencies [c59d7f8]
- Updated dependencies [237329e]
- Updated dependencies [bf3cf84]
- Updated dependencies [d55f740]
- Updated dependencies [0d409a7]
- Updated dependencies [cf9415d]
- Updated dependencies [4bd54f1]
- Updated dependencies [3b9a997]
- Updated dependencies [1efa378]
- Updated dependencies [237329e]
- Updated dependencies [af8a173]
  - @opengeni/sdk@6.4.0
  - @opengeni/agent-host@6.4.0

## 6.3.1

### Patch Changes

- d010825: In the macOS app, the sidebar toggle and a chat's header now sit on the same line as the traffic lights, also with desktop apps from before the new top bar (0.1.33 and older), whose traffic lights sit lower, and when the page is zoomed. At a large zoom, where they don't fit above and below that line, they start at the top of the window instead of being cut off. The desktop bridge adds `windowBarHeight` and `zoomFactor()`.
- Updated dependencies [d5db2de]
- Updated dependencies [d91058a]
- Updated dependencies [32bc3e9]
- Updated dependencies [d872b12]
- Updated dependencies [d010825]
- Updated dependencies [c35704f]
- Updated dependencies [c0b945b]
- Updated dependencies [d0295f8]
- Updated dependencies [f4ad926]
- Updated dependencies [a550481]
- Updated dependencies [1afdda0]
  - @opengeni/sdk@6.3.0
  - @opengeni/agent-host@6.3.0

## 6.2.1

### Patch Changes

- Updated dependencies [cbfd911]
- Updated dependencies [7c94b6e]
  - @opengeni/sdk@6.2.0
  - @opengeni/agent-host@6.2.0

## 6.1.1

### Patch Changes

- Updated dependencies [0422c7b]
- Updated dependencies [6573dc7]
- Updated dependencies [9cf4bc0]
  - @opengeni/sdk@6.1.0
  - @opengeni/agent-host@6.1.0

## 6.0.2

### Minor Changes

- 1271da5: Cancel throws a dictation away. Cancel, Escape and the phone's cancel now delete the dictation under way, while it records or while it is being transcribed, so no composer offers it again. Before, speech longer than a few seconds was kept and the composer offered it later. A dictation an earlier page left only stops being retried when cancelled, and dictations that fail are still kept and offered as before.

  The desktop app keeps a cancelled dictation's speech in Recent dictations, marked "Cancelled, not transcribed", to play or transcribe again there; the retry shortcut transcribes it and types it. `useVoiceInput` gives `onAudio` the cancelled copy with `cancelled: true`, the `cancelled` desktop dictation report carries its `audio`, and history entries have `cancelled: true` until they are transcribed again.

  `useVoiceInput` has a new `setAside()` for interruptions other than the person's Cancel, such as live voice taking over or another chat opening: capture stops and the speech stays saved to insert later, as `cancel()` did before. The composer's cancel button reads "Discard dictation".

### Patch Changes

- f0708a1: The desktop app has a thin bar across the top of the window for the window controls: the macOS traffic lights (and the wider badge macOS shows while the window is shared or recorded) and the Windows caption buttons. The page starts below it, so nothing is drawn under the controls in any layout, and the collapsed rail stays narrow.

  - `@opengeni/desktop`: the macOS traffic lights are centred in the 44px bar, and the Windows caption buttons are 44px tall.
  - `@opengeni/react`: the session rail keeps its brand row on every platform. Layers that fill the window (a full-window Site or panel, the image viewer, side sheets) carry `data-window-layer`, so a host can start them below its own window bar. `windowControlsInPage` is deprecated.

- b130649: Desktop dictation: the first shortcut now hears the app's language even when the app only learns it after sign-in. `createDesktopDictation` reads its settings each time instead of once at startup, and its `language` option can be a function, so until the person saves a choice the first shortcut follows the language the app reports. Before, an app that started before sign-in kept the computer's language, so a Norwegian account on an English Mac dictated in English.
- 4b1a292: The dictation pill's clock now stops when the pill goes away. After a dictation was cancelled or finished, the hidden pill kept its recording clock ticking four times a second until the next dictation, which kept the app waking up for nothing. Hiding the pill now empties it as well.
- 6f096c8: On macOS, dictation from anywhere now types the text every time. The app pastes the text with Command-V, and the helper used to press and release the keys in the same instant and quit straight away, which macOS sometimes dropped: on a real Mac about one dictation in five was transcribed and kept in Recent dictations but never typed. The helper now holds the keys for a moment, as a person would, and waits briefly before it quits; twenty pastes in a row all landed.
- e669e43: Turning on computer use in a workspace that uses a connection made in another workspace now reconnects it when the server stopped accepting its sign-in, as it already did for a connection made in the same workspace. While that workspace still lists the computer, it is connected again there, since the server keeps one live connection of a personal computer, and every workspace that used it keeps using it. A computer removed where it was made is never put back there, and one the person can no longer set up there is set up in this workspace instead. The menu bar now says the computer needs reconnecting, with **Reconnect This Computer…**, instead of "connecting…" forever. `ThisComputer.summary()` gains `needsReconnect`.
- Updated dependencies [d7fb082]
- Updated dependencies [44ba53b]
- Updated dependencies [f385091]
- Updated dependencies [7a5395e]
- Updated dependencies [1ea8bd6]
- Updated dependencies [aa6b340]
- Updated dependencies [f2e1953]
- Updated dependencies [12b773f]
- Updated dependencies [1271da5]
- Updated dependencies [f6c6c0f]
- Updated dependencies [dfc7190]
- Updated dependencies [09972b5]
- Updated dependencies [cebc433]
- Updated dependencies [0ba40f0]
- Updated dependencies [449bcae]
- Updated dependencies [37538aa]
- Updated dependencies [c6ba725]
- Updated dependencies [5a3ed41]
- Updated dependencies [a02dca4]
- Updated dependencies [60c6c56]
- Updated dependencies [6c5a6b5]
- Updated dependencies [e669e43]
- Updated dependencies [accee33]
- Updated dependencies [399757b]
- Updated dependencies [ce001ee]
- Updated dependencies [3c0113c]
- Updated dependencies [71bcf11]
- Updated dependencies [a744c56]
- Updated dependencies [a895f0b]
- Updated dependencies [ad1dc82]
- Updated dependencies [670913f]
- Updated dependencies [3aaf6ed]
- Updated dependencies [77f483f]
- Updated dependencies [a1e75dc]
  - @opengeni/agent-host@6.0.0
  - @opengeni/sdk@6.0.0

## 5.5.1

### Minor Changes

- 9180cf8: Dictation from anywhere in the desktop app: press a shortcut in any app, speak, press it again (or hold it while speaking), and the text is typed where the cursor is. Each shortcut can have its own language; on macOS a shortcut can be modifier keys alone (Control and Fn by default).

  - `@opengeni/desktop/dictation`: the main-process controller (`createDesktopDictation`, `Dictation`), which watches the shortcuts, shows a small progress window at the bottom of the screen, and types the text by pasting it and putting the clipboard back (macOS with Accessibility, Windows through PowerShell, Linux through xdotool, wtype or ydotool), or only copies it. It keeps the last 50 texts on the computer. `words` puts its small window in the app's language (`ENGLISH_DICTATION_WORDS` by default), and `language` sets what the first shortcut hears until the person picks another (it detects the language by default); the status names problems by code (`shortcutErrors[].problem`, `paste.blocker`) for the page to translate. `handleDictationIpc` answers the page; `@opengeni/desktop/preload/dictation` exports `exposeDictation()`, which defines `window.opengeniDictation` for apps that aren't the Opengeni desktop shell.
  - `@opengeni/react/desktop-dictation`: `DesktopDictationHost` records and transcribes for the shortcut on a signed-in page with the workspace's voice input, so each dictation is an ordinary dictation recording (a failed one offers Retry, a dismissed one stays saved for the composer). `DesktopDictationSettings` is the stock settings UI and `useDesktopDictation` the hook under it; `desktopShortcutLabel` and `acceleratorFromKey` name and record shortcuts.
  - `useVoiceInput` takes `recover: false` for a host that dictates somewhere else, and returns `release()`, which lets go of the current dictation without deleting it.
  - `@opengeni/sdk/desktop-bridge`: the `dictation` capability, the `DesktopDictation*` types, `getDesktopDictation()` and `DESKTOP_DICTATION_GLOBAL`.

- 1908715: Dictation listens for a vocabulary, and dictation from anywhere keeps each dictation's speech to play and transcribe again.

  - A dictation recording's `transcription` takes `keyterms` as well as `language`. The worker passes them to the voice input model when it takes keyterms: ElevenLabs Scribe and Azure Speech as keyterms, OpenAI and Azure OpenAI as the prompt (their text models now report `keyterms: true`, so meetings on them listen for keyterms too).
  - `useVoiceInput` takes `keyterms` and `onAudio`, which hands over each dictation's microphone audio with its text, and returns `transcribe(blob)` to transcribe audio kept earlier as a new dictation.
  - `@opengeni/sdk/recordings`: `uploadRecordingAudio()` uploads finished audio as a one-track recording.
  - `@opengeni/desktop/dictation`: settings gain `vocabulary`, `retryShortcut` (transcribes the last dictation again and types it) and `cancelShortcut`; the status reports `actionShortcutErrors`. The history keeps each dictation's speech on the computer (private to the person, deleted with the history), and `historyAudio(id)` and `transcribeAgain(id)` play and re-transcribe it. While dictation is on, the app opens at login.
  - `DesktopDictationSettings` offers the vocabulary, the retry and cancel shortcuts, and Play and Transcribe again on each recent dictation.

- cc59c02: The desktop app asks whether to record a call on a card of its own in the top right corner of the screen, instead of in a system notification. Focus and Do Not Disturb hid the notification, so a person in a call often never saw the question. The card shows above full-screen apps on every desktop and space, never takes the keyboard from the call, and has two buttons: Record and Not now (or Stop recording and Keep recording when the recorded call ends). A question to record goes away after 45 seconds unless the pointer is on it; a question to stop stays until answered. Closing or ignoring a question no longer holds back the next call's. Each question and its outcome is written, with the call app's id and the time only, to `meeting-detection.log` in the app's logs folder.

  Any Electron app that shows Opengeni's meetings can now offer this too. `@opengeni/desktop/meeting-detection` exports `createMeetingDetection` and `handleMeetingDetectionIpc` (with the card's words, so an app can show them in its own language), and `@opengeni/desktop/preload/meeting-detection` exports `exposeMeetingDetection()`, which defines `window.opengeniMeetingDetection`. The meeting recorder uses it when the Opengeni desktop bridge is absent (`getDesktopMeetingDetection` in `@opengeni/sdk/desktop-bridge`). A choice now waits up to a minute for the page to listen, so choosing Record while the window is closed still starts recording once it opens, and Stop recording goes to the page that records.

### Patch Changes

- Updated dependencies [fa7516a]
- Updated dependencies [f23588a]
- Updated dependencies [e555018]
- Updated dependencies [22b129b]
- Updated dependencies [9180cf8]
- Updated dependencies [1908715]
- Updated dependencies [cc59c02]
- Updated dependencies [4a86d4d]
- Updated dependencies [8382bdb]
- Updated dependencies [a18a2e2]
- Updated dependencies [b56bf3f]
- Updated dependencies [031e173]
  - @opengeni/sdk@5.5.0
  - @opengeni/agent-host@5.5.0

## 5.4.2

### Patch Changes

- a671e98: Recording computer audio no longer fails while macOS asks for permission. The first time a meeting recording includes computer audio, macOS asks for System Audio Recording permission and the capture waits for the answer. The app used to give up after 10 seconds, so anyone who took longer to answer saw "Recording computer audio stopped unexpectedly". The audio capture helper now says when macOS is asking (`{"event":"awaiting_permission"}`), and the app waits for the answer however long it takes, as the microphone prompt does. When the person chooses Don't Allow, the start now fails as not allowed instead of recording only silence. Both fixes need the audio capture helper from this release; with an older helper, nothing changes.
- 3d298e6: On Windows, a desktop app run from source now uses its own app ID (the packaged ID plus `.dev`). Sharing the installed app's ID left two Start-menu shortcuts with one ID, so Windows could show the installed app's notifications under "Electron" and open the development build when one was clicked.
- 415c32b: Any Electron app that shows Opengeni's meetings can now record the computer's audio, which includes the other people in a call, as its own track, the way the Opengeni desktop app does. `@opengeni/desktop/system-audio` exports `handleSystemAudioIpc` and `systemAudioHelperName` next to `SystemAudioCaptures`, and its `channels` option is now optional. `@opengeni/desktop/preload/system-audio` exports `exposeSystemAudio()`, which defines `window.opengeniSystemAudio`. The meeting recorder uses that global when the Opengeni desktop bridge is absent (`getDesktopSystemAudio` in `@opengeni/sdk/desktop-bridge`). Each desktop release attaches the helper binaries (`opengeni-audio-capture-<os>-<arch>`), and `SHA256SUMS` covers them. Inside an Electron app that can't record computer audio, the recorder no longer offers a browser tab's audio, because Electron has no share picker of its own and choosing it only failed.
- 4641312: Turning on Computer use in a second workspace no longer fails with "this machine was first connected as a personal machine from another workspace". When the computer's existing connection was made without screen control, the app now turns screen control on for that connection (where it was made) and lets agents in the new workspace use it, instead of setting the computer up anew, which the server refuses for a person's own computer. On the server, a personal computer that was removed can now be connected again from any workspace its owner uses; before, it could only come back in the workspace it was first connected from.
- Updated dependencies [d649005]
- Updated dependencies [5aa883b]
- Updated dependencies [4488c59]
- Updated dependencies [3ee89da]
- Updated dependencies [f6298be]
- Updated dependencies [415c32b]
- Updated dependencies [53e1fe5]
- Updated dependencies [d30a243]
- Updated dependencies [de7087a]
- Updated dependencies [a2ae2ce]
- Updated dependencies [96502c5]
- Updated dependencies [4641312]
- Updated dependencies [1320698]
- Updated dependencies [936d9e0]
- Updated dependencies [4651b0d]
  - @opengeni/sdk@5.4.0
  - @opengeni/agent-host@5.4.0

## 5.3.1

### Minor Changes

- 3b9f0e5: The desktop app notices calls. When Zoom, Teams, Slack, Webex, FaceTime, Discord or a meeting in a browser starts using the microphone, a notification offers to record it; when the recorded call ends, another offers to stop. The bundled audio helper reports which processes use a microphone (`--watch-microphone`) on macOS 14 and later, Windows and Linux with PipeWire or PulseAudio, without asking for any permission. Pages get the new `meetingDetection` capability: `status()`, `update({ enabled })`, `setRecording()`, `onRequest()` and `onChange()`. The switch is on by default and stored per computer.
- c992791: Record other apps' audio in desktop meeting recordings. The desktop app ships a small native helper that captures what the computer plays, apart from the app's own sounds: a Core Audio process tap on macOS 14.2 and later, WASAPI process loopback on Windows 10 2004 and later, and the PulseAudio or PipeWire default monitor on Linux. `@opengeni/desktop` runs it per page and streams its samples over the new `systemAudio` bridge capability, and stops it when the page navigates away, closes or the app quits.

  `@opengeni/sdk` adds `desktopSystemAudioSource`, which turns those samples into a `MediaStreamTrack` the recorder records as its own track, `displaySystemAudioSource` for the browser's shared tab or screen audio, and `defaultSystemAudioSource`, which picks the desktop helper when the app offers it. `RecorderOptions.systemAudioSource` overrides the choice, `RecorderPlatform.systemAudioKind` says which one a recorder uses, and capture failures are reported as the exported `RecorderCaptureError`. `useRecorder` from `@opengeni/react/recordings` exposes `systemAudioKind`.

- c194abb: The desktop app has a Settings → Computer use page that shows, in one place, what Opengeni may do on the computer. The Computer use switch comes first; under it are control the screen (with Screen Recording, Accessibility and Input Monitoring), Google Chrome through the Opengeni Browser extension, the Desktop, Documents and Downloads folders and the Excel add-in, then App-shots and the microphone. Each row has one switch or one action. Turning a switch on asks the system for its permissions in the same step, one after another as each is allowed, or opens the exact System Settings pane when macOS needs the person to change it there, and the row shows Allowed when they come back. A permission the person hasn't allowed is a calm line naming what's missing, not an error, with one Open System Settings action for the page (on the Computer use row, or the row's own for the microphone); red is only for real failures. Turning one off is enforced: with screen control off the app restarts its agent with `OPENGENI_AGENT_SCREEN_CONTROL=off`, and the agent then offers no desktop, reports no screen consent or macOS permission states, starts its browser controllers without a computer backend, asks for no grants, captures nothing and injects no input whatever the connection's consent says; with Chrome off the agent releases its Chrome native-messaging host and starts no attached-browser bridge; with the microphone off the app refuses every microphone request. The switches are on by default and persist in the app's data folder; a settings file that can't be read counts as everything off until a save replaces it (a damaged one is also copied to `.corrupt`). A save or restart that fails shows on its row. The desktop bridge gains `computerCapabilities`, and this-computer status gains `folders`. App-shots settings move from Settings → Machines to this page, which Machines now points to. The agent's `permissions` answer says it honours the screen-control switch; with an older agent the switch shows as unavailable. The `computer-use` page joins the client page list.
- 1534f12: Send feedback on web and in the desktop app attaches screenshots and context, like the phone app. The form offers **Take screenshot** (the desktop app takes a still of its own page without asking, and attaches one as the form opens; browsers use tab capture), **Add image** and paste, up to three images, each removable. `FeedbackDialog` takes `screenshots` and `reportContext`; `webFeedbackContext` (in `@opengeni/react/app/lib/feedback-capture`) reports web or desktop, versions, the page, browser, language, time zone, connection and the last error toasts, which `recordErrorToasts` (in `@opengeni/react/app/lib/recent-errors`) remembers. The desktop bridge gains the `captureWindow` capability and `appVersion`.

### Patch Changes

- dcbe25d: In the desktop app, the computer you're on is now **Computer use**: one on/off switch in Settings > Machines (and at the top of **Connect a machine**) instead of Turn on, Pause, Turn off and the old "Connecting …" card. It shows one state at a time: off (the same whether never set up, turned off, or removed from Machines), turning on, on, a calm "allow Opengeni in System Settings" line with **Open System Settings** while a macOS permission is still missing (not an error: files and commands work meanwhile), or a real problem in red with exactly one fix (**Sign in**, or **Try again** with the server's own message). Before, a computer removed from Machines kept saying "Connecting …" forever with "Couldn't reach the server" although the server had answered; now removal is detected and shows as off, and turning it on registers the computer again. Only a server that really can't be reached says so (new `ThisComputerErrorCode` values `removed` and `signed_out`; failed reads are classified by kind, and `ThisComputerDeps.readMachine` resolves null only when the server answered without the enrollment).

  Off is pause, so it survives restarts and keeps the registration. Turning on is the whole step: it resumes, re-registers or starts the agent as needed, then asks macOS for each missing permission in turn (the system prompt, or the exact System Settings list with the floating guide) and finishes by itself once they are granted; if the person comes back without allowing one, it stops asking until they choose **Open System Settings**. An agent already registered to the workspace from the web app's install command is adopted and shows as on with nothing to do; on macOS the app then runs that same agent as its own helper (same registration, its service turned off) when the app already holds the service's screen permissions or when a missing one is asked for, so one set of permissions, Opengeni's, covers app-shots and computer use. The service runs it again if the helper doesn't stay up, when the app quits, or at the next launch if the helper's program is gone, so the computer never has two agents or none. The sidebar shows a small notice only while computer use turns on, needs a permission, or has a problem. Inside the app, **Connect a machine** no longer offers downloads or **Open app and connect** for this computer; in a browser it is unchanged. `useThisComputer` gains `turnOn`, `turnOff`, `pending`, `asking` and `allowPermissions`; `ThisComputerStatus` gains `requestedPermissions`; `ThisComputerDeps` gains `hostServiceAgent` and `ThisComputer.summary()` gains `handsBackOnQuit`; `@opengeni/react/this-computer` exports `computerUseState`, `computerUsePermissionText` and `useComputerUse`, and the desktop app exports `DesktopComputerUseRow` and `useDesktopComputerUse`.

- 3a96b87: The page keeps keyboard focus when the window becomes active again. On macOS, after the app was hidden or the display slept, the page's first keystrokes were lost, so the first Control+Tab jumped straight to the next chat instead of showing the chat switcher.
- 3fcd8d9: Zoom In now works with ⌘+ (Ctrl++ on Windows and Linux) on keyboards with their own + key, such as Nordic and German ones. It used to answer only to ⌘=, which those keyboards type with Shift. ⌘= still works.
- 8bd2c99: macOS asks about fewer privacy permissions. The desktop window grants the microphone (dictation, voice chats and meeting recordings) but no longer the camera, refuses USB, serial, HID and Bluetooth devices, and turns off Web Bluetooth; the app's own local pages get no permissions. On a Connected Mac whose agent works from the home folder, code search skips Library, Music, Pictures, Movies and the Trash unless a path names them, and each of Desktop, Documents and Downloads until the owner has allowed the app to open it. Repository discovery does the same as a safeguard. The Connected Machine instructions tell the agent not to scan those folders unasked.
- Updated dependencies [1988e97]
- Updated dependencies [c5974ea]
- Updated dependencies [15b4701]
- Updated dependencies [e3782bb]
- Updated dependencies [eb30cb4]
- Updated dependencies [4c6bf32]
- Updated dependencies [f3d19a2]
- Updated dependencies [f6f112a]
- Updated dependencies [2dc5e41]
- Updated dependencies [6f6c356]
- Updated dependencies [cccd692]
- Updated dependencies [d6c7c4a]
- Updated dependencies [dca33ef]
- Updated dependencies [3b9f0e5]
- Updated dependencies [dcbe25d]
- Updated dependencies [31bca3c]
- Updated dependencies [1d5bc4e]
- Updated dependencies [6acfbd3]
- Updated dependencies [21e7ecf]
- Updated dependencies [fb90446]
- Updated dependencies [0826dfd]
- Updated dependencies [bd57ea7]
- Updated dependencies [c307566]
- Updated dependencies [a97c71b]
- Updated dependencies [8bd2c99]
- Updated dependencies [406d1b9]
- Updated dependencies [2c34440]
- Updated dependencies [c992791]
- Updated dependencies [87d1b8a]
- Updated dependencies [1cac78f]
- Updated dependencies [826b002]
- Updated dependencies [4998a79]
- Updated dependencies [4695d41]
- Updated dependencies [d6c7c4a]
- Updated dependencies [68b195d]
- Updated dependencies [f9f0607]
- Updated dependencies [75348a5]
- Updated dependencies [cc319f3]
- Updated dependencies [314522c]
- Updated dependencies [3b1d8c1]
- Updated dependencies [ee4df07]
- Updated dependencies [7d419e2]
- Updated dependencies [83682c3]
- Updated dependencies [a9809ee]
- Updated dependencies [acac580]
- Updated dependencies [f3d19a2]
- Updated dependencies [e509f04]
- Updated dependencies [34f54fe]
- Updated dependencies [4e44f04]
- Updated dependencies [b7a14bd]
- Updated dependencies [119f33d]
- Updated dependencies [c194abb]
- Updated dependencies [0383280]
- Updated dependencies [1534f12]
  - @opengeni/sdk@5.3.0
  - @opengeni/agent-host@5.3.0

## 5.2.1

### Patch Changes

- Updated dependencies [2d6484c]
  - @opengeni/sdk@5.2.0
  - @opengeni/agent-host@5.2.0

## 5.1.2

### Patch Changes

- Updated dependencies [5d377a7]
  - @opengeni/sdk@5.1.0
  - @opengeni/agent-host@5.1.0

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
- Updated dependencies [217ed52]
  - @opengeni/sdk@5.0.0
  - @opengeni/agent-host@5.0.0

## 4.8.0

### Patch Changes

- Updated dependencies [3089aaf]
- Updated dependencies [e2a641c]
  - @opengeni/sdk@4.8.0
  - @opengeni/agent-host@4.8.0

## 4.7.2

### Patch Changes

- Updated dependencies [c6499fc]
- Updated dependencies [a6a1dac]
  - @opengeni/sdk@4.7.2
  - @opengeni/agent-host@4.7.2

## 4.7.1

### Patch Changes

- @opengeni/agent-host@4.7.1
- @opengeni/sdk@4.7.1

## 4.7.0

### Patch Changes

- @opengeni/sdk@4.7.0
- @opengeni/agent-host@4.7.0

## 4.6.1

### Patch Changes

- Updated dependencies [e7ca55f]
  - @opengeni/sdk@4.6.0
  - @opengeni/agent-host@4.6.0

## 4.5.0

### Patch Changes

- Updated dependencies [f838cb7]
- Updated dependencies [debd64e]
- Updated dependencies [3e4426e]
- Updated dependencies [68c3907]
- Updated dependencies [e38f20d]
- Updated dependencies [e22eeca]
- Updated dependencies [4e8a749]
- Updated dependencies [d0bc2d6]
  - @opengeni/sdk@4.5.0
  - @opengeni/agent-host@4.5.0

## 4.4.1

### Minor Changes

- da48573: `@opengeni/desktop` is published to npm, so a product can build its own branded desktop app on the kit without copying it from this repository. The package ships compiled JavaScript and types for its entry points (`@opengeni/desktop`, `/contract`, `/mac-login-agent`, `/preload` and `/preload/welcome`), and the welcome pages sit next to the contract entry as before. It joins the other packages' shared version line.
- b58a428: The desktop kit now fits a product whose web app has its own routes and its own server.

  - `webPaths` in the desktop kit's config says where the product's web app shows a workspace, a session, the inbox and settings. The app reads links, reopens the last page and opens notifications and menu commands with it. `parseAppLink`, `parseComputerConnectLink` and `computerConnectUrl` take the same `AppWebPaths`; `OPENGENI_WEB_PATHS` is Opengeni's own web app and stays the default.
  - The "Open in app" handoff uses the app's own scheme: `parseAppLink(url, { scheme })`, `appHandoffUrl(url, scheme)` and `openInAppUrl(url, scheme)`.
  - `allowOtherServers: false` hides "Use another server" on the first-run page, and the app then signs in to its own server only. Its messages name the configured server instead of Opengeni's.
  - `agentPath`, `agentConfigDir` and `adoptStandaloneAgent` pass through to `ThisComputer`, so an app can keep its own agent apart from a separately installed one.

- a1a907c: A product can let its own branded build of the Opengeni Browser Chrome extension reach the person's agent. Set `browserExtensionIds` (Chrome's 32-letter extension IDs) in the desktop kit's config, or in `ThisComputer`'s options; the agent then lists those extensions next to Opengeni Browser in the Chrome Native Messaging host it registers. Standalone installs read the same list from `OPENGENI_AGENT_BROWSER_EXTENSION_IDS` when running `opengeni-agent service install`. This needs an agent built from this release or later.

### Patch Changes

- 335e275: Handle Open app and connect inside the desktop window through the existing account authorization and local consent flow instead of silently dropping the app link.
- 524ddde: The desktop app shows an Update button at the bottom of the sidebar as soon as it finds a new version. One click installs it: a downloaded update restarts the app at once, otherwise the download finishes and the app restarts by itself. The app now checks for updates every hour, and the desktop bridge gains an `updates` capability (state, install and change events).
- 0e3434e: The package entry is now `src/index.ts` (built to `dist/index.js`), like every other published Opengeni package, so the kit passes the publish checks. Imports from `@opengeni/desktop` are unchanged.
- 6e37e50: The desktop app reopens any page the product's `webPaths.match` recognizes, including pages whose address names no workspace (`match` returns `{ workspaceId: null, sessionId: null }`); the account keeps its last known workspace. Links to such pages still open in the browser.
- Updated dependencies [524ddde]
- Updated dependencies [b58a428]
- Updated dependencies [25d1500]
- Updated dependencies [dbc847f]
- Updated dependencies [d295544]
- Updated dependencies [614c744]
- Updated dependencies [a1a907c]
- Updated dependencies [81a516c]
- Updated dependencies [60e031c]
- Updated dependencies [9c0c6d1]
- Updated dependencies [84c8b32]
- Updated dependencies [84b1a18]
  - @opengeni/sdk@4.4.0
  - @opengeni/agent-host@4.4.0

## 0.3.0

### Minor Changes

- 0e135b2: Add a command menu and keyboard shortcuts. ⌘K (Ctrl+K on Windows and Linux) opens one list of chats and actions: recent chats, actions for the open chat (copy link, pin, rename, mark unread, archive) and general actions, with "Search messages" handing the query to full-history search. ⌘/ opens a cheat sheet of every shortcut. One action registry feeds the menu, the chat row and header menus, tooltips and the desktop menu bar, so a key or label is defined once. `@opengeni/react/ui/context-menu` exports `ContextMenuShortcut`, and the prebuilt `@opengeni/react/compiled.css` includes the new menu's styles.

  The SDK's desktop bridge adds the `menuActions` capability with `DesktopMenuAction` and `DesktopMenuSection`, so the desktop app builds its menu bar from the actions the page reports; older desktop builds keep their static menu. Chat title search matches every word of the query in any order, in the title or first message, instead of one literal substring.

- 2963eca: App-shots in the desktop app. When turned on in Settings → Machines, a shortcut (both Command keys on macOS by default) attaches the window you are looking at in another app to the chat you are using: a screenshot plus the window's app, title and the text it shows, including text scrolled out of view. Nothing is sent until you send it, and the attachment can be removed first. The agent receives the window's text as untrusted data inside that message only, so earlier turns stay unchanged. When your computer is connected to the workspace, the agent also learns which machine and window it was, so it can keep working in that window with computer tools; for a browser window it also gets the page address and the browser profile connected through the Opengeni extension, so it can continue in that tab with browser tools. Uploads accept an optional `appShot` description for image files (`uploadFile` in the SDK), and `useFileAttachments` gains `addAppShot`. macOS only for now; Windows and Linux plug into the same capture boundary.

### Patch Changes

- 687d3f9: App-shots work on macOS releases where `osascript` never calls a JavaScript `run` handler (macOS 26.2 among them). There the shortcut could not be set up, the permission check reported nothing, and captures failed. Each helper now calls its own entry point with its arguments.
- bc9a7f9: Connecting an account from the desktop app works again. Connect, GitHub and model sign-in buttons that open a sign-in window failed with "Allow popups to connect your account", because the app refused every new window. The app now accepts the blank window such a flow reserves, opens the provider's sign-in page in your browser, and the app picks up the finished connection by itself. Pages from the account's own server that a flow opens show as an app window.
- 427f2a5: Leave existing standalone agents untouched when the desktop app opens. Explicit
  signed-in setup reuses their service and signed installation, preserving macOS
  privacy grants. Service-backed pause/resume persists across logins; quitting the
  desktop does not stop the service. Permission guidance uses the running agent's
  reported grants rather than probing the desktop app. Existing agents require
  the matching native release with structured service inspection before management.
- Updated dependencies [49f2177]
- Updated dependencies [bb438b0]
- Updated dependencies [0e135b2]
- Updated dependencies [03947ed]
- Updated dependencies [bf39d5e]
- Updated dependencies [fda625e]
- Updated dependencies [2963eca]
- Updated dependencies [579239a]
- Updated dependencies [ffe09c2]
- Updated dependencies [1b57d74]
- Updated dependencies [277c99c]
- Updated dependencies [b20c9b2]
- Updated dependencies [70f0522]
- Updated dependencies [c236847]
- Updated dependencies [23fed2a]
- Updated dependencies [16781e5]
- Updated dependencies [7517fbc]
- Updated dependencies [6f150d1]
- Updated dependencies [9976132]
- Updated dependencies [427f2a5]
- Updated dependencies [724b529]
- Updated dependencies [2058cd3]
- Updated dependencies [3915617]
- Updated dependencies [908c0d3]
- Updated dependencies [4fadd37]
- Updated dependencies [9508318]
- Updated dependencies [b95784c]
- Updated dependencies [83a467d]
- Updated dependencies [b603f10]
- Updated dependencies [67262de]
  - @opengeni/sdk@4.3.0
  - @opengeni/agent-host@4.3.0

## 0.2.3

### Patch Changes

- Updated dependencies [641e179]
- Updated dependencies [8c38fe4]
- Updated dependencies [5252d01]
- Updated dependencies [e018445]
- Updated dependencies [47eeb80]
  - @opengeni/sdk@4.2.0
  - @opengeni/agent-host@4.2.0

## 0.2.2

### Patch Changes

- Updated dependencies [404e017]
  - @opengeni/sdk@4.1.2
  - @opengeni/agent-host@4.1.2

## 0.2.1

### Patch Changes

- Updated dependencies [afff3f9]
- Updated dependencies [04019de]
- Updated dependencies [57e3a3e]
- Updated dependencies [9be9a82]
  - @opengeni/sdk@4.1.0
  - @opengeni/agent-host@4.1.0

## 0.2.0

### Minor Changes

- e2e75c0: "Use this computer" is now a reusable kit, so any product's desktop app can let its agents work on the person's own computer the way the Opengeni desktop app does.

  - `@opengeni/agent-host` runs the connected-machine agent from a desktop app: it downloads and signature-checks the agent (or uses one bundled in a store package with `bundledAgent`), connects it with a personal enroll token, pauses and resumes it, and on macOS walks the person through Screen Recording, Accessibility and Input Monitoring with a guide window beside System Settings that names the app and ticks off each switch as it is turned on.
  - `@opengeni/sdk/this-computer` holds the shared shapes (status, permissions, error codes, the host interface) and `allowAgentsOnComputer`, which grants the person's agents standing use of their computer, so no chat has to ask again.
  - `@opengeni/react/this-computer` has the screens: the setup dialog (intro, download progress, one permission at a time, done), the sidebar offer, the settings panel with pause, resume and turn off, and the conversation card that turns this computer on from a chat inside the desktop app and, elsewhere, says whether the person's computer is ready or where to get the app. Every word is in the message catalog under `thisComputer.*`, so a product translates them, and names its own agent, with the rest of its text; the look follows the og design tokens, with the kit's own stylesheet in `@opengeni/react/this-computer.css`. What macOS itself calls things (its permission lists and buttons) is quoted in the Mac's own language: English is built in, and a host adds others with a `MacSystemNameCatalog`.
  - The Opengeni web app now uses these screens in the desktop app: the rail offer, a "This computer" panel on the Machines page, and "Use this computer" as the connected-machine card's action when the chat runs inside the desktop app.
  - Conversation steps that find machines, move onto one and back, and use its screen now read plainly ("Looked at the screen", "Typed “hello”") from catalog keys, and a deferred tool run through `tool_invoke` is shown as the tool it ran.

### Patch Changes

- 24b346d: Using this computer in a second workspace no longer fails. A person's own computer already serves every workspace they belong to on the same server, so connecting it in another workspace now reuses the existing connection and only lets the person's agents there use it, instead of setting it up again (which the server refuses). Turning it off in one workspace takes back only that workspace's standing permission (new `disallowAgentsOnComputer`) and keeps it on elsewhere; it is disconnected when the last workspace stops using it.
- Updated dependencies [2f6b8bd]
- Updated dependencies [f010292]
- Updated dependencies [9fb9db3]
- Updated dependencies [79ec9fd]
- Updated dependencies [6ab7b55]
- Updated dependencies [a22ed79]
- Updated dependencies [5b10fc9]
- Updated dependencies [e2e75c0]
- Updated dependencies [24b346d]
  - @opengeni/sdk@4.0.0
  - @opengeni/agent-host@4.0.0

## 0.1.7

### Patch Changes

- Updated dependencies [28844d8]
- Updated dependencies [ceaf911]
- Updated dependencies [60191f6]
- Updated dependencies [c594c1d]
- Updated dependencies [7998676]
- Updated dependencies [7998676]
  - @opengeni/sdk@3.4.0

## 0.1.6

### Patch Changes

- Updated dependencies [38ac98e]
  - @opengeni/sdk@3.3.0

## 0.1.5

### Patch Changes

- Updated dependencies [a0c35a1]
  - @opengeni/sdk@3.2.0

## 0.1.4

### Patch Changes

- 482d1ca: When the desktop app takes over the separate Mac agent app, screen control carries over. The app now lists the Screen Recording and Accessibility permissions to allow again, and says so once in a notification. Before, agents silently lost the use of the screen.
- 90266f0: Connecting this computer from the desktop app now lets your agents use it in your chats in that workspace, private and shared, without asking again in every chat; only turns you start can use it. An app installed by a server's install script suggests that server at first sign-in. Linux gets overlay scrollbars, the keyring is opened only when a credential is first read or stored, and the server address field comes before Continue when you use another server.
- a7197d8: The desktop app keeps checking for updates after one has downloaded, so an app that stays open for days moves on to the newest release instead of staying on the first update it found.
- Updated dependencies [17d61c6]
- Updated dependencies [74a259d]
  - @opengeni/sdk@3.1.0

## 0.1.3

### Patch Changes

- Updated dependencies [9a15dda]
- Updated dependencies [664368a]
- Updated dependencies [2077293]
- Updated dependencies [db3efc5]
- Updated dependencies [957f6ee]
- Updated dependencies [6339cec]
- Updated dependencies [37169cd]
  - @opengeni/sdk@3.0.0

## 0.1.2

### Patch Changes

- Updated dependencies [e8d18da]
  - @opengeni/sdk@2.0.1

## 0.1.1

### Patch Changes

- Updated dependencies [04ebc42]
- Updated dependencies [e03f1ff]
- Updated dependencies [055015d]
- Updated dependencies [1ee99c1]
- Updated dependencies [1756cfe]
- Updated dependencies [40e2542]
- Updated dependencies [4532435]
- Updated dependencies [851cbdc]
- Updated dependencies [496ce55]
- Updated dependencies [c08dfcd]
- Updated dependencies [3822e5f]
- Updated dependencies [3962da3]
- Updated dependencies [c4dd318]
- Updated dependencies [8017d94]
- Updated dependencies [121f6ed]
- Updated dependencies [5b4a738]
- Updated dependencies [334c470]
- Updated dependencies [96d7167]
- Updated dependencies [0c6f5c4]
- Updated dependencies [c13d080]
- Updated dependencies [810d1d9]
- Updated dependencies [8e7cb8d]
- Updated dependencies [945490f]
- Updated dependencies [4d8eb5e]
- Updated dependencies [8e878ac]
- Updated dependencies [9701372]
- Updated dependencies [da01634]
- Updated dependencies [ab3306a]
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
- Updated dependencies [945c247]
- Updated dependencies [6861501]
- Updated dependencies [a81a567]
- Updated dependencies [6861501]
- Updated dependencies [6861501]
- Updated dependencies [5441ac9]
- Updated dependencies [945c247]
- Updated dependencies [cb9e426]
- Updated dependencies [e8c3557]
- Updated dependencies [5cdfbaa]
- Updated dependencies [8cf9e0a]
- Updated dependencies [7852cda]
- Updated dependencies [726bdc1]
- Updated dependencies [11779ba]
- Updated dependencies [66b3026]
- Updated dependencies [844c089]
- Updated dependencies [a51c96e]
- Updated dependencies [7f3f19f]
- Updated dependencies [35fb6fd]
- Updated dependencies [35fb6fd]
- Updated dependencies [7bf1a02]
- Updated dependencies [a13bf1a]
- Updated dependencies [945c247]
- Updated dependencies [c676ae8]
- Updated dependencies [a91718c]
  - @opengeni/sdk@2.0.0
