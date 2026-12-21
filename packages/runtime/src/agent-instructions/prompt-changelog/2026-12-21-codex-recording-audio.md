Codex GPT-6.3 Astra can now request audio from retained calls and dictations.
The subscription Responses route transcribed an inline MP3 in a tool result.
The base instructions and listed tool schemas change by zero bytes. Only new
recording references and the existing on-demand audio tool can add content;
the tool result carries the requested excerpt as `input_audio`. Earlier
recording notices are not re-rendered. Live calls keep their own voice model.
