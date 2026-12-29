---
"@opengeni/desktop": patch
"@opengeni/react-native": patch
---

The desktop app keeps everyone signed in when its account list on disk is damaged or can't be read, and sets the unreadable file aside instead of overwriting it. In the mobile app, photos taken during a meeting that weren't sent yet survive an app update, wait for a meeting recorded offline, and are sent afterwards.
