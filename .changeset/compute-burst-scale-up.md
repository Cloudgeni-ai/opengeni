---
---

The compute leader now grows its host group for a burst in one step. Each control replica notes in the store the creates it refuses for want of room and the wakes waiting for room, by sandbox; for `--scale-unmet-within-s` (30 s) after a sandbox was last noted, until it is placed, the leader adds what it asks to the spare it keeps, so one resize asks for the hosts the burst needs, up to `--scale-max`, instead of about one host per boot. The group does not shrink while anything waits. With nothing refused or waiting, sizing is exactly as before; 0 turns it off.

A create with a `request_id` that finds no room now waits up to `--scale-create-wait-s` (60 s; 0 never waits) while the leader says its group has hosts booting or may still grow, and is placed when a host comes, instead of answering `no_capacity` at once. Creates without a request id and E2B creates keep failing at once, as their callers cannot retry safely. A wake whose owner is full now moves to a host that registered while it waited. Neither applies without a host group.

New gauges: `compute_fleet_group_unmet_sandboxes`, `compute_fleet_group_unmet_memory_mib` and `compute_fleet_group_unmet_cpu_millis`. The Helm chart sets the two flags with `computeControl.scaling.unmetWithinSeconds` and `createWaitSeconds`, rendered only when set. Schema version 13 adds two tables (`compute_wants`, `compute_room`) that only this release reads or writes, so a replica of the previous release keeps working beside it during a rollout.
