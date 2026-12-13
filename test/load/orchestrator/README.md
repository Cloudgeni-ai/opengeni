# Orchestrator load and chaos harness (Azure test environment)

Test tooling for comparing Opengeni's Temporal backend with the Postgres
orchestrator (`OPENGENI_ORCHESTRATOR=temporal|postgres`) on one disposable
environment. Nothing here changes product code; the environment is built from
the repo's own Terraform (`deploy/terraform/azure`) and Helm chart.

Everything runs inside one resource group: `rg-opengeni-pgorch-test` for the
load/chaos comparison (phases 1–4, deleted), `rg-opengeni-pgorch-soak` for the
pre-merge soak (`profiles/soak.env`; continuous exerciser in
[`soak/README.md`](soak/README.md)), both North Europe. The API is not exposed outside the cluster (no ingress); reach it with
`kubectl port-forward`.

## Layout

| Path | What it does |
|---|---|
| `azure/tf.sh` | Terraform wrapper (repo module unchanged, remote state in the test RG, `plan-guard.py` refuses any change outside the RG, resource-group changes and deletes) |
| `azure/scale-nodes.sh <n>` | Scale the AKS node pool for a load level |
| `azure/acr-token.sh` | ACR refresh token through the token exchange (for docker login on the build VM) |
| `images/build-and-push.sh` | Build the repo's images from a commit on the dev VM and push them to the test ACR |
| `deploy/deploy.sh` | Deploy or upgrade: DB bootstrap, fake model, Prometheus, NATS, Temporal (official chart on the test flexible server), Opengeni chart |
| `fake-model/server.ts` | Deterministic OpenAI-compatible model server (Responses and Chat Completions, streaming, tool calls) |
| `loadgen/loadgen.ts` | In-cluster load generator (`run`, `storm`, `analyze`) |
| `run-level.sh` / `level-collect.sh` | One load level end to end; collect is resumable |
| `chaos/run.sh <scenario>` | Chaos scenarios under a probe load; `chaos/analyze.py` writes `chaos.md` |
| `deploy/tenants.sh <n>` | Seed n load-test organizations (one workspace and workspace API key each) so load spreads over organizations like production; keys go to the Secret `loadtest-tenants` |
| `deploy/notify-triggers.sh status\|disable\|enable` | Diagnostic only: switch the hot session-list NOTIFY triggers off for one run and back on |
| `metrics/collect.sh` | SQL snapshots, Azure Monitor metrics, Prometheus pod CPU/memory, turn accounting, Postgres wait-event samples |
| `metrics/temporal-stages.py` | Message → turn start stage breakdown from Temporal workflow history |
| `metrics/pg-stages.py` | The same breakdown in Postgres mode, from `orchestrator_turn_dispatches` (rows are kept 6 h) |
| `metrics/report.py` | Markdown report per level |
| `metrics/compare.py <level dirs…>` | Side-by-side table of levels (Temporal vs Postgres) |
| `metrics/schedule-fires.py` | Scheduled-task fire delay: nominal time → fire job start and → `fired_at`, one-shot and every-minute, with per-organization start pacing separated (written as `schedule-fires.md` by `level-collect.sh`) |
| `chaos/cutover.sh` | Cutover rehearsal under 1x load: drain → flip → drain check → rollback → forward (`RESUME_FROM=<phase>` resumes; `ROLLBACK=0` stops after the drain check, the short form; `ONCE_TASKS=<n>` and `ONCE_WINDOW=<s>` add one-shot tasks spread over organizations and that window); `chaos/cutover-report.py` reports per phase |
| `confirm.sh` | Short confirmation of a Postgres image after a cutover: Postgres-only deploy, optional unmeasured warm-up (`WARMUP=<level>`, `WARMUP_SECONDS`, default 600) followed by `VACUUM ANALYZE`, levels (default 1x 2x 3x 5x) and chaos (default turn-worker kill, Postgres restart) |
| `deploy/fresh-db.sh <suffix>` | Start on a fresh application database: renames `opengeni` to `opengeni_<suffix>` (nothing dropped), creates an empty one and bootstraps it |
| `realmodel/check.sh` | A few real-model turns through a workspace model connection (provider key by secret reference); `realmodel/check.sh revoke` removes the connection |
| `RESULTS-temporal-baseline.md` | Temporal baseline numbers |
| `RESULTS-postgres-comparison.md` | Cutover rehearsal, Postgres levels and chaos side by side with Temporal |

Private state (kubeconfig, generated values, passwords, raw results) lives in
`$HARNESS_STATE_DIR` (default `~/.opengeni-pgorch-harness`, mode 700) and is never
committed. It needs a file `$HARNESS_STATE_DIR/env` with `ARM_TENANT_ID`,
`ARM_SUBSCRIPTION_ID`, `PG_ADMIN_PASSWORD`,
`PG_APP_PASSWORD`, `PG_TEMPORAL_PASSWORD` and `OPENGENI_ACCESS_KEY` (generate
the last four with `openssl rand -hex 24`).

Azure sign-in needs no secret. On the dev VM pgorch-soak-dev the scripts use
its managed identity `id-pgorch-soak-dev` (client id
`e174230c-423d-4261-840b-c3fd09c365c2`; Contributor on `rg-opengeni-pgorch-soak`
and Storage Blob Data Contributor on `pgorchsoaktfstate`). In an Opengeni
managed sandbox they use the workspace cloud identity (`ARM_USE_OIDC` and the
federated token file are already set). A legacy `ARM_CLIENT_SECRET` still works
if set, but the shared service principal is being retired.

Tools: terraform, kubectl, helm, bun, python3, curl. No az CLI needed (ARM REST
with a managed-identity or federated token).

## Fake model directives

The load generator puts a directive in each user message; the fake model reads
it from the last user message:

```
[[fake {"id":"run-s1-t3","ttfbMs":1000,"streamMs":26000,"chunks":26,
        "tool":"wait_for_input","toolArgs":{"reason":"...","timeoutSeconds":30,"reply":"Waiting."},
        "onRepeat":{"streamMs":300}}]]
```

`tool` is called on the first model request of the turn (matched by name or
suffix among the offered tools); the request after the tool output answers with
text. Requests without tools (session titles) ignore directives. `/stats`,
`/metrics` and `/arrivals?since=<ms>` expose counters, including
`repeat_first_requests` (the same turn's first request seen twice without a
planned re-run).

## Rerun against a new image (for example the Postgres orchestrator)

```bash
export HARNESS_STATE_DIR=~/.opengeni-pgorch-harness
cd test/load/orchestrator
# 0. Start the stopped environment
. lib/common.sh; . lib/kube.sh
arm POST "$PG_PATH/start?api-version=2022-12-01" '{}'
arm POST "$AKS_PATH/start?api-version=2024-09-01" '{}'   # then: refresh_kubeconfig
# 1. Build and push images for a commit (on the dev VM, see images/build-and-push.sh)
COMMIT=<sha> images/build-and-push.sh
# 2. Deploy in Postgres mode. From a running Temporal deployment, rehearse the
#    documented cutover first (keeps Temporal installed, drain true):
#      IMAGE_TAG=<tag> TENANTS=40 chaos/cutover.sh CUT-2
#    then go Postgres-only (removes OPENGENI_TEMPORAL_HOST, upgrades the app,
#    then uninstalls the Temporal chart; its databases stay for a rollback):
IMAGE_TAG=<tag> OPENGENI_ORCHESTRATOR=postgres TEMPORAL_ENABLED=0 deploy/deploy.sh
#    Back to Temporal (reinstalls the chart on its kept databases):
#      IMAGE_TAG=<tag> OPENGENI_ORCHESTRATOR=temporal deploy/deploy.sh
#    The 40 load-test organizations live in the database and survive redeploys;
#    (re)create them after a fresh database with: deploy/tenants.sh 40
# 3. Load levels (1x = 90 sessions) over 40 organizations, same as the baseline;
#    scale nodes first for big levels
azure/scale-nodes.sh 7
export OPENGENI_ORCHESTRATOR=postgres IMAGE_TAG=<tag> TENANTS=40
./run-level.sh P-1x-mt 1 600
./run-level.sh P-2x-mt 2 600
./run-level.sh P-3x-mt 3 600
TURN_REPLICAS=30 ./run-level.sh P-10x-mt 10 480
metrics/compare.py $HARNESS_STATE_DIR/results/{T,P}-1x-mt $HARNESS_STATE_DIR/results/{T,P}-3x-mt
# 4. Chaos (same probe as the baseline): all eight scenarios in sequence,
#    or name some: PREFIX=P-C chaos/run-all.sh kill-turn-worker pg-restart
PREFIX=P-C chaos/run-all.sh 2>&1 | tee "$HARNESS_STATE_DIR/chaos-all.log"
# Short confirmation of a later image (phase 3): fresh database, short cutover,
# then Postgres-only levels and the two key chaos scenarios
#   TEMPORAL_TOO=1 deploy/fresh-db.sh p3   # keeps the old databases as *_p3
#   IMAGE_TAG=<tag> OPENGENI_ORCHESTRATOR=temporal deploy/deploy.sh && deploy/tenants.sh 40
#   IMAGE_TAG=<tag> ROLLBACK=0 chaos/cutover.sh CUT-3
#   IMAGE_TAG=<tag> PREFIX=P3 ./confirm.sh
# Phase 4 form (fresh database, one-shot schedules, warmed database, 1x and 2x, one kill):
#   TEMPORAL_TOO=1 deploy/fresh-db.sh p4
#   IMAGE_TAG=<tag> OPENGENI_ORCHESTRATOR=temporal deploy/deploy.sh && deploy/tenants.sh 40
#   IMAGE_TAG=<tag> ROLLBACK=0 ONCE_TASKS=40 ONCE_WINDOW=780 chaos/cutover.sh CUT-4
#   IMAGE_TAG=<tag> PREFIX=P4 WARMUP=2 LEVELS="1 2" CHAOS=kill-turn-worker ./confirm.sh
# 5. Stop
arm POST "$AKS_PATH/stop?api-version=2024-09-01" '{}'
arm POST "$PG_PATH/stop?api-version=2022-12-01" '{}'
```

Each level writes `$HARNESS_STATE_DIR/results/<name>/report.md` (plus raw
NDJSON, `summary.json`, SQL snapshots, Azure Monitor and Prometheus summaries,
accounting). If the shell running a level dies, the load keeps running in the
cluster: `./level-collect.sh <name>` finishes the collection.

`run-level.sh` and `chaos/run.sh` record the deployed backend, drain mode and
image tag (read from the cluster, not from the caller's environment). In
Postgres mode stages 4–5 come from `metrics/pg-stages.py` and stages 2–3 from
the engine's `opengeni_orchestrator_stage_seconds` histogram
(`orchestrator-stages.tsv`); `compare.py` shows both.
