---
name: document-parsing
description: Extract readable Markdown from local Word, PowerPoint, Excel, OpenDocument, RTF, EPUB, CSV, and text-based PDF files using the preinstalled AnyDoc runtime.
license: MIT
metadata:
  runtime: anydoc@0.1.8
  upstream: https://github.com/firecrawl/anydoc
---

# Parse local documents

Use the preinstalled `anydoc` CLI when a task needs the contents of a local
office document, ebook, or CSV, and `pdftotext` for a PDF. This is read-only
extraction; it does not edit the source or replace Opengeni's durable artifact
tools.

```bash
anydoc report.docx
anydoc slides.pptx -o /tmp/slides.md
anydoc - --format csv < data-without-extension
pdftotext -layout report.pdf /tmp/report.txt
```

Rules:

1. AnyDoc inputs: `.doc`, `.docx`, `.docm`, `.odt`, `.rtf`, `.epub`,
   `.ppt`, `.pps`, `.pot`, `.pptx`, `.pptm`, `.ppsx`, `.ppsm`, `.odp`,
   `.xls`, `.xlsx`, `.xlsm`, `.xlsb`, `.ods`, and `.csv`.
2. Let AnyDoc detect the format from file content. Specify `--format` only for
   signature-less input such as CSV on stdin or a file without a useful name.
3. For large output, use `-o` and inspect only the relevant sections instead
   of streaming the whole document into model context.
4. Preserve the source file. AnyDoc output is a derived reading aid, not a new
   canonical document or editable artifact.
5. Scanned/image-only PDFs need OCR and are unsupported. Encrypted, malformed,
   or resource-limit failures must be reported rather than guessed around.
6. Never install or download AnyDoc at runtime. If `anydoc` is unavailable,
   report that the selected compute image lacks the parsing runtime.
7. Read a PDF with `pdftotext -layout`, which keeps each table row together.
   AnyDoc can put a PDF table's values on the wrong row. Write a long PDF to a
   file and search it there. `awk -v RS='\f' '/word/ {print NR}' /tmp/report.txt`
   gives the pages that contain a word, and
   `pdftotext -layout -f N -l N report.pdf -` gives page N.
8. `pdftotext` can miss text. If it prints errors, or pages come out empty, try
   `anydoc report.pdf`: it either finds the text or says that the PDF needs OCR.
   Don't take table values from it. Tell the user which pages you couldn't read.
