---
---

The browser native host and the agent find the account's home directory from the operating system when `HOME` and `USERPROFILE` are missing. A Chrome started by an automation tool with a cleared environment (the Windows desktop driver launches apps that way) passed that environment on, and the extension then reported "could not resolve a config directory" instead of connecting.
