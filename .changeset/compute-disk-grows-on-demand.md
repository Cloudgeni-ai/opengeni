---
"@opengeni/runtime": patch
"@opengeni/config": patch
---

A compute sandbox's disk now grows while it runs when it fills up. When its agent reports less than 2 GiB free, the API asks compute to make the disk 8 GiB longer, up to `OPENGENI_COMPUTE_DISK_GROWTH_MAX_MIB` (default 32768 MiB; `0` turns it off). The sandbox's host books and lengthens the disk where it runs and the guest grows its file system live; nothing is moved or restarted. The default disk of a new sandbox is unchanged. Compute's control service gains `POST /v1/sandboxes/{id}/grow-disk` (ADR 49), and `ComputeControlClient` gains `growDisk`. A host busy with the sandbox, short of disk or from an earlier release refuses without moving it, and the API asks again later. Control services, hosts and the API roll out in any order.
