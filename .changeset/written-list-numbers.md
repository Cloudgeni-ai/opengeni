---
"@opengeni/react": minor
"@opengeni/react-native": patch
---

Numbered lists in messages show the numbers they were written with. `3. november` and `10. november` on two lines no longer read 3 and 4, and a number right after a bullet (`- 2. etasje`) stays text instead of becoming a list inside the bullet. A list whose items are all written as `1.` still counts up, unless an item starts with a lowercase letter, which reads as a date (`1. januar`, `1. mai`). In React Native, steps under a bullet are now numbered instead of drawn as bullets. The rule is exported as `@opengeni/react/written-list-numbers`, so custom renderers can show the same numbers.
