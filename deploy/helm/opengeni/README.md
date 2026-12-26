# Opengeni chart workload configuration hooks

## Release identity

`config.OPENGENI_DEPLOYMENT_REVISION` is rendered explicitly into each enabled
runtime role, including relay and artifact workers. This non-secret release
identity stays authoritative over runtime Secret defaults and survives ordinary
Helm upgrades without relying on a canary post-renderer. An empty revision adds
no explicit entry. Other provider credentials and configuration keep their
existing precedence. Canary renderers must preserve an already-correct entry's
position so saved values reproduce the same pod template on later upgrades.

## Hook release settings

Migration and catalog-import Jobs read job-scoped settings snapshots rendered
from the incoming release, not the live workload ConfigMap. Each snapshot uses
the Job's hook events and a weight one lower than the Job, so a pre-upgrade
migration sees new config before Helm updates ordinary resources. The canonical
ConfigMap rendering supplies all generated settings as well as `config` values.

When `secret.create=true`, the chart also snapshots the incoming runtime Secret
for each Job. Externally managed runtime and migration Secrets remain external
references: provision their desired contents before invoking Helm. The order
stays config, runtime Secret, then the separate migration Secret; explicit
generated environment entries retain their existing precedence. Catalog import
still takes its owner database URL from the migration Secret.

Snapshots are replaced before the next hook run and deleted after a successful
hook event. They remain available throughout Job execution; Helm performs
successful-hook cleanup only after the event's hooks finish. Custom hook events
and weights follow the corresponding Job. With hooks disabled, snapshots are
ordinary release resources. Disabling a Job disables its snapshots too.

This does not make externally managed Secret updates atomic with rolling pods;
operators must still coordinate changes incompatible with old running pods.

## Service links

Every Opengeni pod sets `enableServiceLinks: false`. Kubernetes otherwise
injects `<SERVICE>_PORT=tcp://<ip>:<port>` variables for each Service in the
namespace. For a Service such as `opengeni-api-metrics` that yields
`OPENGENI_API_METRICS_PORT`, which collides with an Opengeni setting and fails
settings parsing at startup in any pod that does not set it explicitly. Pods
reach services through DNS.

## Workload-local environment

`api.extraEnv` and `worker.extraEnv` accept Kubernetes EnvVar lists and default to
`[]`. API entries affect only its container; worker entries affect both control
and turn containers. Neither list changes the shared ConfigMap or runtime Secret,
so web, artifact roles, migration and catalog-import Jobs do not inherit them.
This matters for settings such as `NODE_EXTRA_CA_CERTS`, whose file must exist
only in the containers with the corresponding volume mount.

```yaml
api:
  extraEnv:
    - name: NODE_EXTRA_CA_CERTS
      value: /etc/telemetry/tls/ca.crt
```

Use these with the volume hooks below; the environment list alone does not mount
or create a certificate. Repeat the settings and mounts under `worker` when
needed. Native `valueFrom` references are supported; keep credentials in Secrets,
not literal values. Values are YAML, not evaluated as templates. Malformed or
duplicate entries, release-identity/role/listener overrides and overrides of
active chart-generated service settings fail rendering. Other workload-specific
variables follow Kubernetes' normal explicit-env precedence over `envFrom`.

## Additional trust beside compute-control TLS

When `computeControl.enabled` and `computeControl.apiTls.secretName` are set,
API and both worker roles use the compute authority through `NODE_EXTRA_CA_CERTS`.
Do not override that variable through `extraEnv` or expect a shared ConfigMap
value to replace the chart-owned environment entry. To retain another private
service authority, explicitly name its public PEM bundle:

```yaml
computeControl:
  apiTls:
    additionalCaConfigMaps:
      - name: telemetry-ca
        key: ca.crt
```

The chart composes these same-namespace ConfigMap keys with the existing compute
`ca.crt` once, before application startup. An init container uses the exact API
or worker image already selected, no network or runtime credentials, read-only
source mounts, and a bounded writable `emptyDir`. Missing, empty, malformed,
non-CA or oversized inputs prevent startup. The completed bundle is read-only in
the application container; the original compute CA mount is retained. No
collector authentication or TLS verification is disabled.

The empty default preserves the existing compute-only path without an init
container. With compute disabled or no API TLS Secret, this optional list is
inactive; other workload trust configuration remains authoritative. Public CA
bundle updates require an ordinary pod rollout: Bun reads `NODE_EXTRA_CA_CERTS`
at process startup, so projected-volume changes alone do not reload trust.

## Volumes

The chart accepts native Kubernetes volume and volume-mount lists at:

| Workload | Pod volumes | Container mounts |
| --- | --- | --- |
| API | `api.extraVolumes` | `api.extraVolumeMounts` |
| Control and turn workers | `worker.extraVolumes` | `worker.extraVolumeMounts` |
| Optional OTEL collector | `observability.collector.extraVolumes` | `observability.collector.extraVolumeMounts` |
| In-cluster PostgreSQL | `postgres.extraVolumes` | `postgres.extraVolumeMounts` |

All eight default to `[]`. Entries are appended, not substituted for built-in
volumes. The collector keeps its `config` volume mounted at `/conf`. Worker
entries apply to **both** worker roles. Collector entries take effect only when
`observability.collector.enabled=true`. No other workloads inherit these lists.

For example, mount an existing same-namespace Secret containing a CA and client
certificate/key in the API (repeat the lists under `worker` and/or
`observability.collector` for those workloads):

```yaml
api:
  extraVolumes:
    - name: telemetry-tls
      secret:
        secretName: telemetry-client-tls
        defaultMode: 0440
  extraVolumeMounts:
    - name: telemetry-tls
      mountPath: /etc/telemetry/tls
      readOnly: true
```

These hooks only mount files; they do not create Secrets, configure TLS/auth,
change NetworkPolicies, or enable telemetry. Configure each exporter/receiver
separately to use the mounted paths (the collector accepts its full configuration
through `observability.collector.config`). Ensure the workload's UID/GID can read
the files. Keep keys out of values files and source control. Use distinct volume
names and mount paths: do not collide with built-in entries such as `config`
or shadow their mount paths. Values
are emitted as YAML, not evaluated as Helm templates. Secret rotation and any
required process reload/restart remain the operator's responsibility; external
Secret contents do not enter the chart's rollout checksum.

### A second disk for PostgreSQL

The in-cluster PostgreSQL can keep a tablespace, for example its largest
indexes, on a disk other than its data volume:

```yaml
postgres:
  extraVolumes:
    - name: fast-disk
      hostPath:
        path: /mnt/fast-disk/postgres
        type: Directory
  extraVolumeMounts:
    - name: fast-disk
      mountPath: /mnt/fast-disk/postgres
```

Create the directory on the mounted disk, owned by the image's `postgres` user
(uid 999) with mode 0700. `type: Directory` then keeps the pod waiting while the
disk isn't mounted, instead of starting on an empty folder. `DirectoryOrCreate`
would create that folder, so don't use it here. Both the server and the
major-version upgrade step get the mount.

Once a tablespace is in use, PostgreSQL needs the volume at every start: keep it
in the values, and don't roll back to a release without it. `pg_restore` needs
`--no-tablespaces` on a server that doesn't have the tablespace.

Render and test locally with Helm on `PATH`:

```sh
helm template opengeni deploy/helm/opengeni -f my-values.yaml
bun test ./deploy/helm/opengeni/test/extra-volumes.test.ts
bun test ./deploy/helm/opengeni/test/extra-env.test.ts
```

The render cases skip explicitly if Helm is absent. CI runs every
`deploy/**/*.test.ts` file, each in its own process, in the `Deployment
artifacts` job, where Helm is installed. Rendering proves manifest
structure, not a live TLS handshake or operational telemetry export. See
[`docs/deployment.md`](../../../docs/deployment.md) for release and deployment
guidance.

## Web assets across rollouts

`web.previousAssets` carries the hashed assets of up to `maxImages` (default 2)
previous web images into each web pod: one init container per image copies
them into an emptyDir that the server reads when an asset is missing locally.
`helm upgrade` finds the images with a `lookup` of the live web Deployment and
its `opengeni.ai/previous-web-images` annotation. Offline renders carry only an
explicit `web.previousAssets.images` list. `ingress.webAssetsIngress` adds an
ingress-nginx Ingress for the hashed asset paths that retries a 404 on another
web pod during the rollout (best effort). Carried images must stay in the
registry for as long as the Deployment carries them, and `helm rollback`
restores the earlier revision's chain. Test both with
`bun test ./deploy/helm/opengeni/test/web-asset-skew.test.ts`. See
[`docs/deployment.md`](../../../docs/deployment.md#web-assets-across-rollouts).

## Replicas and autoscaling

The defaults are highly available (two or more replicas, disruption budgets,
spreading) and are meant for production clusters. To try Opengeni on one
machine, use `values.single-node.example.yaml`, which sets no per-pod caps. For
a small team's cluster, pass `values.small.yaml` first, before your own values
(which override it): one
replica of each Opengeni process with right-sized requests, about 0.5 CPU and
1.75 GiB requested for those processes against 3.2 CPU and 7.5 GiB, limits
unchanged. `test/small-profile.test.ts` renders both profiles.
`values.aks-pilot.example.yaml` is a sizing overlay for a pilot of roughly 20
to 50 people: it turns on the resource-based autoscalers with conservative
bounds, raises the turn worker's memory request and keeps the defaults' other
requests, limits and disruption budgets
([Running on AKS](../../../docs/aks.md#how-it-scales);
`test/aks-pilot-profile.test.ts` renders it).

When a workload's `autoscaling.enabled` is true (API, web, relay, control
worker, turn worker), its HPA owns the replica count. The Deployment then keeps
its live replica count on `helm upgrade` (via `lookup`) and omits `replicas`
when rendered offline (fresh install, `helm template`, GitOps), so an upgrade
never scales a Deployment back to `replicaCount` and kills pods with in-flight
turns. `replicaCount` applies only when autoscaling is off.

Turn pods drain in-flight turns before they exit. The chart surges one
replacement turn pod before removing an old one, and renders
`OPENGENI_TURN_WORKER_SHUTDOWN_GRACE_MS` / `_FORCE_MS` from
`worker.turns.shutdown.graceSeconds` / `forceSeconds`. Unset, they derive from
`worker.turns.terminationGracePeriodSeconds` (default
`worker.terminationGracePeriodSeconds`, 120): 90 seconds of natural completion,
then the recoverable `WORKER_SHUTDOWN` checkpoint and an SDK force stop at 105
seconds, with process exit by 115. Rendering fails for explicit values that do
not fit.

`maxSurge` does not count pods that are shutting down, so a fast-starting
release can run every new turn pod next to every old one that still drains. Set
`worker.turns.minReadySeconds` to at least the drain time (115 at the defaults)
to replace turn pods at the pace the old ones exit, with at most two extra, or
one with `maxSurge: 0` and `maxUnavailable: 1`, which leaves one pod fewer
taking turns until each replacement is ready. A rollout or rollback then takes
about `replicaCount` times that long, so raise Helm's `--timeout` too. See
[`worker-autoscaling.md`](../../../docs/worker-autoscaling.md#deletion-and-shutdown-limitations).

`worker.turns.autoscaling.queueDemand` is an explicit, default-off schema-v1
source contract, not a production acceptance flag. It adds Namespace demand,
queue-only and busy-pod metrics to CPU, memory and agent-only inflight. The
initial policy disables downscale. See
[`worker-autoscaling.md`](../../../docs/worker-autoscaling.md) for prerequisites,
exact semantics, adapter freshness fencing and recovery gates. Its dedicated
`worker-scaler-prometheusrule.yaml` does not alter the accepted legacy alerts.
All Object metrics bind namespace/release/environment/Temporal namespace/queue;
the adapter example must be rebound to that exact rendered source identity.
Atomic completion evidence rejects empty-but-failed classification stages;
queue producer observations expire at 45 seconds, other raw/activity TTLs at 60.
Identity is declared per recording rule, tested with Prometheus 2.55.1 and 3.5.0.
The adapter pairs each value with its same-evaluation expiry on all labels
except the metric name before MAX aggregation, including HA cohorts.

Run real Helm/schema and Prometheus rule fixtures with:

```sh
bun test ./deploy/helm/opengeni/test/queue-demand.test.ts
# All chart tests isolated, all example values linted, upgrade contracts:
bun scripts/check-worker-queue-demand.ts
```

The focused suite requires real binaries: `OPENGENI_HELM` and
`OPENGENI_PROMTOOL` (or `PATH`) override the test tools. The pinned versions and
their official archive digests are in `test/test-tools.json`. CI installs them
up front with `.github/actions/test-tools` and tests never download on a CI
runner; locally on Linux x64 the suite downloads the same pinned archives into a
temporary cache, verifies the pinned digests and reuses a verified install. It
fails rather than silently skipping when tooling is unavailable. Application
dependencies and the lockfile are untouched.

## Upgrade guard

The in-cluster Postgres, Temporal, NATS, Garage and MinIO are off in
`values.yaml` and turned on by a profile file such as
`values.single-node.example.yaml`. A `helm upgrade` that leaves that file out
renders without them, and Helm would delete the running workloads. Instead the
render fails: `templates/_upgrade-guard.tpl` looks up the release's live
Deployments and StatefulSets (those Helm manages for this release, by their
`app.kubernetes.io/component` label) and refuses when the render disables or
renames one of those five. The error names each workload and the value that
would allow it. Pass the same values files as at install, or `--reuse-values`.

To remove one on purpose, for example after moving to managed PostgreSQL, list
it: `--set upgradeGuard.allowRemoval='{postgres}'`. `upgradeGuard.enabled=false`
turns the check off. The StatefulSets' PersistentVolumeClaims come from
`volumeClaimTemplates`, which Helm does not own, so Kubernetes keeps them when a
StatefulSet is deleted and a StatefulSet of the same name binds them again.

Two limits:

- The deployer needs `list` on Deployments and StatefulSets in the release
  namespace. Without it Helm's lookup fails and so does every upgrade; grant it
  or set `upgradeGuard.enabled=false`.
- `helm rollback` doesn't render templates, so rolling back to a revision that
  didn't run a dependency removes it without this check.

The API, workers, web and relay are not guarded: they hold no durable state,
and maintenance drains disable them on purpose. Fresh installs see no live
workloads, and offline renders (`helm template`, client dry runs, Argo CD) cannot
look up, so both render exactly as before; `--dry-run=server` runs the check.
`test/upgrade-guard.test.ts` covers fresh install, upgrade with and without the
profile, intentional removal and offline rendering.

## Bundled PostgreSQL restart on upgrade

The first upgrade to a chart with the bundled PostgreSQL's startup probe
restarts that PostgreSQL once, because its probes changed. Opengeni has a short
database interruption while it does. An external database is not affected.
