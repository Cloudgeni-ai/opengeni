---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

A turn no longer fails when its workspace machine's agent is replaced while the turn's setup runs. After a compute box is restarted because its agent stopped answering, the next setup command waits for the box's new agent instead of being sent to the connection the restart ended, and a command sent while that recovery is still under way waits for it too. Before restarting such a box, the worker first asks the control service to wake it, which moves a box asleep on a full host to a host with room; only a box whose agent still does not answer is restarted. If the agent is replaced while setup only checks whether the Sandbox Environment is already set up (or stages its script), the same turn retries setup; the setup script itself is still never run twice after its command was sent, now also when no shared setup coordinator is in use. `runOwnedSandboxSetup` and `SandboxLifecycleHookContext` gain an optional `runRigSetupScript` wrapper around that one command; `UnresponsiveComputeMachine` gains an optional `wakeAgent`.
