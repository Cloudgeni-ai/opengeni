# Self-hosted app runtime

Hosted Opengeni runs three app features on Cloudflare: Site SQL (one SQLite
database per app, [site-data.md](site-data.md#site-sql-optional-cloudflare-storage)),
live hints (open app pages hear about data changes,
[site-data.md](site-data.md#change-events)) and app server code
([app-server-code.md](app-server-code.md)). A self-hosted install gets the
same features from the Helm chart's `appRuntime`: the same Sites gateway code
running on [workerd](https://github.com/cloudflare/workerd), Cloudflare's
open-source Workers runtime, inside the cluster. Hosted Opengeni is unchanged.

Without `appRuntime`, apps still work in the console with app data on
Postgres and object storage; Site SQL answers `unavailable`, pages fall back
to timed checks instead of live hints, and publishing server code is refused.
Publishing apps to their own web addresses is not part of `appRuntime`.

## What it runs

| Workload | What it does | State |
| --- | --- | --- |
| `<release>-app-runtime` (Deployment, 1 replica, `Recreate`) | The Sites gateway: `SiteDatabase` and `SiteLive` Durable Objects, the console's app frame host `og.<sitesDomain>` and its live WebSocket | SQLite files on a PersistentVolumeClaim (`/data`) |
| `<release>-app-runtime-runner` (Deployment, 1 replica, optional HPA) | Loads and runs app server code for the gateway | None |

Both use the image `ghcr.io/cloudgeni-ai/opengeni-app-runtime` (workerd
plus a small supervisor, distroless, uid 65532). The supervisor is PID 1: it
restarts workerd within a second when it exits, and kills it when it stops
answering for `gateway.stallSeconds` (30) or `serverCode.stallSeconds` (7),
so code that never yields stops only the runs in flight rather than waiting
for a liveness probe's back-off.

The API reaches the gateway at `http://<release>-app-runtime.<namespace>.svc:8080`
with the same HMAC-signed internal requests it sends Cloudflare. The gateway
accepts plain HTTP for those requests only on a cluster-local Service name in
that short `<service>.<namespace>.svc` form (it works whatever the cluster
domain is), never on a name the ingress serves. Browsers reach only
`og.<sitesDomain>` through your ingress. Traffic between the API, the gateway
and the runner is signed or token-checked but not encrypted inside the
cluster; run a service mesh with mTLS if your cluster network must be
encrypted.

## Enabling it

1. Pick a Sites domain that is not the console's domain or under it (for
   example `apps-example.com` beside `opengeni.example.com`), and route
   `og.<sitesDomain>` with TLS to the `app-runtime` service on port 8080.
2. Add a random `OPENGENI_SITES_GATEWAY_SECRET` (at least 32 characters) to
   the runtime Secret.
3. Set the values and upgrade:

The image ships with every release, like the API, worker and web images, and
the chart uses the release it ships with: leave `appRuntime.image.tag` empty,
and pin `appRuntime.image.digest` the same way you pin the other images. Keep
it on the same release as your API image.
A chart installed from a git checkout rather than a published release resolves
to an `appVersion` that may have no app-runtime image yet; set
`appRuntime.image.tag` to a published release or `canary-sha-<commit>` tag.

```yaml
appRuntime:
  enabled: true
  sitesDomain: apps-example.com
ingress:
  hosts:
    - host: og.apps-example.com
      paths:
        - { path: /, pathType: Prefix, service: app-runtime }
```

The chart then sets `OPENGENI_SITES_DOMAIN`, `OPENGENI_SITES_GATEWAY_INTERNAL_ORIGIN`,
`OPENGENI_SITES_CLOUDFLARE_STORAGE_ENABLED`, `OPENGENI_SITES_LIVE_ENABLED` and
`OPENGENI_SITES_SERVER_CODE_ENABLED` for the API and workers, unless `config`
already sets them. `appRuntime.serverCode.enabled: false` keeps Site SQL and
live hints without server code.

| Value | Default | Purpose |
| --- | --- | --- |
| `appRuntime.enabled` | `false` | Turns the runtime on |
| `appRuntime.sitesDomain` | required | The Sites domain; apps open from `og.<sitesDomain>` |
| `appRuntime.appOrigin` | `config.OPENGENI_PUBLIC_BASE_URL` | The console's https origin |
| `appRuntime.image.tag` / `digest` | chart `appVersion` | The release's image; keep it the same release as your API image |
| `appRuntime.gateway.stallSeconds` | `30` | Restart the gateway when it stops answering this long (5–120) |
| `appRuntime.gateway.clientIpHeader` | `x-real-ip` | The ingress controller's client address header (ingress-nginx and Traefik) |
| `appRuntime.gateway.persistence.size` | `5Gi` | The Site SQL volume |
| `appRuntime.gateway.persistence.storageClassName` / `existingClaim` | cluster default | Where Site SQL lives |
| `appRuntime.serverCode.enabled` | `true` | App server code |
| `appRuntime.serverCode.isolation` | `userNamespace` | How the runner is isolated from the node: `userNamespace`, `runtimeClass` or `none` (see below) |
| `appRuntime.serverCode.runtimeClassName` | unset | A sandboxed runtime for the runner, such as `gvisor` or `kata`; used in place of the user namespace |
| `appRuntime.serverCode.autoscaling.*` | off, 1–3, `600m` | An HPA for the runner, scaling at an average of 600 millicores |
| `appRuntime.serverCode.runnerToken.existingSecret` / `value` | chart-made | Your own Secret (key `token`, preferred), or the token itself (32 characters or more), for the token only the gateway sends the runner. Set one when you render offline (`helm template` without `--dry-run=server`, Argo CD): the chart-made token is kept across `helm upgrade` but would change on every offline render, restarting both pods. After changing the token in your own Secret, restart the gateway and the runner |
| `appRuntime.serverCode.networkPolicy.enabled` | `true` | Lock the runner's network to the gateway |
| `appRuntime.serverCode.networkPolicy.dnsEgress` | `kube-dns` pods | Where the runner may resolve the gateway's name |
| `appRuntime.serverCode.stallSeconds` | `7` | Restart the runner when code holds it this long (6–8) |

## Isolation of app server code

App server code is written by a workspace's agents and members, and runs
for anyone who can open the app, so the runtime treats it as untrusted.
workerd is not a hardened sandbox for hostile code on its own (its README
says so), so the code runs behind several layers:

1. **Its own V8 isolate** per app version, loaded with no network at all
   (`globalOutbound: null`): `fetch`, `connect()` and WebSockets to
   anything are refused by workerd, and `eval` is disabled. Its only binding
   is `HOST`, fixed to its app and version when it was loaded; every call
   through it carries the run's token, which the API checks against that app,
   version and live run, exactly as on Cloudflare. A token taken from one
   run and replayed reaches only that run's own app.
2. **A separate runner pod**: the code never runs in the gateway, which holds
   the Site databases and the gateway secret. The runner holds no data, no
   credentials and no service account token, only a token of its own that the
   gateway must send with each run, so nothing else in the cluster can run
   code there; it caches loaded code by its own digest of the code. It runs
   as a non-root user with a read-only root file system, no capabilities and
   the runtime's default seccomp profile.
3. **Kernel isolation** for the runner, set by `appRuntime.serverCode.isolation`:
   - `userNamespace` (the default) runs the runner in a pod user namespace
     (`hostUsers: false`), so workerd is an unprivileged user that maps to
     no user on the node. It costs nothing, but needs Kubernetes 1.33+,
     containerd 2 or CRI-O, and a kernel with idmapped mounts (for example
     Ubuntu 24.04 nodes, current AKS, GKE and EKS node images, or k3s with
     containerd 2). Clusters that don't support user namespaces may drop the
     setting silently, so the runner checks for itself: outside a user
     namespace it logs why and does not start (server code runs then fail
     with "runtime unavailable"; Site SQL and live hints keep working).
   - `runtimeClass`, or setting `runtimeClassName: gvisor` (or `kata`),
     puts the runner behind a user-space kernel (or a micro-VM) instead.
     gVisor adds about 185 MiB of memory per runner pod and about 2 ms per
     run; with a runtime class the chart requires a runner memory limit of
     at least 768Mi. gVisor doesn't enforce the kernel memory cap the
     supervisor sets (below), so there the supervisor checks workerd's
     memory every 20 ms itself and stops it at the same cap.
   - `none` runs the runner with no isolation beyond workerd. Choose it only
     when everyone who can write apps is trusted.
4. **A NetworkPolicy**, as a second layer, lets the runner reach only the
   gateway (port 8080) and DNS, and accept connections only from the
   gateway. The first layer is workerd itself, which gives app code no
   network at all, so the runner stays closed off on clusters that don't
   enforce NetworkPolicy (many don't, AKS among them, unless a network
   policy engine such as Calico, Cilium or Azure's is installed).

With the chart's global `networkPolicy.enabled`, the gateway also gets a
policy that admits only the ingress controller, the API, the workers and the
runner, and the API's policy admits the gateway. If you set
`networkPolicy.egress.rules`, allow the API and workers to reach the gateway
on port 8080.

We recommend the default user namespace, and gVisor or Kata where people
outside your organization may write apps.

What remains if code escapes V8 (a V8 or workerd bug):

- It is inside the runner process, which sees the other runs on that runner
  while they are in flight: their code, requests and run tokens. With a
  token it could act as that run's app (its data and the calls its server
  code may make) until the run ends. It could not read stored app data or
  secrets.
- It shares the node's kernel. The user namespace keeps it an unprivileged
  user on the node, but a kernel bug would reach the node; gVisor or Kata
  put a separate kernel in between.
- Its network is the pod's. With an enforcing NetworkPolicy that is the
  gateway, whose every route it could call like a browser can, and DNS,
  through which it could leak data it saw. Without one, whatever the pod
  network reaches, which on cloud clusters includes the node's metadata
  service (on AKS, tokens for the kubelet's identity).

Where people outside your organization may write apps on a cluster that
doesn't enforce NetworkPolicy, use gVisor or Kata, or install a network
policy engine.

## How it differs from hosted

- **CPU.** Cloudflare stops one run at its CPU limit. Open-source workerd
  doesn't enforce it, and one runner runs code on one thread, so code that
  never yields delays other apps' runs until the supervisor restarts the
  runner after `stallSeconds` (7), failing every run in flight. Several
  CPU-heavy runs at once can trip it too, even when each stays within its
  own limit. Runs in flight then fail and can be retried; new runs succeed
  once the runner is back (about 2 seconds; the gateway retries a runner it
  can't reach for up to 6). The gateway never sends a run twice: it retries
  only when its health check of the runner, which runs no code, fails, or
  when the runner turns the run away unstarted. A run whose connection
  drops fails, since its code may already have written data.
- **Memory.** Each isolate's JavaScript heap is capped at 128 MB, as on
  Cloudflare; code past it stops the runner process, which the supervisor
  restarts at once. The supervisor also caps what workerd may allocate
  beyond its start at 55% of the runner's memory limit (about 280 MB at the
  default 512Mi): past it, code gets `RangeError: Array buffer allocation
  failed`, or workerd stops and restarts at once: in our test, ten such runs
  in a row never restarted the pod, and the next run succeeded within a
  second each time. Without that cap a large `ArrayBuffer` took the whole
  container past its limit, and Kubernetes restarted it after a back-off
  that grows when it keeps happening (12, then 24 seconds without server
  code). gVisor accepts the cap but doesn't enforce it, so the supervisor
  tests at start whether the kernel enforces it and, where it doesn't,
  stops workerd within 20 ms of going past it. In our gVisor test (768Mi)
  that held: a 1.5 GB buffer, a tight allocation loop and a slow one each
  stopped only the run that caused them, ten such runs in a row never
  restarted the pod, and another app's runs kept succeeding throughout
  (before, each one restarted the pod, and ten in a row left server code
  down for up to 5 minutes at a time in Kubernetes' back-off). workerd keeps
  every app version it loaded, so the runner grows with the versions it has
  run; past 45% of its memory limit, or within 15% of that limit of the cap
  above, the supervisor stops it taking new runs
  (the gateway holds and retries them), gives the runs in progress up to 3
  seconds, and restarts it. New runs wait a few seconds; runs still going
  after those 3 seconds fail. A restarted runner takes runs only once its
  memory cap is on.
- **Site SQL.** The gateway also runs on one thread: a slow query delays
  every app's Site SQL and live hints until it ends, and one that runs past
  `gateway.stallSeconds` (30) restarts the gateway, whose open live
  connections then reconnect. More CPU and memory for the gateway help it
  hold more databases open, not run queries side by side.
- **Rate limits.** Cloudflare's rate limiter isn't available, so the gateway
  doesn't limit request rates per app or visitor. Set limits at your
  ingress if you need them.

Verified on a k3s install (Kubernetes 1.37, containerd 2, NetworkPolicy
enforced) under the default user namespace, gVisor and `none`: from inside
the runner, the cloud metadata address, the Kubernetes API, the kubelet, the
Opengeni API, Postgres, NATS, object storage and the internet were
unreachable, there was no service account token, and code could not reach
another app's data with a captured token. With the NetworkPolicy removed, app code still
reached nothing, and hosts an app lists in `egress` that resolve to private
or metadata addresses were refused. On AKS (Kubernetes 1.35, Ubuntu 24.04,
containerd 2, no network policy engine) the default user namespace worked
with no extra setup, and hostile app code reached neither the metadata
service, the Kubernetes API, the kubelet nor the internet, although the
runner pod's own network reached all of them. On a cluster that dropped the
user namespace, the runner refused to start and said why. A pod in another
namespace could not run code on the runner without the gateway's token.

## Sizing and cost

Measured on one Azure `Standard_D8s_v6` k3s node, Traefik ingress:

| | Gateway | Runner |
| --- | --- | --- |
| Idle memory / CPU | 24–28 MiB / 1–2m | 17–22 MiB / 2m (gVisor: 206 MiB / 8m) |
| Requests (default) | 50m CPU, 96Mi | 50m CPU, 96Mi |
| Limits (default) | 512Mi | 512Mi (no CPU limit) |
| Restart until serving | 2.5–4 s | 1.9–2.6 s |

Latency through the ingress and API (p50, p90): a Site SQL named query 19 ms,
25 ms; a server code run with one app data call 19 ms, 23 ms (gVisor 21 ms,
25 ms); with an insert 28 ms, 32 ms. For comparison, an app data query that
stays in Postgres takes 7 ms. A live hint reaches open pages about 60 ms after
the write (the API gathers notices for 50 ms). Inside the gateway, a SQL
statement takes 1.6–2.3 ms, and on a developer machine one gateway handled
about 550 writes a second across 20 apps.

So the runtime adds about 50 MiB of memory and a few millicores at idle,
and requests 100m CPU and 192 MiB in total: no dedicated machine.

Scaling:

- The gateway is one replica. workerd keeps each Durable Object in one
  process and its SQLite files on one volume, so it scales vertically
  only, and only in memory: more memory keeps more Site databases open, but
  it serves queries one at a time whatever its CPU (about 550 writes a
  second in total on a developer machine). Scale to zero is not offered: the
  gateway holds live connections, starting it takes a few seconds, and idle
  it costs about 25 MiB.
- The runner holds no state, so it may scale out with
  `serverCode.autoscaling`. One runner is enough for most installs.
- The runner's memory limit sets how many app versions it keeps loaded
  (workerd never unloads one): each takes about 1.5 to 5 MB, so at the
  default 512Mi the runner restarts after roughly 50 to 150 distinct
  versions, and the next run of each app loads it again (30 to 40 ms). With
  many active apps, raise `serverCode.resources.limits.memory`.

## Data and backups

Site SQL lives in SQLite files on the gateway's volume. The claim is kept when
the release is uninstalled (`helm.sh/resource-policy: keep`). Pod restarts,
upgrades and node reboots keep it. Losing the node keeps it only when the
storage class is network-attached (Azure Disk, EBS, Persistent Disk); a
node-local class (k3s `local-path`) loses it with the node. Back it up with
volume snapshots, or per app with `app_sql_export`. Postgres keeps every
app's schema migrations and named queries, so an empty database can be
rebuilt (`app_sql_reset` with `schema: "keep"`), without its rows.

Live hints and server code keep no data; app data and server code bundles
stay in Postgres and object storage.

## Code

`apps/site-gateway/runtime/` (workerd configs and the supervisor),
`apps/site-gateway/src/runner.ts`, the runner relay in
`apps/site-gateway/src/app-server.ts`, `docker/app-runtime.Dockerfile`,
the `app-runtime-image` job in `.github/workflows/ci.yml` and the release
candidate build in `.github/workflows/release-candidate.yml`,
`deploy/helm/opengeni/templates/app-runtime.yaml`.
