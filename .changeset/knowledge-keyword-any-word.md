---
"@opengeni/db": patch
"@opengeni/core": patch
---

Knowledge keyword search finds entries that hold any meaningful word of the query, not only entries that hold every word. Entries holding more of the query's words, and rarer ones, rank first, and an entry matching the whole query or a quoted phrase always ranks above a partial match. Excluded words and phrases (`-staging`, `-"staging environment"`) exclude exactly what they name. Words that a thousand or more of the entries you may read hold still count for ranking but no longer pull every such entry into the search; that count includes only entries you may read, so entries you cannot see never change your results. Keyword search now finds its candidates through the full-text index instead of checking every keyword row, and the excerpt it returns is the passage holding the most, and rarest, query words. A keyword-search cursor from before this change asks you to refresh the results instead of continuing. Access rules, review views, evidence filtering and result fields are unchanged.
