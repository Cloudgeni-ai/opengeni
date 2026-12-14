# Landing fault runs for PR #8574 (2026-12-13 to 2026-12-14)

These are the final fault-injection runs before landing the Postgres orchestrator (PR #8574,
branch `pgorch/postgres-orchestrator`). Every run used that head's own harness
(`test/fault-injection`) on the dev VM `pgorch-soak-dev` (16 vCPU, 62 GB), with a fresh
pgvector pg17 database and a fresh NATS per run. The model was the fake model server only.

The PR head moved many times during the runs. Each time it moved, the runs whose code
paths changed were stopped, archived and restarted on the new head. The other runs were
kept when the change was provably inert for them (see [Which runs cover which
head](#which-runs-cover-which-head)).

## Verdict

- **The final head `22db80248e` passes.** Netcut passed 9/9, and the 60 min
  `--moves --cutover` run passed with 0 violations, 0 stuck work and 0 unexpected exits.
  Its only findings were 2 known `once_due_before_saved`.
- **No failing violation in any run, on any head**, including the full 8 h cutover run
  (`ab2f4f0d73`, 47,563 messages, 778 faults). Across every run there were 0 suspects, 0
  stuck work and 0 unexpected process exits. `rerun_after_committed_reply` and
  `rerun_before_reply_history`, which are now failing kinds, never occurred.
- **Netcut passed 9/9 on every head it ran on**, with stable recovery times: the long-turn
  takeover median was 18.3–18.6 s on every head.
- **The only findings are accepted known kinds:** `once_due_before_saved` (10) and
  `wait_timeout_after_failed_wait` (3) in the 8 h cutover run, and `once_due_before_saved`
  (2) in the final 60 min run.
- **No product or harness bug was found**, so the branch `pgorch/landing-fixes` was not
  created.
- **Postgres load is flat across heads.** The commit-time deferred list-hint trigger
  (`071e91e531`) shows no noticeable cost: commits/s and CPU stay within the same band as the
  fault timing varies.

## Profiles

| Name | Command | What it covers |
|---|---|---|
| netcut | `--scenario netcut --iterations 3` | 3 × short/long/zombie: a worker cut off Postgres/NATS mid-turn, its lease taken over, fenced on return |
| 9101 cutover | `--profile long --duration 8h --cutover --seed 9101` | 8 processes, global cutover flips. Every process runs `OPENGENI_ORCHESTRATOR_DRAIN=true`, so the Postgres engine always runs as the full runtime. |
| 9102 moves + cutover | `--profile long --moves --cutover --seed 9102` | per-workspace moves and cutover flips. `--moves` sets `DRAIN=auto` and the Temporal default primary, so processes start dormant and start the engine in place (what staging runs). |
| 9103 moves only | `--profile long --moves --seed 9103` | per-workspace moves, no cutover. The cutover marker is never written, so every new listing starts the engine in place in running processes for the whole run. |

Fault mix (long profile): kill, SIGSTOP pause, LISTEN reset, NOTIFY drop, Postgres
latency, partition, connection reset and outage, plus cutover flips and workspace moves.
Planned faults over 8 h: 933 for 9102 and 918 for 9103.

## Results per head

All long runs below have 0 violations, 0 suspects and 0 stuck work cases. A run marked
"stopped" was stopped early because the PR head moved. Its counts are at the stop.

| Head | Netcut | 9101 cutover | 9102 moves + cutover | 9103 moves only |
|---|---|---|---|---|
| `a83706796181` | PASS 9/9 | stopped 212 min: 21,580 msgs, 359 faults, 17 flips | stopped 212 min: 21,204 msgs, 342 faults, 46 moves | – |
| `2bdea4acdc` | PASS 9/9 | stopped 180 min: 18,373 msgs, 297 faults | stopped 180 min: 18,232 msgs, 285 faults, 45 moves | – |
| `d0e2d011db` | PASS 9/9 | stopped 170 min: 17,272 msgs, 295 faults | stopped 170 min: 17,042 msgs, 285 faults, 45 moves | – |
| `071e91e531` | PASS 9/9 | stopped 160 min: 16,568 msgs, 279 faults | stopped 160 min: 15,724 msgs, 270 faults, 42 moves | – |
| `ab2f4f0d73` | PASS 9/9 | **full 8 h (482 min): PASS**, details below | stopped 55 min: 5,461 msgs, 20 moves | – |
| `278a9cd2a6` | (ab2f4f0 stands) | (ab2f4f0 stands) | stopped 134 min: 13,416 msgs, 215 faults, 33 moves | – |
| `39a39812ae` | (ab2f4f0 stands) | (ab2f4f0 stands) | stopped 122 min: 11,813 msgs, 192 faults, 32 moves | – |
| `7660c7f119` | (ab2f4f0 stands) | (ab2f4f0 stands) | stopped 65 min: 6,423 msgs, 22 moves | – |
| `8a57e594ed` | (ab2f4f0 stands) | (ab2f4f0 stands) | stopped 126 min: 12,808 msgs, 201 faults, 33 moves | – |
| `7f0ad2068e` | (ab2f4f0 stands) | (ab2f4f0 stands) | stopped 132 min: 13,122 msgs, 211 faults, 33 moves | stopped 132 min: 13,176 msgs, 228 faults, 42 moves |
| `b21aa0b2cc` | – | – | **stopped 288 min: 29,908 msgs, 465 faults, 29 flips, 62 moves** | **stopped 288 min: 28,881 msgs, 495 faults, 79 moves** |
| `68359673a9` | – | – | stopped 139 min: 13,667 msgs, 226 faults, 35 moves | stopped 139 min: 14,039 msgs, 240 faults, 43 moves |
| `88d36852cd` | – | – | stopped 67 min: 6,939 msgs, 22 moves | stopped 67 min: 6,808 msgs, 14 moves |
| **`22db80248e` (final)** | **PASS 9/9** | – | **60 min: PASS**, details below | – |

Bendik decided on 2026-12-14 that the `b21aa0b2cc` runs (288 min each) count as the long
evidence for the moves profiles. Later heads get only a netcut and a 60 min moves +
cutover run.

### Final head `22db80248e`: 60 min `--moves --cutover` (seed 9102)

- PASS, exit 0. All four invariants held. Violations: none. Known findings: 2
  (`once_due_before_saved`).
- Faults injected: 101 (kill 11, pause 20, listen_reset 9, notify_drop 13, pg_latency 6,
  pg_partition 15, pg_reset 4, pg_outage 1, cutover_flip 2, workspace_move 20). There were
  21 moves and 0 move failures. Settle after faults: 82.2 s.
- 6,708 messages accepted, 0 unknown, 0 rejected. 7,027 turns (63 cancelled), 387 retried
  turns, 6,628 committed replies, 336 timer turns, 394 jobs accepted.
- Stuck-work checker: 0 found, 0 repairs, 0 check failures. Unexpected exits: none.

### 9101 cutover, full 8 h on `ab2f4f0d73`

- PASS, exit 0. All four invariants held: `no_lost_turn`, `no_double_execution`,
  `no_stuck_work` and `no_repair_without_fault`.
- Faults injected: 778 (kill 185, pause 109, listen_reset 83, notify_drop 97, pg_latency
  83, pg_partition 100, pg_reset 55, pg_outage 19, cutover_flip 47). Settle after faults:
  78.7 s.
- 47,563 messages accepted, 0 unknown, 0 rejected. 49,764 turns (49,214 completed, 550
  cancelled), 52,874 attempts, 3,091 retried turns, 46,887 committed replies, 2,343 timer
  turns. Jobs: 2,657 accepted, 2,489 dispatched, 158 skipped while paused.
- Known findings: 13 (`once_due_before_saved` 10, `wait_timeout_after_failed_wait` 3).
  Failing violations: none.
- Stuck-work checker: 0 found, 0 repairs. 18 check failures happened during Postgres
  faults; the checker was seen in 478 of 482 minutes.
- Unexpected process exits: none.

### Netcut recovery (3 iterations per case, min / median / max)

| Case | Measure | `ab2f4f0d73` | `22db80248e` (final) |
|---|---|---|---|
| short | restore → completed | 13.0 s | 13.0 / 13.1 / 13.3 s |
| long | cut → lease lost | 17.3 / 17.5 / 17.8 s | 17.2 / 17.7 / 17.8 s |
| long | cut → redispatch | 17.7 s | 17.4 / 17.8 / 18.1 s |
| long | cut → takeover | 18.2 / 18.5 / 19.3 s | 18.2 / 18.6 / 19.3 s |
| long | cut → completed | 43.5 / 43.8 / 44.6 s | 43.5 / 43.9 / 44.6 s |
| long | restore → fenced | 7.4 s | 7.5 / 7.7 / 7.7 s |
| long | restore → quiesced | 13.6 s | 7.6 / 7.8 / 13.9 s |
| long | cut → victim stopped | 23.0 s | 22.9 / 23.0 / 23.0 s |
| zombie | cut → lease lost | 17.4 s | 13.2 / 13.7 / 17.7 s |
| zombie | cut → takeover | 18.3 s | 14.1 / 14.7 / 18.6 s |
| zombie | cut → completed | 78.7 s | 74.5 / 75.0 / 79.0 s |
| zombie | restore → fenced | 3.5 s | 2.6 / 4.1 / 7.5 s |

Earlier heads gave the same numbers within about 0.5 s (long takeover 18.3–18.6 s,
completed 43.6–43.9 s; zombie completed 76.3–77.4 s).

## Which runs cover which head

Each head change was checked against what each profile actually runs, using the code at
the new head.

- **`278a9cd2a6`** added a per-workflow-id advisory-lock start fence, used only for
  workspaces listed in `orchestrator_workspace_engines`. Only `--moves` writes that table
  (`test/fault-injection/moves.ts`, through the operator request). The 9101 database had
  0 rows after 54 min and 3 flips, and netcut never moves anything. So 9101 and netcut
  were kept, and 9102 was restarted.
- **`39a39812ae`** added a one-connection fenced start, and made a process wait for its
  in-flight unfenced starts before acknowledging a move. The wait runs only when a routing
  read finds a waiting move. With no listed rows it never runs, and the scope-less
  `startWorkflow`/`latestRun` defaults are unchanged. 9101 and netcut were kept.
- **`7660c7f119`** and **`8a57e594ed`** changed the in-place activation path:
  `awaitPublish`/`publish()` and the publish ordering. Cutover without `--moves` sets
  `DRAIN=true`, so `resolveOrchestratorEngines` gives `postgres: true` and every process
  opens the full runtime directly. The dormant (`DRAIN=auto`) path never runs there.
  9101 and netcut were kept.
- **`7f0ad2068e`** added refusal of held-workspace starts in dormant processes, and a
  retry of a refused credential renewal. Both are gated on the dormant mode
  (`activation.held()`, `startsHeld: mode === "marker"`) or on the new refusal error.
  9101 and netcut were kept, and 9103 (moves only) was added.
- **`b21aa0b2cc`** and later heads merge main. That brings code 9101 and netcut had not
  run (agent `stop`, session archive, cloud identities), so netcut was rerun and the moves
  runs restarted. **`68359673a9`** changed the Postgres schedule path, so the 9101 run no
  longer stands for later heads. Bendik then decided that no more 8 h runs are needed
  per head.

The 9102 log on `39a39812ae` shows that the moves profile exercises the in-place
activation. In 122 min there were 8 warn-level "Workspaces are listed … started the
Postgres engine in this API/process" lines, which are running processes starting the
engine on a later check. There were also 39 "cutover marker present: started …" lines,
which are restarts. Once the first cutover flip writes the marker, later moves no longer
start the engine in place in running processes. That is why 9103 (moves only, no marker)
was added.

## Postgres load (5-minute sample at minute 161–166 of each long run)

Measured with `pg-sample.sh`: commits/s, rows written/s, WAL KB/s, container CPU (% of one
core) and average client connections.

| Head | Run | Commits/s | Rows/s | WAL KB/s | CPU | Conns |
|---|---|---|---|---|---|---|
| `d0e2d011db` (baseline) | 9101 | 268.8 | 419 | 590 | 153 % | 116 |
| `d0e2d011db` (baseline) | 9102 | 407.9 | 791 | 1,000 | 207 % | 109 |
| `071e91e531` | 9101 | 392.0 | 730 | 930 | 211 % | 116 |
| `071e91e531` | 9102 | 380.6 | 638 | 860 | 184 % | 114 |
| `ab2f4f0d73` | 9101 | 375.8 | 632 | 803 | 185 % | 109 |
| `b21aa0b2cc` | 9102 | 366.7 | 693 | 894 | 201 % | 111 |
| `b21aa0b2cc` | 9103 | 338.6 | 620 | 825 | 210 % | 107 |

The two seeds moved in opposite directions between `d0e2d011db` and `071e91e531`, and the
later heads sit in the same 340–410 commits/s and 185–210 % CPU band. This is fault-timing
noise; the deferred list-hint trigger shows no measurable cost.

## Environment, cleanup and cost

Azure calls used the dev VM's managed identity `id-pgorch-soak-dev` (Contributor on the
resource group only) or the workspace federated identity. The shared service principal
secret was not used.

- **Dev VM `pgorch-soak-dev`:** deallocated on 2026-12-14 at 19:38 UTC. The instance view
  shows `PowerState/deallocated`. Before that, the h2h containers, the `h2h-fi-net`
  network and `/w/h2h` were removed. Run summaries (without logs and timelines) are
  archived off the VM.
- **Deleted from `rg-opengeni-pgorch-soak` on 2026-12-13** (Terraform can recreate them):
  AKS `pgorch-soak-aks` (its `MC_` group is gone), Postgres `pgorch-soak-pg`, ACR
  `pgorchsoakacr`, storage `pgorchsoakfiles` with its Event Grid topic, and the egress IP
  `pgorch-soak-aks-egress-ip`. Before deleting, I checked that there are no locks, no
  vnet peerings, no Cloudflare DNS records for either IP, and no references in the PR.
- **Kept:** the VM with its Premium SSD OS disk and the MDE.Linux extension,
  `devvm-nic`, `devvm-nsg`, `devvm-pip` (Standard static IP), `soak-devvm-vnet`, storage
  `pgorchsoaktfstate` (Terraform state) with its Event Grid topic, Key Vault `pgorchsoakkv`
  (kept to avoid a soft-delete name clash) and the managed identity `id-pgorch-soak-dev`.
- **Ongoing cost while deallocated:** about **$1.85/day**, estimated from the metered
  rates: OS disk $1.23/day, public IP $0.12/day, tfstate storage with Defender for Storage
  about $0.49/day, and Key Vault under $0.01/day. The network, the identity and the
  deallocated VM itself cost nothing.

**Cost.** The Cost Management query API returns no rows for this Sponsorship subscription,
even at resource-group scope with the federated identity. The figures below are therefore
metered usage from Commerce `UsageAggregates` (hourly, filtered to the resource group and
its `MC_` group), priced at Azure retail list prices. That data lags: the latest usage hour
available on 2026-12-14 at 19:45 UTC was 15:00.

| Window (usage time, UTC) | Cost | Breakdown |
|---|---|---|
| 2026-12-11 00:00 → 2026-12-14 15:00 (metered) | **$100.40** | dev VM $91.64 (84 h of D16ds v4 at $1.008/h, plus disk, IP and Defender), storage and Key Vault $3.11, AKS leftovers $1.98, Postgres storage $1.87, ACR $1.80 |
| 2026-12-14 15:00 → 19:38 (estimate, not metered yet) | about $5 | dev VM, about 4.6 h at about $1.11/h |
| **Since 2026-12-11 00:00** | **about $105** | |
| Whole effort, 2026-12-08 09:00 (first usage) → 2026-12-14 15:00 (metered) | **$278.98** | dev VM $159.96, AKS $86.98, Postgres $24.60, ACR $3.54, storage and Key Vault $3.91 |
| **Whole effort including the unmetered tail** | **about $284** | |

Metered cost by usage day: 12-08 $39.42, 12-09 $72.04, 12-10 $67.12, 12-11 $29.25,
12-12 $29.25, 12-13 $28.47, 12-14 (to 15:00) $13.44.
