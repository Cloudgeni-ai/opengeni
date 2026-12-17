---
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/runtime": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

Agents can reach the right passage of a long Knowledge source. A `knowledge_search` card now says where its passage starts (`at`, the character offset `knowledge_get` accepts) and lists up to two further matching passages of the same entry in `more`. A card with an offset also names the revision that was searched (`revisionId`), which the reader passes to `knowledge_get` with the offset, so an entry republished between the search and the read cannot shift the text under it; a revision that is no longer readable is refused (`found: false`, `reason: "revision_not_readable"`) and never answered from another revision. `knowledge_get` takes `find`, a phrase or a few words, and returns where they occur in the entry and a page that starts at the first match; it reads the stored text, so it also works while the vector index is pending or search has fallen back to keywords. When the phrase occurs nowhere in the entry, `find` lists the places where the most of its words occur close together as whole words, in reading order, and `more` with an `offset` past the last match continues with exactly the matches one long listing would show next. A page opened by `find` leads with at most a quarter of `maxChars`, so the match starts inside even a short page, and no page starts or ends inside a surrogate pair. Reads without `find` return what they returned before.

Both agent search tools ask for up to three matching passages per entry (migration 2035, rolling); index chunks that share text with a passage already chosen do not count towards the three. HTTP and SDK lists and `knowledge_prepare_save` still return one excerpt per entry. `@opengeni/db` exports `KNOWLEDGE_SEARCH_MAX_PASSAGES` and the `passages` option of `listKnowledgeEntries`; `@opengeni/core` exports `readKnowledgeContent`, `findKnowledgePassages` and `knowledgeEntryNotFound`.
