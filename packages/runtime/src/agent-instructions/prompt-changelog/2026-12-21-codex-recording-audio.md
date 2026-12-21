Codex GPT-6.3 Astra can now request audio from retained calls and dictations.
The subscription Responses route transcribed an inline MP3 in a tool result.
The base instructions and listed tool schemas change by zero bytes. Only new
recording references and the existing on-demand audio tool can add content;
the tool result carries the requested excerpt as `input_audio`. Earlier
recording notices are not re-rendered. Live calls keep their own voice model.
In the captured subscription fixture the first call handoff adds 55 bytes
over the frames-only notice, and a subsequent dictation adds another 594
bytes to the serialized prefix. The first ordinary request is identical.

An older excerpt inherited from direct Responses keeps that route's audio
and Codex's exact prior omission note, for retained and inline files alike.
The SDK filename versions new excerpts at creation and never goes on the
Responses wire. Pre-turn compaction now selects audio at model resolution,
so it sees the same retained excerpts as the chat rather than omitting them.
An already accepted pre-audio subscription turn keeps its original tools on
recovery. The next turn accepted with the audio definition gets the tool.
