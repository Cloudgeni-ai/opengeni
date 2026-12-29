---
"@opengeni/db": patch
---

A connected vault's field whose title ends in a number of its own is renamed when that number changes (`Tax (2022)` to `Tax (2023)`), so a reference written from the title the password manager shows reads that field. Before, it kept its earlier name. Numbers from 2 to 999 can also be a duplicate's, which a listing does not tell apart. So next to a field titled `Key`, a field titled `Key (2)` can keep an earlier name after such a change, or take the name of a deleted duplicate or of another such field; `docs/external-vaults.md` lists the cases. Titles over 108 characters keep their name when only the number changes. Duplicates are now numbered up to 999. The migration makes each connected vault list its items once more on its next sync, which corrects names kept that way.
