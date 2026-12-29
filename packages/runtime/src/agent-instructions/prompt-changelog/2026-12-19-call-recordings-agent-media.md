# The chat's agent can fetch audio and frames from voice calls and dictations

A voice call's hand-off and a dictated message reach the chat's agent as text
only. When the exact sound or picture matters ("what's this error on my
screen", "how did I pronounce it"), the agent can now fetch just that stretch
of the call or dictation recording. Nothing is pushed with a hand-off, so a
chat that never fetches pays almost nothing. The system prompt is unchanged.

What the model sees, all new and all gated:

- Hand-off transcript lines from a recorded call start with their time on
  the call's clock (`[01:42] user: …`), the request is `<input at="01:42">`,
  and the hand-off's note gains one sentence: "Times (input at, [mm:ss]
  before a line) are when those words began on the call's clock." (about
  8 bytes a line and 90 bytes a hand-off). Calls without a recording are
  unchanged.
- A message with a recording behind it gets one reference line in its turn's
  operational notice: "[Opengeni recording reference] This hand-off came
  03:12 into voice call recording <id>, which has frames of what the caller
  showed; times in the hand-off are on the call's clock; fetch stretches with
  recording_audio or recording_frames." (about 270 bytes), or for a dictated
  message "[Opengeni recording reference] The person dictated this message
  and may have edited the text before sending, so the recording is what they
  actually said. Dictation recording: <id> (00:14); fetch stretches with
  recording_audio." (about 260 bytes; only on a model that takes audio).
  Each line names the tools the turn offers, so it stands on its own on a
  later turn, where the notice is only history.
- Once per chat (again only if a compaction dropped it), the first such
  message's notice is led by: "[Opengeni recordings] Voice calls and
  dictated messages in this chat are kept as short-lived recordings. When
  the exact sound or picture matters, fetch only the stretch you need with
  recording_audio and recording_frames: call the one you need by exact name
  through tool_invoke where you have it, otherwise load it once with
  tool_search by name. Pass the recording id and the times given with it
  (they are accurate to a few seconds, so leave a little margin); each tool
  states its cost and limits." (482 bytes; it names only the tools the turn
  offers.)
- Two deferred tools, never listed, ranked or grouped, so no request
  declares them until the agent loads one by exact name:
  `recording_audio` (description 496 bytes, schema 400) and
  `recording_frames` (description 562 bytes, schema 655). The audio tool is
  offered only where the model declares audio input and the route has
  evidence it takes audio in a tool result (today the OpenAI API Responses
  route); the frames tool where the model takes images. A chat without a
  tool search router gets neither and no notice, and so does a workspace
  that keeps no recording audio (`recordings.retention.audioDays` 0).
- A frames result can say a moment was unchanged since an earlier frame
  ("At 00:15: unchanged since the frame at 00:10."): capture skips frames
  that look the same as the last one uploaded.
- Where the workspace keeps recording audio for N days, an excerpt older
  than that is replaced in history by "[Audio excerpt <id> is no longer kept:
  this workspace's recording retention has passed.]" (or "[Frame <id> …]").
  That changes those earlier items once, when the retention passes; it is
  the workspace's own privacy choice.
- An older frames result whose images are omitted to save context gets the
  note "[An earlier image was omitted from the conversation to save context.
  To see these frames again, call recording_frames with {…}.]", the same
  pattern as `view_image`.

Cache: every new text is a new item of the turn that needs it, decided from
history before that turn; no earlier item, tool list or instruction changes.
Excerpt bytes are retained files inlined identically on every request.
