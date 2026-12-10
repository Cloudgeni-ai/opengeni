---
"@opengeni/browserd": patch
---

Managed Linux browsers now get their own network namespace on machines without pasta installed. The Linux agent ships a static pasta (passt release 2026_12_04.a39d958 plus three patches in `agent/vendor/pasta`, built reproducibly by `scripts/build-static-pasta.sh`), writes it out beside browserd and passes it as `OPENGENI_BROWSERD_PASTA_BINARY`; browserd prefers it over a system pasta. Before, those machines fell back to the shared network, where a container or VPN interface coming or going made Chrome cancel requests in flight with `ERR_NETWORK_CHANGED`. The patches forward each host loopback port only on the address families the host listens on (which the launch probe requires, and stock pasta fails), cut an idle pasta from about 12 MB to about 4 MB of memory, and scan for host listeners with sock_diag instead of reading `/proc/net/tcp` every second (about 0.3% to 0.02% of a core per idle browser).
