---
"@opengeni/documents": patch
"@opengeni/config": patch
"@opengeni/core": patch
---

Files in Knowledge are read more completely. A PDF page whose font doesn't name its characters keeps its stored text instead of only what OCR saw, text in pictures inside other objects of a page is read, and letters such as å no longer arrive as "Ã¥". `OPENGENI_DOCUMENT_OCR_LANGUAGES` (default `eng`) sets the languages scans and pictures are read in, and the worker image now has Norwegian data as well.
