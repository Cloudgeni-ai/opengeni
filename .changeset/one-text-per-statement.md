---
"@opengeni/db": patch
---

Database connections of one process share the text of a statement they all prepared, which saves about 1 MB of memory per connection.
