# Opengeni Grafana dashboards

Dashboards-as-code for the Opengeni control plane. Eleven boards, each answering a
different "manage and fix problems as soon as they arise" question:

| File | Board | Answers |
| --- | --- | --- |
| `streaming-health.json` | **Opengeni · Streaming Health** | Is streaming sluggish, and *where* — the model, durable append, NATS publish, batching, or SSE connection/reconnect path? The absolute TTFT chart is an unalerted investigation view; the split panels separate Opengeni pre-dispatch latency from provider TTFT (dispatch to first reasoning/answer delta) and show each provider's regression signal (response start where the provider reports it, otherwise first streamed content) as a 30m p90 against its trailing 24h baseline, the inputs of `OpenGeniModelProviderTtftRegression`. |
| `connected-machines.json` | **Opengeni · Connected Machines** | Are Connected Machine control ops healthy — op outcomes, healed faults (the leading indicator), op latency, the fault taxonomy, and the payload wall? |
| `worker-fleet.json` | **Opengeni · Worker Fleet** | Is the fleet keeping up — turns inflight/queued, worker memory vs. limit, HPA replicas, sandbox leases, and whether compaction is firing against context pressure? |
| `sandbox-health.json` | **Opengeni · Sandbox Health** | Are provider operations, creates, lease recovery, checkpoint GC, deadline rotation, draining, and retained-process reconciliation healthy? |
| `turn-startup.json` | **Opengeni · Turn Startup** | Where does queue-to-first-byte time go — worker queue, sandbox/rig/repository/file/tool/model preparation, provider dispatch, or provider response? |
| `api-latency.json` | **Opengeni · API Latency** | Is each interactive API route meeting 500 ms P95 for successful requests, with enough samples and without increasing failures? Compares the selected window with the preceding equal window and keeps all-status history separate. |
| `runtime-failures.json` | **Opengeni · Runtime Failures** | Are alerts firing, scrape targets healthy, synthetic probes fresh, turn workers restarting, recovery exhausted, turns failing or recovering, MCP connections or tool calls broken or slow, sandboxes/providers failing, the API returning 5xx, or the durable write path saturated? |
| `compute.json` | **Opengeni · Compute** | Is Opengeni compute healthy and does it have room — hosts by state with the memory, processors and disk they can still promise, lease renewals and the host group as the control service's leader sees them, the control service's API by route and outcome, and each host's sandboxes, memory, pressure, operations and alarms from the metrics it passes on? Host panels follow the release's hosts through `compute_fleet_host_info`. |
| `meetings-transcription.json` | **Opengeni · Meetings & Transcription** | What do meetings and dictation cost the deployment — CPU, memory and time per audio hour for each stage (audio preparation, conversion, our speaker models, provider wait, dictation cutting), provider spend and stored audio priced per meeting hour at editable cloud rates, how much of the servers meetings take next to everything else, and quality signals (failures, re-runs, diarization fallbacks) next to the cost of each provider path? |
| `automations.json` | **Opengeni · Automations** | Which automations exist (by trigger kind and status), how often they run and with what outcome, what their model calls cost and what share of all model cost that is, and whether runs or spend are ramping? Shows the non-paging alerts' baseline inputs: the trailing 24h hourly averages for runs and spend, and the same hour one week ago for spend. Individual automations are in Organization Insights, never in metric labels. |
| `postgres-orchestrator.json` | **Opengeni · Postgres Orchestrator** | Wherever the Postgres engine runs (`OPENGENI_ORCHESTRATOR=postgres`, a drain, or listed workspaces): how long each message-to-turn-start stage takes, whether due sessions wait for a loop (claim lag), how many loops run or are parked, whether turns are lost or leases taken over, whether LISTEN is up and dispatch retention keeps up, whether a coordinator is alive, and what Temporal still owns during the drain. |

All eleven are theme-agnostic, tagged `opengeni` + `observability`, and carry a
`$datasource` template variable — pick your Prometheus datasource on import; no UID
is hardcoded. The Turn Startup dashboard additionally requires one exact
`$namespace`, `$environment`, and `$release` selection so a shared Prometheus
cannot combine separate Opengeni deployments. Its first-byte latency quantiles
contain successful samples only; the adjacent availability panel separately
shows canonical durable logical turns that terminate failed without a first byte
across generic and subscription transports.

The dashboards offer 30-day views, but a selector cannot manufacture retained
history. The production example's 30-day time limit plus 80 GB size limit does
not guarantee 30 days: Prometheus applies whichever limit is reached first.
Size local storage from measured ingestion or use remote write before relying
on the full window.

The API Latency dashboard also selects one exact deployment, then a method and
route (session creation by default). Successful latency uses the bounded
`status_class="2xx"` histogram label; 1xx through 5xx and `unknown` are separate
series. Existing all-status queries remain valid by summing away that label,
except that a query for one route no longer includes its quick refusals:
requests refused with a 4xx in under a second share `route="rejected"` in this
histogram. Count refusals per route with `opengeni_http_requests_total`.
Success-only history starts when the new emitter is deployed and covers only
updated processes during a mixed rollout. Never compare a success-only P95 with
an older all-status P95. The adjacent counts and exact ≤500 ms bucket fraction
help assess sparse traffic and histogram interpolation. Synthetic probes and
automation remain included; these are handler timings, not browser or model
completion latency. Treat streaming and long-running tool routes separately.

The dashboard query regression tests can execute against Prometheus itself:

```bash
OPENGENI_TEST_PROMTOOL=/path/to/promtool bun test ./deploy/observability/dashboards/api-latency.test.ts
```

Without `promtool`, the structural checks still run and query evaluation is
explicitly skipped.

## Importing

**Grafana UI** — Dashboards → New → Import → Upload JSON file (or paste), then select
your Prometheus datasource for the `$datasource` prompt.

**Provisioned (file provider)** — mount this directory and point a provider at it:

```yaml
# /etc/grafana/provisioning/dashboards/opengeni.yaml
apiVersion: 1
providers:
  - name: opengeni
    type: file
    options:
      path: /var/lib/grafana/dashboards/opengeni
      foldersFromFilesStructure: true
```

**Opengeni Kubernetes observability wrapper** — install the chart rooted at
`deploy/observability`. It renders one deterministic ConfigMap per file directly
from this directory, labels it for the Grafana sidecar, records the content hash
and source revision, and installs the pinned Prometheus/Grafana stack. See
[`../README.md`](../README.md).

**Existing Kubernetes sidecar** — if the cluster already has a compatible Grafana
sidecar, wrap each file in a ConfigMap carrying the sidecar's discovery label
(default `grafana_dashboard: "1"`). The wrapper chart can provision only these
ConfigMaps with `kube-prometheus-stack.enabled=false`; manual creation remains a
fallback for non-Helm installations. Example:

```bash
kubectl create configmap opengeni-streaming-health \
  --from-file=streaming-health.json \
  --dry-run=client -o yaml \
  | kubectl label --local -f - grafana_dashboard=1 -o yaml \
  | kubectl apply -f -
```

## Metric sources

Most panels read **app-emitted** series scraped from Opengeni's `/metrics` endpoints.

Runtime Failures includes **Sandbox visibility-check failures**, separating an
invisible destination, unsuccessful shell exit, still-running check, invalid
confirmation, and a thrown provider error. These are bounded reason categories,
not raw error-message labels. Exact checked path, workspace root, command,
returned output, exit code, and yielded provider handle are preserved in the
authenticated `turn.failed` or `turn.recovery.requested` event's
`materializationDiagnostic` field. Provider errors keep their existing recovery
classification. Use the
session events API with `payloadMode=full` to retrieve them. The detail-only
`failureDiagnostics` summary is intentionally smaller than that event.
An unfinished check is not evidence that a directory is absent. This telemetry
does not retry materialization or an agent turn, and a later successful Continue
does not prove the earlier cause. Existing historical generic failures cannot
be enriched retrospectively with output that was never retained.

Modal's fixed visibility probe observes its own provider output cursor rather
than a retained agent command. Its bounded observation deadline remains a
`command_pending` failure, not proof of a missing path or process termination.
When known, `materializationDiagnostic.providerExecution` preserves the exact
sandbox/task/exec identity for investigation; it is not a durable command alias.
Neither those identities nor raw output enter public metric labels.

Enable scraping via the chart:

```yaml
observability:
  metrics: { enabled: true }
  serviceMonitor: { enabled: true }   # api + worker + relay ServiceMonitors
  prometheusRule: { enabled: true }   # the starter alerts (see ../../helm/opengeni/templates/prometheusrule.yaml)
```

App series used here (non-exhaustive): `opengeni_stream_ttft_seconds`,
`opengeni_model_provider_ttft_seconds`, `opengeni_model_request_pre_dispatch_seconds`,
`opengeni_stream_inter_delta_gap_seconds`, `opengeni_stream_batch_flush_*`,
`opengeni_session_event_append_seconds`, `opengeni_session_event_publish_seconds`,
`opengeni_sse_connections_*`, `opengeni_sse_delivery_bound_events_total`,
`opengeni_http_request_duration_seconds`,
`opengeni_model_input_tokens`, `opengeni_context_compaction_starts_total`,
`opengeni_context_compactions_total`,
`opengeni_context_compaction_pending`,
`opengeni_context_compaction_oldest_pending_age_seconds`,
`opengeni_context_compaction_monitor_fresh`,
`opengeni_machine_op_*`, `opengeni_turns_*`, `opengeni_sandbox_leases`,
`opengeni_sandbox_operations_total`, `opengeni_sandbox_operation_duration_seconds`,
`opengeni_sandbox_materialization_verification_failures_total`,
`opengeni_turn_startup_phase_duration_seconds`,
`opengeni_turn_worker_preparation_duration_seconds`,
`opengeni_turn_startup_milestone_duration_seconds`,
`opengeni_sandbox_inventory_refresh_timestamp_seconds`,
`opengeni_sandbox_checkpoint_artifacts`, `opengeni_sandbox_rotation_backlog`,
`opengeni_sandbox_checkpoint_staleness`, `opengeni_sandbox_checkpoint_age_max_seconds`,
`opengeni_workspace_capture_skipped_total`,
`opengeni_sandbox_leases_expired_draining`, `opengeni_retained_processes_*`,
`opengeni_model_call_duration_seconds`, `opengeni_mcp_lifecycle_operations_total`,
`opengeni_mcp_lifecycle_operation_duration_seconds`, `opengeni_mcp_tool_calls_total`,
`opengeni_mcp_tool_call_duration_seconds`,
`opengeni_turn_worker_death_recoveries_total`,
`opengeni_turn_returned_attempt_recoveries_total`,
`opengeni_turn_worker_memory_guard_utilization_ratio`,
`opengeni_turn_worker_memory_guard_target_ratio`,
`opengeni_turn_worker_memory_guard_emergency_ratio`,
`opengeni_turn_worker_memory_guard_available_bytes`,
`opengeni_turn_worker_memory_guard_process_rss_ratio`,
`opengeni_turn_worker_memory_guard_breach_seconds`,
`opengeni_turn_worker_memory_guard_drains_total`, and the prom-client defaults
(`opengeni_process_resident_memory_bytes`).

Some Worker Fleet panels and recording rules also read **cluster-infra** series:
container working sets from cAdvisor/kubelet; pod, phase, resource-limit, HPA,
and node-readiness data from kube-state-metrics; memory/I/O PSI, system-disk
busy time, swap, and node
identity from node-exporter; and runtime errors plus instance-to-node identity
from kubelet. If an exporter is absent, the dependent cluster panels and alerts
are empty. The app-emitted memory-guard panels remain available without a
container memory limit and expose both whole-host and effective finite-cgroup
headroom directly from the turn worker.

Sandbox inventory metrics are complete database projections emitted by whichever
control replica executes the global reaper activity. Never sum those replicated/stale
samples directly. The chart's `opengeni:*:fresh_max` recording rules first require the
matching projection domain to have refreshed on the same scrape target within the
configured freshness window (five minutes by default), then take the authoritative
maximum. Helm rejects a freshness window shorter than three configured sandbox-reaper
periods. A blank recorded series is an inventory
telemetry failure, not a healthy zero; `OpenGeniSandboxInventoryProjectionStale`
alerts on that condition.

Sandbox Health also shows `opengeni_sandbox_provider_missing_before_capture_total`
by bounded backend. It increments only after an exact lease commits cold with
`providerMissingBeforeCapture=true` (not on a failed probe, stale claim, or
duplicate drain). `OpenGeniModalProviderMissingBeforeCapture` alerts on an
observed Modal loss independently of the overdue rotation inventory; the
first-observation arm covers a new counter with just one scrape sample. This
does not assert that all files were lost: an earlier published archive may be
restorable. Inspect the authenticated `sandbox.box.terminated` event and the
lease recovery state for the affected sandbox. Neither provider identity nor
workspace/session identifiers are metric labels. Deadline-specific
legacy-process-blocked inventory is not exposed by the current backlog
projection; a separate DB projection is needed before an alert can distinguish
that condition from the existing `process_blocked` count.
`OpenGeniSandboxDeadlineProcessBlocked` warns on that general count after ten
minutes while the provider is still available; it does not claim the blocker
is a legacy command or that the rotation has already failed.

The Modal checkpoint fallback panel and
`OpenGeniModalCheckpointFallbackSelected` warning read the separate
`opengeni_sandbox_checkpoint_fallback_total{backend="modal",outcome=~"selected|selected_shared"}`
counter (`selected_shared` when the whole sandbox group received the
checkpoint). A selection is recorded after a durable authorization receipt and
before restore; it remains an operator signal even if the session later
continues successfully. It is not proof of restore success or of complete
file recovery. Both loss and fallback panels retain namespace/release/environment
identity so a shared Prometheus cannot attribute one deployment's loss to
another. The warning covers the first scrape sample of a newly created counter
without using session or provider identifiers as metric labels.
The separate durable observations panel reads a fresh, release-scoped count
from committed audit receipts over the same 30-minute window. It keeps the
operator alert visible if a worker exits after committing recovery but before
its process-local counter can be scraped.

The Modal empty-workspace continuity panel and
`OpenGeniModalFreshWorkspaceContinuity` warning read the same counter with
`outcome="fresh_workspace"`, plus the durable `fresh_workspace_selected`
observation kind. It fires when a definitively lost group had no usable
checkpoint and continued on a new empty workspace after every member received
its warning receipt. It is an operator signal, not a failure: investigate why no
restorable checkpoint existed (capture cadence, deadline rotation, restore
failures); the lost archive and checkpoint references remain on the lease.

> `machine.link.*` and `machine.op.*` are session-scoped **timeline events**, not
> Prometheus series — a machine's link history lives in the session timeline (which
> carries the workspace/session context Prometheus omits). The Connected Machines
> board is the aggregate op-outcome view.

Runtime Failures also shows **Turn cleanup in progress** by bounded stage and
**Slow turn cleanup stages**. These describe physical cleanup after agent
execution ends, including already-completed logical turns. Inspect the exact
Temporal activity heartbeat (`phase=finalizing`, `finalizationStage`, and
`finalizationStageStartedAt`) to correlate a session. A single cleanup stage
stalled for five minutes triggers worker containment without claiming remote
writer quiescence or retrying the completed logical turn. The slow-stage counter
records a thirty-second observation while the worker remains scrapeable; a slow
stage may still finish. Exact containment exits are recorded in the bounded log
and should be correlated with worker restarts, not inferred from that counter.
