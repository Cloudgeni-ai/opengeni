---
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/documents": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

Agents can keep PDF, Word and other files in Knowledge again when the API has no document parser, as in the hosted images: a worker reads the file. A request waits about 35 seconds; for a file that takes longer it answers that the file is still being read (HTTP 503, `retryable: true`, `details.code: "knowledge_file_reading"`), saves nothing, and saves the text when asked again. A file that can't be read is refused with the reason.

For embedders: `SessionWorkflowClient` has an optional `startKnowledgeFileRead`, and `DocumentParser` an optional `readsHere`. A host whose parser reads files itself works as before.

Several requests for the same file at the same moment share one saved entry; a request may be told to try again. Before, one of them could be told it had no access.
