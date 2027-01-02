---
"@opengeni/runtime": patch
---

The document-parsing Skill reads PDFs with `pdftotext -layout` instead of AnyDoc, which can put a PDF table's values on the wrong row. AnyDoc stays for the other formats, and for PDFs where `pdftotext` misses text.
