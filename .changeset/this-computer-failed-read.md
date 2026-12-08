---
"@opengeni/react": patch
---

In the desktop app, the "this computer" screens no longer get stuck when the host's first status read fails.

- `useThisComputer` reads this computer's status again after a read fails, waiting 2 seconds first and doubling each time up to 30 seconds, until a read succeeds. Before, a failed read left the status empty until the window regained focus or the host reported a change. The new `readRetryMs` option sets the first wait.
- Before its first reading, `ThisComputerCard` shows its offer with a spinner. Before, it told the person to get the app they were already using, with no action.
- Before its first reading, `ThisComputerPanel` shows its title and offer with a spinner. Before, it rendered nothing.
- Both read the status afresh when they appear without one.
