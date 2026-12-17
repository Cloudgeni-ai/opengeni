---
"@opengeni/db": patch
---

Model-context snapshots can now be read when an instructions or tools field is stored as where its own request body holds it, instead of as a second copy. This release only adds the reader; writers keep storing every field as its value until every running release can read the new form.
