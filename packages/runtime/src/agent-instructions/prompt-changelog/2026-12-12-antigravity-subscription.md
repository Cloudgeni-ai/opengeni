# Antigravity subscription request projection

The opt-in Gemini adapter sends the fixed leading instruction as
`systemInstruction`. Later updates stay in conversation order, even when
compaction retains them before the first user message. Otherwise replacing an
update during compaction could change the system prefix of the next request.

No sentence edits. Existing providers and the shared instruction text are
unchanged (0 bytes). Gemini tool declarations, signatures and results use its
native format; the adapter does not rewrite the stored conversation.
