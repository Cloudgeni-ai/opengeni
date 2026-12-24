---
"@opengeni/worker-bundle": patch
---

Each stored event of a turn takes less room. An event named its writer by chat, turn and attempt, although the row has all three in columns of their own. It now names only the attempt, which is unique by itself. That makes the row about 82 bytes smaller and its entry in the duplicate check index about 72 bytes smaller.
