---
"@opengeni/db": patch
"@opengeni/core": patch
---

Knowledge keyword search finds entries that hold any meaningful word of the query, not only entries that hold every word. Entries holding more of the query's words, and rarer ones, rank first, and an entry matching the whole query or a quoted phrase ranks above a partial match. Words that thousands of entries hold still count for ranking but no longer pull every such entry into the search. Keyword search now finds its candidates through the full-text index instead of checking every keyword row, and the excerpt it returns is the passage holding the most, and rarest, query words. Access rules, review views, evidence filtering, result fields and pagination are unchanged.
