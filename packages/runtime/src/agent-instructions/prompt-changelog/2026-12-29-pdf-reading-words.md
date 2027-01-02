# PDFs are read with `pdftotext`, not AnyDoc

Only the body of the `document-parsing` Skill changes. Its description, the system prompt and the
tool descriptions stay as they are, so the Skill index of running chats is not sent again. A chat
sees the new body the next time it reads the Skill.

AnyDoc can put a PDF table's values on the wrong row. In a public three-page fee list it labels the
fee for 0-80 square metres as the fee for 81-350. Both 0.1.8, which the sandbox images ship, and
0.2.5 do. `pdftotext -layout` had every row of that list right.

`pdftotext` has a weakness of its own: in one public set of drawings it left out about 89 % of the
words on fonts it can't map. It prints an error for them but still exits with 0. AnyDoc reads those
words, so rule 8 sends the agent there.

| Public file | AnyDoc 0.1.8 | `pdftotext -layout` 25.03 |
| --- | --- | --- |
| Zoning rules, 10 pages | 2,939 words | 2,944 words |
| Fee list, 3 pages | values on wrong rows | every row right |
| Statistics, 92 pages | headings shifted in some tables | the table compared was right |
| Drawings, 29 pages | 6,009 words | 648 words, with errors printed |
| Scan, 9 pages | refused, says it needs OCR | empty, no error |
| Partly scanned, 63 pages | refused | text on 62 pages |

Size in tokens:

| Text | GPT (o200k_base), before | now | Claude Opus 5.6, before | now |
| --- | --- | --- | --- | --- |
| The Skill | 464 | 596 | 767 | 948 |
| Fee list | 1,598 | 1,690 | 2,128 | 1,988 |
| Zoning rules | 7,268 | 7,375 | 11,451 | 11,540 |
| Statistics, all of it | 137,175 | 223,781 | 167,326 | 236,455 |

The columns are kept with spaces, so a long file of wide tables is larger than before. That is why
the Skill writes a long PDF to a file and searches it.

Not tried with a model.
