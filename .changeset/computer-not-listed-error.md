---
"@opengeni/sdk": patch
"@opengeni/agent-host": patch
---

`allowAgentsOnComputer` from `@opengeni/sdk/this-computer` now throws the exported `ComputerNotListedError` (`code: "computer_not_listed"`, same message) when the workspace doesn't list the computer's connection as the person's own, so hosts can tell this expected answer from a real failure with `isComputerNotListedError` instead of matching text. `@opengeni/agent-host` sets the computer up as new in another workspace only on that error; any other failure to let agents in is reported instead of enrolling the computer a second time. Both packages export the error, its code and the check.
