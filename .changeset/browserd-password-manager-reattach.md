---
"@opengeni/browserd": patch
---

Clicking a login field in a person's own Chrome while a password manager shows its inline menu works reliably again: browserd now reads the extension's recorded events before dropping a tab whose debugging Chrome ended, so the click is finished on the new attachment instead of coming back as an unknown outcome. A page read whose attachment changes mid-read now reads again instead of failing with "Browser tab attachment changed"; an action that already sent input in that case reports an unknown outcome rather than `target_stale`. A background tab's first draw before input gets up to 10 s in total, so a slow answer on a busy machine no longer fails as a tab that "has not drawn its page".
