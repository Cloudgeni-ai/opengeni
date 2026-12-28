---
"@opengeni/sdk": patch
---

Large items of model history that a live chat no longer sends can be moved from PostgreSQL to object storage after 14 days. It is off by default (`OPENGENI_MODEL_HISTORY_STORAGE`). A fork that needs such items gets them back first.
