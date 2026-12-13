---
---

The compute GitHub Actions runner image takes Ubuntu's security updates as of 00:00 UTC on 12 December 2026. Its GCC 14 runtime packages (libstdc++6, libgcc-s1, libatomic1, gcc-14-base) move to 14.2.0-4ubuntu2~24.04.2, Ubuntu's update for CVE-2026-102010. That fix is in a C++ header the image does not install; the runtime libraries' code is unchanged, so the update clears the scanner finding and keeps the image on Ubuntu's current packages. The runner, Node, git and Docker versions are unchanged.
