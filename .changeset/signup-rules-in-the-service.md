---
"@opengeni/db": patch
"@opengeni/api-router": patch
---

A card that is recorded on a denied organization no longer clears a signup hold, whoever adds it. The signup rules (network velocity, denied network, email clusters) and the mail domain lists now run in the service instead of in SQL, with the same settings, evidence and holds. An evaluation is kept until something it depends on changes, at most 6 hours. The two database routines it uses are withheld from the runtime role in this release (migration 2163); a later release grants them, and until then the SQL rules decide as before.
