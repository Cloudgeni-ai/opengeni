---
"@opengeni/artifact-tool": patch
---

Importing an Excel workbook with a very large amount of text now stops early and says the workbook is too large. This counts text that cells repeat and the text of data validation rules. Workbooks with validation on many cells also import faster.
