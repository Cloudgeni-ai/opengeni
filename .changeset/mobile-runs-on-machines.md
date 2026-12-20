---
"@opengeni/react": minor
"@opengeni/contracts": minor
"@opengeni/core": patch
"@opengeni/api-router": patch
---

The phone app's new-chat "Runs on" menu now treats Connected Machines as the web does: a machine that can run chats (including one without a usable screen, such as a headless server or a locked Mac) is selectable and named plainly, and only machines that really can't take work say why ("Offline", "Reconnecting"). It starts on the person's own or the workspace's default machine, as the web does, and choosing Managed sandbox now overrides a default machine. A new chat whose machine is offline is held in the composer with a message naming the machine, never sent somewhere else.

A new chat refused because its Connected Machine is offline now returns `details: { code: "machine_offline", sandboxId, machineName }` on the `SESSION_CREATE_REJECTED` envelope, with a message that names the machine instead of its id; clients word it from the message catalog (`lib.format.newChatMachineOffline`). A machine whose connection lapsed is reported as offline rather than "enrollment not found"; only a machine whose enrollment is gone is not found (`stale_pointer`). `@opengeni/react` adds `@opengeni/react/runs-on-model` and `machineRunsOnMeta` / `machineUnavailableLabel` in `@opengeni/react/sandbox-label-model`, shared by the web and native Runs on menus.
