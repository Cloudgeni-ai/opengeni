# 11. The same guest network everywhere, firewalled per sandbox

Status: Accepted, 2026-10-16; amended 2026-10-20 (listed destinations and
the sandboxes' name server replace the `trusted` switch), 2026-10-27
(destinations offered only to the sandboxes that ask for them) and
2026-12-23 (lookups outlast an agent restart)

## Context

A restored guest keeps its old address, routes and gateway entry. If they
differ on the new host, its network breaks until something repairs it.
Sandboxes run untrusted code next to each other and next to the host.

## Decision

- Every guest has the same address (169.254.0.21), MAC and gateway, and every
  tap the same MAC. A sandbox's identity on the host is its namespace's uplink
  address, which the namespace translates the guest to.
- Each sandbox has its own network namespace and firewall. The internet is
  allowed. The host, private, shared, link-local (including the cloud metadata
  address), loopback, multicast and reserved ranges, Azure's WireServer
  (168.63.129.16, public but reachable from any Azure VM), and other
  sandboxes are not. Spoofed addresses and ARP claims are dropped.
- A host may list exact destinations beyond the internet, each a name, an
  address or a range with the TCP ports guests may open there (`--reach`).
  Each opens just those ports, in the same firewalls; nothing always
  blocked (the metadata address, loopback, the link pool) can be listed.
  This replaced an earlier all-or-nothing `trusted` switch that opened the
  whole local network, which on a host joined to an overlay network or a
  home network gave every sandbox everything the host could reach.
- A host may also offer destinations, listed the same way, under a name
  (`--offer previews=k3s.internal:6443`), to only the sandboxes whose
  create asks for that name (`reach`). An offer opens in those sandboxes'
  namespaces alone; on the host it opens only for their links' addresses,
  kept in a set per offer, so it too is enforced twice. Their name servers
  answer its names; others' do not. A host tells the control service its
  offers' names, placement puts such a sandbox only on a host that makes
  every one it asks for, and the operator grants each team the offers its
  sandboxes may ask for (`--team-reach`). A create through the E2B front
  door, whose API cannot ask, reaches every offer its team is given, so
  such workloads get a team of their own. Otherwise a destination only some
  workloads need, such as a private cluster's API that only deploy jobs
  use, would open to every sandbox on the host, or need a host of its own
  that placement cannot steer to.
- Every guest's name server is its gateway, 169.254.0.22, on every host.
  The host answers there inside each namespace: a listed name with the
  addresses the firewalls open for it, anything else by asking public name
  servers (`--dns`). The host's own name server, which on a private
  network knows every private name, is never asked for a guest. Names are
  resolved when the agent starts, so what guests are told and what the
  firewalls open always agree; a name that moves takes effect at the next
  agent start, which leaves sandboxes running (ADR 9).
- While the agent is away (a restart, an upgrade, a crash) nothing listens
  on the name server's port, and each sandbox's firewall drops the
  kernel's refusals from it. A resolver takes a refusal as the answer and
  the lookup fails at once; hearing nothing it asks again, and the next
  agent answers. That costs a lookup made in that time a wait: a second
  over TCP, and its resolver's own pause over UDP (5 s with glibc). An
  agent away for longer than the resolver keeps asking (10 s with glibc)
  still fails the lookup.
  Keeping the sockets open instead, in systemd's file descriptor store,
  would answer as soon as the agent is back, but systemd 255 can crash
  when a unit is reloaded with a smaller store than it holds, as a
  rollback to a release without one would: it closes each descriptor it
  no longer has room for twice. Another process holding the port would
  keep a rolled-back agent from opening it. Rules in a sandbox's own
  namespace need nothing kept, go with the sandbox, and are replaced by
  whichever agent starts next.
- The rules are enforced twice: inside the namespace, which the VMM joins
  without the privilege to change it, and again on the host. The host's
  rules drop every guest packet to a refused destination whatever the
  kernel tracks, so a narrower list takes effect at the next agent start
  for connections already open too: the guest can no longer send on them,
  and only their far end can still send to it until they idle.
- After a restore, when the guest runs a notice handler on the configured
  port, the agent tries to tell it the current time and that connections it
  opened before are gone, before anything else uses it. A failed notice is
  logged; the guest's own clock sync is the fallback.

## Consequences

- A restored guest's network configuration is right on any host; nothing is
  repaired after restore. Open connections do not survive. Its name server
  is the same address everywhere, so a guest restored from a template, after
  a move or on a host with other upstream name servers still resolves.
- Guest ports relay bytes and add no identity: every sandbox's forwarded
  connections reach their upstream from the host's address. The upstream
  authenticates each one by a credential only that sandbox holds, never by
  address or an id the guest states.
- Setting up a namespace takes a few milliseconds at create, nothing at wake.
