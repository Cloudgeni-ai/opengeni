---
"@opengeni/events": patch
---

When the Connected Machine control signing key can't be read, the API and workers now stop with an error that names `OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY` and says what it must be, without any part of the key. Before, only the wrong kind of key had an error of its own, and it did not name the setting.
