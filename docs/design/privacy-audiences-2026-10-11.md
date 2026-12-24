# One audience model for chats, schedules and machines

Status: approved for build, 2026-10-11.

## Problem

Chats already have an owner and an audience: "Only me" (`user_private`) or the
whole workspace (`workspace_shared`). Private chats are hidden from everyone
else, admins included, by the database read policy. Machines have an owner
scope (`user`, `workspace`, `organization`), and a personal machine is only
attached by its owner.

Schedules have an owner but no audience. Every member of a shared workspace
can read every schedule, including the prompt of a schedule that posts into
someone's Only me chat, and the chats a schedule creates are shared unless the
schedule writes to personal knowledge. A schedule also cannot use its owner's
personal machine, so private recurring work has to run somewhere shared.

## Model

One vocabulary everywhere, matching the chat picker: **Only me** or
**Workspace** (everyone in the workspace).

| Item | Only me | Everyone in the workspace |
| --- | --- | --- |
| Chat | Owner only. Admins cannot see it. (Unchanged.) | All members. |
| Schedule | Owner sees and manages everything. Admins see that it exists: owner, how often it runs, status, last run and cost. They can pause it. They never see its name, prompt, settings or runs. Other members do not see it. | All members see it; only the owner changes or runs it. (Unchanged.) |
| Chats a schedule creates | Only me chats owned by the schedule's owner. | Shared chats. |
| Machine | A personal machine (owner scope `user`). | A workspace or organization machine. |
| Site | Owner only: its page, versions, content, downloads, Site tools and Site conversations. Admins cannot see it, like an Only me chat. | All members can open it; members who can publish can change it. Only the owner changes who can see it. |

Rules:

1. A schedule's audience is stored on the schedule (`visibility`), next to the
   owner it already has.
2. A schedule that posts into an Only me chat is always Only me. Widening it is
   refused while the target chat is private. This also holds when the chat
   becomes Only me later: the API then reports the schedule as Only me, and it
   stays Only me when an edit takes it out of that chat, unless the same edit
   chooses the workspace. One without an owner can't be Only me itself: while
   its chat hides it, it can be renamed and paused there, and any move has to
   choose the workspace. A notice that an Only me schedule needs attention or
   paused itself is posted only in an Only me chat of the one person who sees
   the schedule; otherwise its owner is told alone, in the inbox. One already
   in another chat is withdrawn when the schedule is made Only me or moved into
   an Only me chat, or at its next review when its chat becomes Only me. A
   paused schedule has no next review, so if only its chat becomes Only me
   while it is paused, an old notice in another chat stays. A notice about its
   event triggers follows the same rule when it is posted (migration 2216; until
   2222 grants the routine, it still goes to the chat). One already in a chat
   stays there until the trigger works again.
3. An Only me schedule runs as its owner. Each run rechecks that the owner is
   still an active member who can create Only me chats, exactly like the
   existing personal-knowledge schedule path, and the run's chat is created
   Only me for that owner.
4. An Only me schedule may use its owner's personal machine. Each run
   rechecks that the machine still belongs to the owner and is attachable.
   Shared schedules still cannot use personal machines, because other members
   would then be driving someone's own computer.
   Superseded: a schedule runs as its owner and only its owner changes or
   runs it, so the owner's shared schedules may use the owner's machine too
   (`docs/design/ownership-and-reach.md`, rule 9).
5. Schedule visibility is enforced in the one core gate that the HTTP API, the
   agent tools and the Slack integration all use, not in each route.

## Insights

Runs of an Only me schedule are Only me chats, so their usage already lands in
the existing per-person private totals, with no names. The per-schedule list in
Insights leaves out other people's Only me schedules.

## Settings

Organization owners and admins choose, under Security, in "Chats and
schedules":

- **Only me chats and schedules**: allowed or not (exists today for chats; it
  now also covers schedules).
- **New chats and schedules**: start as Workspace or Only me. Shown only while
  Only me is allowed. The chat composer and the schedule form start on this
  choice until the person picks another. The API keeps Workspace when a request
  leaves the audience out, so existing integrations do not change.
- **Admins see Only me schedules**: on (owner, how often, cost, and pause) or
  off (fully hidden, like private chats). On by default.

`GET` and `PATCH /v1/organizations/:organizationId/privacy-settings` read and
change the last two. Personal workspaces are not affected.

A product that embeds Opengeni can only narrow these, with deployment settings:

- `OPENGENI_PRIVACY_ONLY_ME_ALLOWED=false` turns Only me off for chats and
  schedules. Existing Only me items stay private; new ones are refused.
- `OPENGENI_PRIVACY_WORKSPACE_DEFAULT_REQUIRED=true` fixes the default to
  Workspace.
- `OPENGENI_PRIVACY_ADMIN_SCHEDULE_SUMMARIES_REQUIRED=true` fixes admin
  visibility of Only me schedules to on.

The organization cannot widen past them: a change against a fixed choice is
refused, and the settings page shows the row locked with "This is set for
everyone using this app."

## Not changing

- Private chats stay invisible to admins. There is no admin override.
- Existing schedules keep their current audience. Schedules that already post
  into an Only me chat, or write to personal knowledge, become Only me, which
  only narrows who can see them.
- Existing Sites stay shared with the workspace. Migration 0737 records an
  owner for each (the person whose chat published its first version, or the
  member who published it directly), so that person can later limit it.

## Sites

A Site's audience (`visibility`: `private` or `workspace`) is stored on the
Site with its owner, the person it was published for. A new Site takes an
explicit choice when one is given; otherwise a Site published from an Only me
chat starts Only me, and anything else starts shared. Only me needs a person
who may start Only me work here. Sharing is always allowed; limiting a shared
Site needs Only me to be allowed. Only the owner changes the audience, from
the Site page (`PUT .../published-artifacts/{id}/visibility`); agents cannot.
Every read and change of a Site, including the artifact library, Site tools
and Site conversations, is filtered by the same viewer: the human caller, or
the human an agent acts for. Anyone else gets the same answer as for a Site
that does not exist.

## Delivery

1. Schedule audience: storage, the core gate, private run chats, the admin
   summary and pause, the schedule form and list.
2. Settings: default audience, admin visibility, deployment limits, Security
   page.
3. Personal machines for Only me schedules.
4. Insights: leave other people's private schedules out of the per-schedule
   list.
