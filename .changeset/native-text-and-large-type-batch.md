---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

Chat and meetings read in the host's language and hold together at the largest text sizes:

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
