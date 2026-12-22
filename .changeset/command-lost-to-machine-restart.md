---
"@opengeni/agent-proto": patch
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

A background command lost because its sandbox or machine restarted (for example a compute sandbox whose VM ended while asleep and booted cold) now ends with the coded reason `op_lost_machine_restarted` instead of `op_lost_agent_restarted`. Workers and agents of earlier releases read the new reason as `op_lost_unspecified`. Workers count lost background commands by reason in `opengeni_connected_background_command_lost_total`, and compute hosts report how many paused sandboxes still hold running commands, and the memory they requested, as the fleet gauges `compute_fleet_host_sandboxes_paused_holding_commands` and `compute_fleet_host_memory_paused_holding_commands_bytes`. Sleep behaviour is unchanged.
