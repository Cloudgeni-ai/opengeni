---
"@opengeni/browserd": patch
---

Computer use builds its CUA worker from the fork rebased on upstream CUA 0.68.0, and the SDK transport is 0.68.0. Windows gets upstream's recent work: running built-in UWP apps such as Calculator are recognised, agent-cursor labels are clearer, element targeting refuses a stale read, and startup errors are logged. Apps the Windows worker launches now get the account's default environment (USERPROFILE, PROGRAMFILES and the rest), so apps that look up their config directories, such as a browser's native messaging hosts, work. The fork's own macOS fixes, run_steps batching and caller names and avatars on agent cursors are kept. The bundled desktop tool catalogs are regenerated from the new worker. Upstream's escalate_session and get_session_state are gone; computer use never called them.
