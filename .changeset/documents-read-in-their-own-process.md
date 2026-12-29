---
"@opengeni/documents": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

Uploaded PDFs, Office files and images are now read in a separate process with limits on time, memory, disk and text, so one file can no longer slow down or stop the worker. Two files are read at once, at most one per workspace, instead of one at a time. A file that waits too long for its turn goes back in line instead of failing. A very large spreadsheet can take longer than before. While one is read a second time with more memory, other document work on that worker can wait, including speaker detection in recordings and PDF exports. A file that goes over the limits is refused with a clear message, and one whose reading was interrupted is read again. An API that reads files itself reads one at a time and asks for the others to be tried again in a moment.

For embedders: `DocumentParser.parse` accepts an optional `signal`, a parser can offer an optional `turn` to wait for its place, `createDocumentServices` accepts a memory budget and `oneAtATime`, and `runIsolatedProcess` is exported. The host needs Bun or Node as its executable; a compiled host reads files in its own process, as before.
