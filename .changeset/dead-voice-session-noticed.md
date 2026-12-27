---
"@opengeni/sdk": minor
"@opengeni/react": patch
"@opengeni/react-native": patch
---

A GPT-Live or Codex Live call whose session has died now reconnects after about 5 seconds, also when the browser still reports a healthy connection. Before, nothing happened until the browser noticed by itself, which could take more than half a minute. Silence, mute, standby and a shorter network hiccup don't count as dead. A transport of your own can take part by implementing the optional `sendsContinuously()`.

The web call control says "Reconnecting…" in words when a reconnect takes longer than two seconds, not only with a spinner.
