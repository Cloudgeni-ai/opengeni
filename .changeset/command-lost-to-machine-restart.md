---
"@opengeni/agent-proto": patch
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

Once their agent updates, a background command lost on a Linux machine or compute sandbox because the machine restarted (for example a compute sandbox whose VM ended while asleep and booted cold) ends with the coded reason `op_lost_machine_restarted` instead of `op_lost_agent_restarted`. Workers of earlier releases record the new reason as `op_lost_unspecified`. Workers count lost background commands by reason in `opengeni_connected_background_command_lost_total`. Compute hosts report the paused sandboxes still running commands whose VM would end without its memory saved, the host memory those VMs hold, and the local disk saving their memory would book, as the fleet gauges `compute_fleet_host_sandboxes_paused_holding_commands`, `compute_fleet_host_memory_paused_holding_commands_bytes` and `compute_fleet_host_disk_paused_holding_commands_save_bytes`. Sleep behaviour is unchanged.
