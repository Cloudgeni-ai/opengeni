---
"@opengeni/config": patch
---

Live model definitions: a new output limit alone no longer moves a compiled Claude model's compaction trigger to the generic default while that trigger still fits below the window minus the output limit. Custom-model writes are refused only for problems the custom model's own definition adds, not for a broken deployment definition of the same model. Code mode (`OPENGENI_MANAGED_MODELS_JSON`) refuses invalid model definitions at boot again; a database catalog still only warns at boot.
