<!-- docs-refs: record -->

> **Point-in-time design record.** Written against the tree at authoring time; paths and names may have moved. Code wins.

# Private reach for compute sandboxes, per workspace

Status: proposed 2026-12-07 (self-hosting assessment). Only the create
request carries `reach` so far; no setting selects it.

## What exists

Compute already has every mechanism below Opengeni
([`compute/docs/operations.md`](../../compute/docs/operations.md), Network):

- `compute-host --reach DEST:PORTS` opens a private destination to every
  sandbox on the host.
- `compute-host --offer NAME=DEST:PORTS` offers it under a name, opened
  only in the namespaces of sandboxes whose create lists the name in
  `reach`. Placement puts such a sandbox only on a host that offers it.
- `compute-control --team-reach TEAM=NAME` grants a team the names its
  creates may ask for; any other is refused with 400. A sandbox keeps its
  `reach` for life.

Opengeni never asks for any: every compute sandbox it creates reaches the
internet and whatever hosts open with `--reach`.

## Design

Three explicit grants, each by whoever owns that layer.

1. **Hosts offer.** The operator lists offers in the hosts'
   `COMPUTE_HOST_ARGS` (`--offer previews=k3s.internal:6443`): Terraform
   `host_args` today, better a `host_offers` map variable (name to
   destinations) that renders the flags; the bundle's `host.env`; the
   Kubernetes test manifest's `${HOST_ARGS}`.
2. **The control service grants Opengeni's team.** Chart value
   `computeControl.teamReach: {opengeni: [previews]}` rendering
   `--team-reach` (today only through `computeControl.extraArgs`).
3. **Opengeni lets workspaces choose.** Deployment setting
   `OPENGENI_COMPUTE_REACH_OFFERS=previews,staging-db` (chart
   `compute.reachOffers`): the offers a workspace may select. Workspace
   setting `computeReach: ["previews"]` in the workspace settings bag, set
   with `PATCH /v1/workspaces/:workspaceId/settings` by a workspace admin.
   It follows `defaultSandboxImage` and its allowlist: names off the
   deployment list are refused at write and dropped at create, so removing
   one from the deployment stops new sandboxes asking for it at once.

At create, the worker puts the workspace's selection into the compute
create identity (`ComputeCreateIdentity.reach` in
`packages/runtime/src/sandbox/compute/session.ts`), which sends it as the
create's `reach`. The lease treats the selection like the workspace image:
a changed selection rotates the workspace's box through the normal
capture-and-restore path at its next turn, since a sandbox's reach is
fixed when it is created. Other backends ignore the setting, and the
settings page shows it only where compute is the backend.

## Security trade-off

- **An offer opens a private destination to every agent in each workspace
  that selects it.** Every chat and every agent there, including one
  steered by injected content in a web page, repository or issue, can
  connect to the offered ports. The destination must authenticate its
  callers itself. Do not offer services that trust network position
  (unauthenticated admin consoles, databases without auth, anything like a
  metadata service).
- **Why named offers per workspace beat host-wide `--reach`.** `--reach`
  opens the destination to every sandbox on the host: every workspace and,
  in a shared deployment, every tenant. An offer opens only for the
  sandboxes that ask for it, in their own namespaces, and only for
  workspaces that selected it, so the private surface each workspace has
  is exactly what someone chose for it, and the rest stays blocked.
- **Admin-only.** Selecting an offer widens what every agent in the
  workspace can reach, so it needs workspace admin, like the credential
  profile and the sandbox image. There is no per-chat selection: a member
  could otherwise open the destination for themselves.
- **Multi-tenant deployments.** The deployment list is selectable by every
  workspace admin. An offer meant for one tenant only needs an operator
  grant per workspace (a deployment map from workspace to offers, or a
  compute team per tenant), not the shared list.

## Prototype

`ComputeCreateIdentity.reach` is sent as the create's `reach`, sorted and
without duplicates, and left out when empty
(`packages/runtime/test/compute-backend.test.ts`). The workspace setting
was not wired: it touches the public settings API and SDK surface, the
lease's rotation on change, and the settings page, which is more than a
small backend change.

## Remaining work

- `OPENGENI_COMPUTE_REACH_OFFERS` in config and the chart.
- The `computeReach` workspace setting: contract field, admin check and
  allowlist validation on `PATCH .../settings`, the public API snapshot.
- Read the selection where the worker builds the create identity
  (`apps/worker/src/sandbox-resume.ts`) and rotate a box whose selection
  changed.
- Chart `computeControl.teamReach` and Terraform `host_offers`.
- A settings control listing the deployment's offers, shown only on
  compute.
- An end-to-end check on a test fleet: a selected offer answers from a
  sandbox, an unselected one and a workspace without it are refused.
