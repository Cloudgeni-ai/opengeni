---
"@opengeni/db": patch
---

A connected vault's field whose title ends in a number of its own is renamed when that number changes (`Tax (2022)` to `Tax (2023)`), so a reference written from the title the password manager shows reads that field. Before, it kept its earlier name. Numbers from 2 to 999 can also be a duplicate's, so a field keeps its name when it is retitled from `Key (2)` to `Key`, or trades such numbers while a `Key` is listed too, and so does a field with a title over 108 characters. The migration makes each connected vault list its items once more on its next sync, which corrects names kept that way.
