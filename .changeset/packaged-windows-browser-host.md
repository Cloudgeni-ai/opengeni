---
---

An agent shipped inside an app's MSIX package (such as a Microsoft Store app) registers its browser native host through the package's execution alias, with the host manifest under `%USERPROFILE%\.config\opengeni\NativeMessagingHosts`. Before, the package container redirected the registry key and manifest into a private copy the browser never reads, and the browser cannot start a program in the package's `WindowsApps` directory by its path, so the extension always reported that nothing was set up on the computer. A package that lacks the execution alias or keeps registry write virtualization on now gets a log line naming the declaration it needs instead of a registration no browser can see.
