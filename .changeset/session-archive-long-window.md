---
"@opengeni/storage": patch
"@opengeni/worker-bundle": patch
---

Session archives (the bundle and transcript of an archived chat, and the files the secret history scrub rewrites) are now compressed with a 128 MiB zstd window and long-distance matching, still at level 9. Chat histories repeat content far apart, which the old window could not see: a real 210 MB bundle shrinks from 31.7 MB to 25.4 MB at the same CPU time, using about 90 MiB more memory while a large file is written. The decoded bytes are unchanged. Existing archives read back as before, and every default zstd decoder reads the new ones.
