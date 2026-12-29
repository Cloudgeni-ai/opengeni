---
"@opengeni/sdk": patch
---

Old technical events of live chats, such as model request timings, can be moved from PostgreSQL to object storage after 14 days. It is off by default (`OPENGENI_TECHNICAL_EVENT_STORAGE`). Event lists and streams then step over them, as they already do for archived chats.
