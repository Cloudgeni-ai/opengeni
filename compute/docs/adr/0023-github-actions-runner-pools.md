# 23. GitHub Actions runner pools: a fresh sandbox per job

Status: Accepted, 2026-10-27. Amended 2026-12-28: a pool reports how its
warm template stands to its branch.

## Context

CI on persistent self-hosted runners is fast because they keep their
caches, and fragile for the same reason: jobs share a machine, leak state
into each other and need a person to clean up, and the machine is sized
for the busiest hour. A sandbox per job is clean every time and costs
nothing when no job runs, but only fast if it starts warm: the
repository, its dependencies and build caches already there.

GitHub offers runner scale sets for autoscalers: a named set of
just-in-time runners that workflows target by label. GitHub decides which
jobs the set takes and tells its listener over a long-polled message
queue; the autoscaler only starts and ends runners. It is the protocol
behind Actions Runner Controller and GitHub's own scale set client
(`actions/scaleset`), which is published for autoscalers outside
Kubernetes. Webhooks are the other way in, and GitHub itself warns their
delivery can be late or missed.

## Decision

- **A separate service, `compute-runners`**, one process per pool. It
  speaks GitHub's scale set API and compute's E2B API, as any client does;
  the control service learns nothing about GitHub. It ships in the control
  image beside `compute-control`, and the Helm chart runs each pool as a
  Deployment (`computeRunners.pools`).
- **The pool is a scale set**, found by name in its runner group or
  created, with the pool's labels. It authenticates as a GitHub App
  installation, or with a token, for a repository or an organization. The
  service never deletes the set.
- **One listener per set.** GitHub allows one message session per set and
  refuses a second, so a second replica waits and tries again: a standby,
  with no lock of our own. Each message is handled, then deleted: jobs
  offered are acquired, and the pool is scaled to the jobs GitHub has
  assigned it plus the idle runners asked for, up to its maximum. As in
  GitHub's own listener, a message whose jobs could not be acquired is
  neither handled nor deleted, and the next poll asks from the same place,
  so it is offered again; a session token that expired is refreshed once
  for the acquisition. After five failures in a row the session is given
  up and opened again. The last message can still count a job that has
  finished. While the count is positive, reconciliation refreshes it from
  the scale set itself before retrying starts or keeping surplus runners.
  A missing count or failed read leaves the last known count in place.
- **A job GitHub takes back still wants a runner.** When no runner takes
  a job assigned to the set in time (its start failed for want of room,
  say), GitHub takes the assignment back: the job is reported completed,
  `canceled`, with no runner, and no longer counts as assigned. It stays
  queued, but GitHub offers it again only once something changes, such
  as a runner registering; an idle runner that was there already changes
  nothing, and neither does a new session. So the pool owes each job
  taken back a fresh start, up to its maximum. Every successful start
  counts once, including one made for ordinary demand. A failed start is
  still owed even if an earlier start filled the idle pool. These are
  registrations to make, not extra idle runners to retain: settled surplus
  runners still make way, subject to GitHub's busy check. Once GitHub
  offers the job again it is assigned and scaled for as any. What is owed
  is held in memory only, so a restart in between forgets it.
- **A runner is a sandbox.** Each gets a just-in-time configuration from
  GitHub, then a sandbox from the pool's template with that configuration
  in its environment and its runner's name and id in its metadata, with
  the pool's key: its name and a digest of its scale set's id and the
  server and scope that number it (GitHub Enterprise Server numbers its
  scale sets as github.com does). Pools of one name in different runner
  groups, scopes or servers are different scale sets and may share a
  compute team and a bucket, so the pool finds its sandboxes, templates
  and cache by the key, never by its name alone. The
  image's command starts the runner; the reference image is
  `docker/github-runner.Dockerfile`, released as
  `opengeni-compute-github-runner`. Its start command counts the runner as
  a running command (ADR 3), so a job that waits quietly is never put to
  sleep, and runs Docker for the job. It starts the runner only once
  Docker answers, and the image's own check (`COMPUTE_RUNNER_READY`, a
  shell command) succeeds if it sets one: GitHub gives a job only to a
  runner that has connected, so no job lands where Docker is not up yet.
  It waits as long as that takes, within the sandbox's timeout, and
  starts a dockerd that exits again. A runner takes one job and ends.
  A runner's sandbox is never archived or checkpointed, so it is its own
  only copy for as long as it runs: its host's guard never freezes it
  when the host loses touch with the control service
  ([18](0018-the-control-service-leases-and-fences.md)), and a job
  outlasts such a blip, as long as the host's agent stays up through it
  (one that restarts meanwhile leaves the mark orphaned until its
  recovery marks the VM again, and an orphaned VM found running past the
  deadline is frozen).
- **A sandbox ends with its job**: at once when GitHub reports the job
  completed, and at the latest when a reconciliation finds its runner gone
  from GitHub (ephemeral runners are removed when their job ends). An
  unused runner beyond what the pool needs is removed from GitHub, then its
  sandbox killed; GitHub refuses to remove a busy runner
  (`JobStillRunningException`), which keeps its job. Any other refusal
  (rate limits, a lapsed token) is an error, and the runner is asked about
  again at the next check. A registration whose sandbox is gone is removed,
  and so is one of the pool's names with no sandbox at all (the service
  stopped between registering it and starting its sandbox), once the
  actions service says it is in the pool's scale set: a pool of the same
  name in another runner group has its own. Every sandbox has a timeout,
  the pool's longest job, in case all else fails. It is set when the
  runner starts, idle, and set again from now when its job starts, so a
  runner that waited hours for its job still gives the job all of it.
- **No state of its own.** What runs is read back from the sandboxes'
  metadata and GitHub every 30 s and at start, so a restart or a standby
  taking over loses nothing and never leaks a sandbox or a registration. A
  standby taking over also adopts the pool's newest template, which the
  replica before it may have made, and refreshes nothing until it could
  list them.
- **Warm templates refreshed from the default branch.** Given a repository
  and a prepare command, the service watches the branch. When it moves (and
  at most every `--warm-every`), it starts a sandbox from the base template,
  clones the repository at that commit where `actions/checkout` puts it,
  runs the prepare command there (install dependencies, build once to fill
  caches), and saves the sandbox as a template (ADR 22) named by the
  pool's key, the time and the commit, which fit compute's 64 characters
  while the key is at most 40 long, so a warm pool's name is at most 29
  (the service refuses to start otherwise). New runners start from the newest; older templates of the
  pool are deleted, and an image stays while a sandbox still uses it. A
  failed refresh leaves the last good template in use, and the next is due
  after `--warm-every`. A builder no host has room for is no refresh: it is
  asked for again a minute later, giving its place back meanwhile. The clone's token
  is given to that one command, never written to the disk the template
  keeps.
  A refresh outlives restarts of the control service, which come with
  every release and cut every stream through it while sandboxes run on.
  Each command runs under a tag and records in the guest's `/dev/shm`
  (memory, never on the template's disk) that it started and then its
  exit code. A cut stream is followed again by the tag, a command that
  ended meanwhile ends as its record says, and only one that never
  started is started again. A save cut short is found by its name or
  asked again (a name is made once), and a create cut short is asked
  again, any builder it made after all ended. So a restart costs the
  refresh nothing; only what its commands did, or compute staying away
  past the time they were given, fails it.
  The builder takes one of the pool's places, so the pool and its builder
  never hold more sandboxes than `--max` and a host sized for the pool is
  never asked for one more. It takes a place only while GitHub has
  assigned the pool fewer jobs than `--max`, and idle runners make way for
  it. While it holds the place the pool keeps at most one runner fewer and
  tells GitHub it takes one job fewer, and when the builder gives the
  place back the pool scales at once. A job beyond the rest waits for the
  refresh to end.
  `actions/checkout` cleans untracked files by default, which would delete
  the prepared dependencies: warm workflows check out with `clean: false`.
  The clone keeps as much history as the workflows check out
  (`--warm-fetch-depth`, their `fetch-depth`, 1 by default). With 0 it
  fetches every branch and tag in full, to the refs `actions/checkout`
  fetches them to. A checkout of depth 0 on a shallow clone fetches the
  whole history again in every job, while on a full clone it fetches only
  what is newer than the template. The template's disk holds the history
  once, and every runner shares it.
- **A warm template left behind is reported** (amended 2026-12-28). Jobs
  on an old template still pass, only slower, so failed refreshes went
  unnoticed. The service serves metrics on a port of its own
  (`--metrics-listen`), never the cache's, which is reached from outside
  the cluster. The replica that leads says how long the template in use
  has lacked a commit of its branch: from the time in the template's name,
  or from the first commit it lacks when that is later. Only the branch's
  own line of commits counts, for those a merge brings in were made before
  the branch had them. A branch that does
  not move therefore never makes a template old, one refresh missed after
  a quiet spell counts as one, and neither a restart nor another leader
  starts the count over. A pool that has no warm template yet has no such
  time, so it says that instead, and the alert counts for how long. So it
  does when the branch cannot be read, as when the token has lost its
  right to: the template may be good or old, and no refresh starts. The
  branch is still read only when a refresh is due, so a pool within its
  interval is not known to be behind; the alerts wait two intervals and
  the time a refresh is given, which one missed refresh stays under.
- **A build cache in object storage.** The service serves Turborepo's
  remote cache API, keeping artifacts in a bucket under the pool's key,
  and gives runners its address and a per-pool token in their
  environment, so `turbo` shares task results between jobs and runs with
  no change to workflows. Artifacts expire after `--cache-days` without a
  read. Runners reach the cache from their hosts, outside the cluster, so
  it is served on an address of its own, guarded by the token.

## Consequences

- A job starts on a clean machine with the default branch's dependencies
  and caches already on its disk; a pull request only rebuilds what it
  changed, and shares what one job built with the next through the cache.
- Jobs are isolated from each other by a VM, not a container, so they may
  run Docker and change the system freely.
- A runner costs a sandbox start (seconds) plus the runner's own start.
  Idle runners (`--min-idle`) hide that at the price of their memory.
- The pool holds no lock: if GitHub ever let two sessions in, two
  listeners would each scale for the same jobs, and the surplus idle
  runners would be removed again as excess.
- Every job of a pool shares its cache and its token, so a job can write
  what the next one reads. Workflows from untrusted forks need a pool of
  their own, with its own cache or none.
- Warm templates keep the guest version of the sandbox they were prepared
  in (ADR 22); refreshing from a base of a newer release moves them on.
- A refresh costs the pool one place while it runs: on a pool kept full of
  jobs it waits for a quieter moment, and on a busy one a job may wait for
  it, at most once per `--warm-every`.
- Only GitHub Actions is served. Other CI systems with just-in-time
  runners (GitLab, Buildkite) would be further services of the same shape.
