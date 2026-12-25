---
"@opengeni/contracts": patch
"@opengeni/artifact-tool": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/api-router": patch
"@opengeni/sdk": patch
"@opengeni/react": patch
---

Import Excel files that use formulas the editor can't hold. Those cells keep the value saved in the file and don't recalculate, and cells without a saved value stay empty. The editor and the agent's import result name both, and the API returns them as an optional `importFormulaValues`. Formulas that reach outside the workbook are still refused.
