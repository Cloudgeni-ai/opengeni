---
"@opengeni/sdk": minor
"@opengeni/react": patch
"@opengeni/react-native": patch
---

A GPT-Live or Codex Live call whose session has died now reconnects after about 5 seconds, also when the browser still reports a healthy connection. Before, nothing happened until the browser noticed by itself, which could take more than half a minute. Silence, mute, standby and a shorter network hiccup don't count as dead. A transport of your own can take part by implementing the optional `sendsContinuously()`.

When new sessions keep dying within a minute, the call waits 10, 20 and then 30 seconds between tries. After three minutes without a working session, not counting time in which one works, it ends and says that the voice service couldn't be reached. Before, it went on trying.

The web call control says "Reconnecting…" in words when a reconnect takes longer than two seconds, not only with a spinner. In a narrow composer the mute buttons make room for it.
