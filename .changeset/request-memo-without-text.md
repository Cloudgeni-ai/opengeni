---
"@opengeni/db": patch
---

A running turn no longer keeps the full text of its latest model request between model calls. The worker kept it to store the next request's inspector snapshot faster; it now recognizes unchanged parts by their digests. For a long chat this frees several megabytes per running turn. What is stored is unchanged.
