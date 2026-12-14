---
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/github": patch
---

Keep GitHub webhook delivery attempt ids exact. They are past 2^53, so parsing them as numbers rounded them, and every redelivery request named an attempt GitHub didn't have (404).
