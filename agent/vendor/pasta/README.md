# pasta for managed Linux browsers

These are static musl builds of pasta, the userspace network stack from
[passt](https://passt.top), for x86_64 and aarch64 Linux. The agent embeds the
one for its target and hands it to browserd, which runs each managed Chrome in
its own network namespace through it
(`packages/browserd/src/browser-network-isolation.ts`). Without one, managed
browsers share the machine's network, and every interface change on the
machine (a container starting or stopping, a VPN) makes Chrome cancel requests
in flight with `ERR_NETWORK_CHANGED`.

## Source

- passt release `2026_12_04.a39d958` (upstream commit
  `a39d958da8eb1ca6b582648f328408623f0a04e4`), from
  `https://passt.top/passt/snapshot/passt-2026_12_04.a39d958.tar.xz`, SHA-256
  `664e4c8dc7fddf7acc250685eeb39ab0fc4c9d4e3ea2ab135ec226f5d0864a50`. That
  archive is byte-identical to `git archive` of the release tag.
- The patches in `patches/`, applied in order:
  1. `0001` sets up the tap packet pools without zeroing their descriptors.
     Stock pasta writes about 9 MiB of zeroes into memory that is never read
     before it is written, so every idle instance kept it resident. An idle
     instance goes from about 12 MiB to about 4 MiB.
  2. `0002` forwards each automatically scanned host loopback port only on the
     address families the host's own listener takes. Stock pasta listens on
     both families and resets connections on the family the host doesn't
     answer on, so a browser opening `localhost` for a server that listens only
     on `::1` (or only on `127.0.0.1`) gets a reset instead of falling back to
     the address that works, as it does on the host.
  3. `0003` scans for listening sockets with `NETLINK_SOCK_DIAG`, which walks
     only listening sockets, instead of reading `/proc/net/tcp*` every second,
     which walks the whole established-connections table. Idle CPU per
     instance drops from about 0.3% of a core to about 0.02%. `/proc` remains
     the fallback.

  The patches are offered to passt upstream; drop each one here once a passt
  release carries it.

## Build

`scripts/build-static-pasta.sh <out-dir>` builds both executables from the
pinned source and a checksum-pinned zig toolchain, on an x86_64 Linux host.
The build is reproducible: `scripts/build-static-pasta.sh --check` rebuilds
them and fails unless the result equals the committed files, whose digests are
in `SHA256SUMS`. To update passt, change the pins in the script, rebase the
patches onto the new release, rebuild into this directory and update
`SHA256SUMS`.

## License

passt is distributed under the GNU General Public License, version 2 or later,
with some files under the BSD 3-Clause license; both texts are in `NOTICE`,
which the agent writes out beside the executable.
The corresponding source is the pinned upstream archive above plus the patches
in this directory.
