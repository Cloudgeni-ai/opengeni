---
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A turn reaches the model sooner. When a turn is claimed, the provider catalog's database reads now run together on their one connection instead of one after another, start alongside the capability settings instead of after them, and run admission (usage limits, funding, allowance) starts as soon as the frozen policy and provider settings are read instead of after the session read. Every read and check is the same, and each failure still surfaces where it did before. `settingsWithModelProviderCredentials` accepts optional `preparedInputs`, used only when they were read with the same subscription and credential flags it derives.
