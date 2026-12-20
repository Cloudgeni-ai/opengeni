---
"@opengeni/db": patch
---

Restoring an archived chat that a schedule posted into no longer fails. The archive keeps a scheduled run's occurrence updates and the history they delivered, and the restore offered those rows to the insert again; PostgreSQL runs BEFORE INSERT triggers before `ON CONFLICT`, so the occurrence acceptance check refused them because their run had long finished, and the chat stayed read-only. The restore now inserts only the rows that are missing and leaves every acceptance check unchanged. Chats whose restore already failed are restored by the next retry or maintenance pass.
