---
"@opengeni/sdk": patch
"@opengeni/agent-host": patch
"@opengeni/react": patch
---

Setting up this computer in a desktop app finishes only once the server sees the computer online. While it waits, the setup dialog, the offer and the settings panel keep checking, and when it takes too long they say what is wrong and offer Try again. An error shows at once instead of a progress bar, one failed read no longer makes a working computer look off, and trying again after a failed read asks the server again without restarting the agent. The checking stops when no screen shows the wait or the page is hidden; a host's own screens for this computer call the new `useWatchThisComputer`.
