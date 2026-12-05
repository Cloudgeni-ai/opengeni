# 46. A full host tells a request it cannot wake

Status: Accepted, 2026-12-04. Builds on
[38](0038-a-full-owner-hands-a-wake-on.md) (a wake its full owner refuses
moves to a host with room).

## Context

A request to a sleeping sandbox wakes it on the host that holds its
session. When that host had no room, it refused the wake and said nothing:
the request sat in the sleeping guest's stream, and its sender waited out
its own deadline (180 s for a command's start) before doing anything else.
Only a wake through the control service can move a sandbox to a host with
room (ADR 38), and the sender had no sign that it should ask for one.

Seen on staging on 2026-12-04: one host held nine long-lived sandboxes
that kept being woken there, ran out of memory and refused to wake an
archived one, while the fleet had 18 GiB free. The next command waited
three minutes, then failed.

## Decision

- **A sender may ask to be told** with the request header
  `Opengeni-Answer-If-Full`. While its host does not say the sandbox runs,
  such a request waits on the host instead of in the guest's stream, with
  any later message for the same subscription behind it, and goes on in
  order once the sandbox runs.
- **A host with no memory or disk for the wake answers it at once**, with
  an empty reply marked `Opengeni-Agent-Unanswered: full`, and drops it.
  It never reached the agent, so the sender may send it again, as after
  "no responders". A wake short only of processor time is not answered:
  processor time comes back as other sandboxes sleep, and the held wake
  then goes through on the same host with the sandbox's programs kept,
  where a move would end them. A request that waited the host's 120 s
  limit without the sandbox running is answered `full` as well.
- **Opengeni asks only on requests it wakes and resends** (control calls
  with a wake hook: a compute sandbox's agent, and a Connected Machine's
  command stop and query where compute is configured). On `full` it calls
  `POST /v1/sandboxes/{id}/wake`, which places the sandbox on a host with
  room, and sends the same delivery again, backing off to 2 s between
  resends while the host still answers `full`.
- Placement itself is unchanged: it already weighs each host's free share,
  and a full owner already hands a control wake on (ADR 38). What was
  missing was the sender learning that its request needs that wake.

## Consequences

- A command for a sandbox whose host is full runs as soon as the sandbox
  wakes elsewhere, instead of failing after 180 s.
- Older hosts ignore the header and hold the request as before; older
  senders do not send it and see no change. Either side may be upgraded
  first.
- With a control service from before ADR 38, `wake` waits for room on the
  full owner and may then fail. The command keeps recovering within its
  own window, as it does after "no responders", so a host that makes room
  by itself still runs it.
- A request that asks keeps its order with later messages for the same
  subscription, but waits on the host rather than in the guest's stream
  while the sandbox sleeps; the host's existing bounds on what a sandbox
  may owe still apply.
- A `full` answer to a delivery the transport had already sent before
  does not speak for that earlier copy, so Opengeni keeps its outcome
  unknown rather than treating it as never sent.
