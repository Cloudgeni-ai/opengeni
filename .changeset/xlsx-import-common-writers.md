---
"@opengeni/artifact-tool": patch
---

Import Excel workbooks written by SheetJS and PyExcelerate. A macro-enabled type that is only a default for an extension no longer refuses a workbook when no part in the file uses it; files that hold macros are still refused, now including parts declared as macro sheets. Date validation rules with literal dates are read, and a rule that cannot be read is left out and listed instead of refusing the workbook. Text in CDATA sections of cell values is kept. Unknown elements inside sheet data are left out and no longer make the import slow, and exporting such a workbook after an edit is refused unless unsupported content is discarded; rows or cells in places the format does not allow are refused.
