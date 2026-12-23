---
"@opengeni/desktop": patch
"@opengeni/react-native": patch
---

The desktop app keeps everyone signed in when its account list on disk is damaged or can't be read, and sets the unreadable file aside instead of overwriting it. On iOS, photos taken during a meeting that weren't sent yet survive an app update and are sent afterwards.
