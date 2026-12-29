---
"@opengeni/runtime": patch
"@opengeni/api-router": patch
---

A model's `knowledge_search` cards now show more of the matching passage. The first results show their best passage whole (one index chunk, up to 1,200 code points each) until the response has spent 2,400 code points on such snippets; later results keep a 200-code-point snippet and further passages keep 120. A shortened snippet ends at a word boundary and the card says `truncated: true`, so the agent knows to read on with `knowledge_get`. Codemode, HTTP and SDK callers still receive the complete search result, and stored results are never reprojected.
