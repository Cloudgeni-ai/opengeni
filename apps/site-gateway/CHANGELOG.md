# @opengeni/site-gateway

## 0.4.1

### Patch Changes

- @opengeni/contracts@6.61.1
- @opengeni/sdk@6.61.1

## 0.4.0

### Minor Changes

- c979328: App server code usage is now recorded per workspace and month: `server_run_ms` (wall-clock time the code may have run; a run refused or failed before the gateway ran its code adds nothing), `server_host_calls` and `server_outbound_bytes`. `GET /v1/workspaces/:workspaceId/site-platform-usage` reports them in a new optional `recorded` list (`{ meter, used }`), apart from `meters`, which is unchanged, so older clients show exactly what they did; workspace usage shows them in their own row, "Not charged" in shadow and credits mode. They have no allowance or price, are never charged or refused, and don't count toward the platform brake; who may run server code is unchanged. Migration 2087 adds the counters and keeps them in step when any writer, an older release's included, rolls a workspace's usage into a new month. The API no longer sends an app's code with every run: the gateway keeps the code of recent runs and answers 409 `code_required` for code it doesn't hold, and the API then sends the run again with it (a gateway from before this change gets the code again only after its pre-run 400 `invalid_request`, and with every run for five minutes once that resend ran).

### Patch Changes

- Updated dependencies [b6c33b5]
- Updated dependencies [c979328]
- Updated dependencies [e78588c]
- Updated dependencies [2b3ea24]
- Updated dependencies [6058c5a]
- Updated dependencies [e0a076c]
- Updated dependencies [9409a8e]
- Updated dependencies [c82720a]
  - @opengeni/contracts@6.61.0
  - @opengeni/sdk@6.61.0

## 0.3.41

### Patch Changes

- Updated dependencies [cb0301b]
- Updated dependencies [fce46ac]
- Updated dependencies [2d6cc67]
- Updated dependencies [7686dd4]
  - @opengeni/contracts@6.60.0
  - @opengeni/sdk@6.60.0

## 0.3.40

### Patch Changes

- @opengeni/contracts@6.59.1
- @opengeni/sdk@6.59.1

## 0.3.39

### Patch Changes

- Updated dependencies [95fbc4a]
  - @opengeni/contracts@6.59.0
  - @opengeni/sdk@6.59.0

## 0.3.38

### Patch Changes

- Updated dependencies [fb22da1]
- Updated dependencies [9719678]
- Updated dependencies [41fcff4]
- Updated dependencies [6ff4131]
- Updated dependencies [412fd9f]
  - @opengeni/contracts@6.58.0
  - @opengeni/sdk@6.58.0

## 0.3.37

### Patch Changes

- Updated dependencies [7c35d1a]
- Updated dependencies [90509d5]
- Updated dependencies [1586a89]
- Updated dependencies [ee2dcc8]
- Updated dependencies [f7f24ea]
- Updated dependencies [f7081ae]
- Updated dependencies [8c84655]
- Updated dependencies [06e2474]
- Updated dependencies [8f2b2bb]
- Updated dependencies [944b52e]
- Updated dependencies [c019bfa]
- Updated dependencies [f61efe5]
- Updated dependencies [78fa43e]
- Updated dependencies [f61efe5]
- Updated dependencies [3535671]
- Updated dependencies [88dcf8c]
- Updated dependencies [e8e5cdf]
- Updated dependencies [368d2e9]
- Updated dependencies [308f03b]
- Updated dependencies [1f3dab6]
- Updated dependencies [65b1206]
- Updated dependencies [408194d]
- Updated dependencies [ee9a6ad]
- Updated dependencies [bfb4eda]
- Updated dependencies [d4f4399]
- Updated dependencies [66b65b5]
- Updated dependencies [744c41e]
- Updated dependencies [e62d8a7]
- Updated dependencies [4e641c5]
- Updated dependencies [72e26b4]
- Updated dependencies [aeebe5f]
- Updated dependencies [f051e3b]
- Updated dependencies [3cd6382]
- Updated dependencies [7a5d1be]
  - @opengeni/contracts@6.57.0
  - @opengeni/sdk@6.57.0

## 0.3.36

### Patch Changes

- Updated dependencies [5888465]
  - @opengeni/sdk@6.56.1
  - @opengeni/contracts@6.56.1

## 0.3.35

### Patch Changes

- @opengeni/contracts@6.56.0
- @opengeni/sdk@6.56.0

## 0.3.34

### Patch Changes

- Updated dependencies [4303499]
- Updated dependencies [f9b4ca2]
  - @opengeni/contracts@6.55.1
  - @opengeni/sdk@6.55.1

## 0.3.33

### Patch Changes

- Updated dependencies [3ecd3f2]
- Updated dependencies [c8cc9dc]
- Updated dependencies [daead38]
  - @opengeni/sdk@6.55.0
  - @opengeni/contracts@6.55.0

## 0.3.32

### Patch Changes

- Updated dependencies [e93f90b]
- Updated dependencies [d162fe5]
- Updated dependencies [e329042]
- Updated dependencies [db7b80e]
  - @opengeni/contracts@6.54.0
  - @opengeni/sdk@6.54.0

## 0.3.31

### Patch Changes

- Updated dependencies [0ff0917]
  - @opengeni/sdk@6.53.1
  - @opengeni/contracts@6.53.1

## 0.3.30

### Patch Changes

- Updated dependencies [202ba39]
- Updated dependencies [a1bc39f]
- Updated dependencies [2b9baf6]
- Updated dependencies [48de3a3]
  - @opengeni/contracts@6.53.0
  - @opengeni/sdk@6.53.0

## 0.3.29

### Patch Changes

- Updated dependencies [79ae8ba]
- Updated dependencies [2eb6fba]
- Updated dependencies [8a9ab2a]
- Updated dependencies [626b967]
  - @opengeni/contracts@6.52.0
  - @opengeni/sdk@6.52.0

## 0.3.28

### Patch Changes

- @opengeni/contracts@6.51.1
- @opengeni/sdk@6.51.1

## 0.3.27

### Patch Changes

- Updated dependencies [68d6d49]
- Updated dependencies [21a4479]
  - @opengeni/contracts@6.51.0
  - @opengeni/sdk@6.51.0

## 0.3.26

### Patch Changes

- Updated dependencies [44f6a85]
- Updated dependencies [b5cf9bd]
- Updated dependencies [c94d160]
- Updated dependencies [dc3542d]
  - @opengeni/contracts@6.50.0
  - @opengeni/sdk@6.50.0

## 0.3.25

### Patch Changes

- Updated dependencies [b628998]
- Updated dependencies [2e865cf]
- Updated dependencies [566b2c2]
- Updated dependencies [f809da2]
- Updated dependencies [9b64628]
- Updated dependencies [290c776]
  - @opengeni/contracts@6.49.0
  - @opengeni/sdk@6.49.0

## 0.3.24

### Patch Changes

- Updated dependencies [0c0b9a0]
- Updated dependencies [5c2a4cc]
- Updated dependencies [424ac05]
- Updated dependencies [c5a00a6]
- Updated dependencies [de9c5ad]
- Updated dependencies [77d5478]
- Updated dependencies [35cec06]
- Updated dependencies [e04f06b]
- Updated dependencies [9ffd844]
- Updated dependencies [2d4bdd5]
- Updated dependencies [b0080ef]
- Updated dependencies [92930e6]
- Updated dependencies [66a28db]
- Updated dependencies [5d37061]
- Updated dependencies [17e669e]
- Updated dependencies [b68dfb7]
- Updated dependencies [5a03283]
- Updated dependencies [845d1f0]
- Updated dependencies [57b4c48]
- Updated dependencies [3bff237]
- Updated dependencies [7a982a4]
- Updated dependencies [b5244bb]
- Updated dependencies [5c90dd0]
- Updated dependencies [8dd0422]
- Updated dependencies [9c839d3]
- Updated dependencies [580f8b7]
- Updated dependencies [8a877ea]
- Updated dependencies [634f78c]
- Updated dependencies [9737669]
- Updated dependencies [8397eb4]
- Updated dependencies [3b66823]
- Updated dependencies [b68265e]
- Updated dependencies [6d14672]
- Updated dependencies [cca5130]
- Updated dependencies [b623a30]
- Updated dependencies [3d4986c]
  - @opengeni/contracts@6.48.0
  - @opengeni/sdk@6.48.0

## 0.3.23

### Patch Changes

- Updated dependencies [bb9580e]
  - @opengeni/contracts@6.47.0
  - @opengeni/sdk@6.47.0

## 0.3.22

### Patch Changes

- Updated dependencies [a33cfa9]
  - @opengeni/contracts@6.46.1
  - @opengeni/sdk@6.46.1

## 0.3.21

### Patch Changes

- Updated dependencies [f7f8bcb]
- Updated dependencies [6e8b232]
- Updated dependencies [9b610ba]
- Updated dependencies [3b5a4e9]
- Updated dependencies [aa863a7]
- Updated dependencies [6bd83aa]
- Updated dependencies [d3122ae]
- Updated dependencies [163a701]
- Updated dependencies [03f8484]
- Updated dependencies [1ebd49e]
- Updated dependencies [ab466be]
- Updated dependencies [2abbfc8]
- Updated dependencies [12bfd00]
- Updated dependencies [641c896]
- Updated dependencies [92a123a]
- Updated dependencies [133c183]
- Updated dependencies [92118df]
- Updated dependencies [61ee612]
- Updated dependencies [fe60567]
- Updated dependencies [140d90c]
- Updated dependencies [8d971d0]
- Updated dependencies [4ce4d70]
- Updated dependencies [1cb7489]
- Updated dependencies [d6727ef]
- Updated dependencies [8ba3032]
- Updated dependencies [11788d3]
- Updated dependencies [e18c080]
- Updated dependencies [9b610ba]
  - @opengeni/sdk@6.46.0
  - @opengeni/contracts@6.46.0

## 0.3.20

### Patch Changes

- Updated dependencies [56810e5]
  - @opengeni/contracts@6.45.1
  - @opengeni/sdk@6.45.1

## 0.3.19

### Patch Changes

- Updated dependencies [e2a6007]
- Updated dependencies [f62bc67]
  - @opengeni/sdk@6.45.0
  - @opengeni/contracts@6.45.0

## 0.3.18

### Patch Changes

- Updated dependencies [639ec54]
- Updated dependencies [eb6c41f]
- Updated dependencies [c0355db]
- Updated dependencies [b2df3ed]
- Updated dependencies [72cb5cf]
- Updated dependencies [da4e39d]
- Updated dependencies [0a255a8]
- Updated dependencies [e0a40f3]
- Updated dependencies [14e743f]
- Updated dependencies [8d995e6]
- Updated dependencies [8cefd06]
- Updated dependencies [09f96c5]
- Updated dependencies [93ab3bf]
- Updated dependencies [c59e09a]
- Updated dependencies [e2ede0b]
  - @opengeni/contracts@6.44.0
  - @opengeni/sdk@6.44.0

## 0.3.17

### Patch Changes

- Updated dependencies [bc56bf0]
- Updated dependencies [240a57e]
- Updated dependencies [2d054b6]
- Updated dependencies [6111731]
- Updated dependencies [b9a1fd6]
- Updated dependencies [78df5ae]
- Updated dependencies [1450728]
- Updated dependencies [214dec3]
- Updated dependencies [3b59865]
- Updated dependencies [047fd2a]
  - @opengeni/contracts@6.43.0
  - @opengeni/sdk@6.43.0

## 0.3.16

### Patch Changes

- @opengeni/contracts@6.42.1
- @opengeni/sdk@6.42.1

## 0.3.15

### Patch Changes

- Updated dependencies [9d0896d]
- Updated dependencies [bf87544]
- Updated dependencies [cd461f0]
- Updated dependencies [27ba8d2]
- Updated dependencies [42dc05c]
- Updated dependencies [826dcce]
- Updated dependencies [3ace70b]
- Updated dependencies [b7064b0]
- Updated dependencies [ebca2a8]
  - @opengeni/contracts@6.42.0
  - @opengeni/sdk@6.42.0

## 0.3.14

### Patch Changes

- Updated dependencies [bbbeecf]
- Updated dependencies [dd6dd0b]
  - @opengeni/contracts@6.41.0
  - @opengeni/sdk@6.41.0

## 0.3.13

### Patch Changes

- Updated dependencies [8a8579a]
- Updated dependencies [2a4f625]
- Updated dependencies [2a4f625]
  - @opengeni/contracts@6.40.0
  - @opengeni/sdk@6.40.0

## 0.3.12

### Patch Changes

- Updated dependencies [e4598af]
- Updated dependencies [e4598af]
- Updated dependencies [9012657]
- Updated dependencies [fb71d94]
- Updated dependencies [b8a49e1]
  - @opengeni/contracts@6.39.0
  - @opengeni/sdk@6.39.0

## 0.3.11

### Patch Changes

- Updated dependencies [f1289fa]
- Updated dependencies [f9b646c]
- Updated dependencies [5b2cd0d]
- Updated dependencies [b193d0c]
- Updated dependencies [bfe5398]
- Updated dependencies [47f4951]
- Updated dependencies [b902e4e]
  - @opengeni/contracts@6.38.0
  - @opengeni/sdk@6.38.0

## 0.3.10

### Patch Changes

- Updated dependencies [556abe5]
  - @opengeni/contracts@6.37.3
  - @opengeni/sdk@6.37.3

## 0.3.9

### Patch Changes

- Updated dependencies [c78d62c]
  - @opengeni/contracts@6.37.2
  - @opengeni/sdk@6.37.2

## 0.3.8

### Patch Changes

- @opengeni/contracts@6.37.1
- @opengeni/sdk@6.37.1

## 0.3.7

### Patch Changes

- Updated dependencies [c778f4a]
- Updated dependencies [9eee30c]
- Updated dependencies [a2ad192]
- Updated dependencies [36f5f96]
- Updated dependencies [cf218c3]
- Updated dependencies [ee17f5d]
- Updated dependencies [9f7efdb]
- Updated dependencies [a0b9135]
  - @opengeni/sdk@6.37.0
  - @opengeni/contracts@6.37.0

## 0.3.6

### Patch Changes

- 23e52db: Published apps' frame chrome and the gateway's own pages follow the viewer's light or dark system setting.
- Updated dependencies [f2c07c2]
- Updated dependencies [8ace4d4]
- Updated dependencies [27832fd]
- Updated dependencies [23e52db]
- Updated dependencies [27832fd]
- Updated dependencies [27832fd]
- Updated dependencies [59235cb]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [e765d11]
- Updated dependencies [4e1a07f]
- Updated dependencies [86bef5d]
- Updated dependencies [55539f1]
- Updated dependencies [66fc51d]
- Updated dependencies [db606a9]
- Updated dependencies [27832fd]
- Updated dependencies [f2c07c2]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [188cef1]
- Updated dependencies [267e190]
- Updated dependencies [837e58f]
- Updated dependencies [b7b28cf]
- Updated dependencies [92fb3ca]
- Updated dependencies [684587a]
  - @opengeni/contracts@6.36.0
  - @opengeni/sdk@6.36.0

## 0.3.5

### Patch Changes

- Updated dependencies [5fe41ba]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [fa938cd]
- Updated dependencies [74f4771]
- Updated dependencies [e7eb28c]
- Updated dependencies [5c3c4e6]
- Updated dependencies [8bf1ec2]
  - @opengeni/contracts@6.35.0
  - @opengeni/sdk@6.35.0

## 0.3.4

### Patch Changes

- Updated dependencies [9a84b63]
- Updated dependencies [e292b4a]
  - @opengeni/contracts@6.34.0
  - @opengeni/sdk@6.34.0

## 0.3.3

### Patch Changes

- Updated dependencies [03d58fd]
- Updated dependencies [3091618]
- Updated dependencies [0d394ec]
- Updated dependencies [a204fd7]
  - @opengeni/contracts@6.33.0
  - @opengeni/sdk@6.33.0

## 0.3.2

### Patch Changes

- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [01663b4]
  - @opengeni/contracts@6.32.0
  - @opengeni/sdk@6.32.0

## 0.3.1

### Patch Changes

- @opengeni/contracts@6.31.1
- @opengeni/sdk@6.31.1

## 0.3.0

### Minor Changes

- 993bd7b: Sites hear about data changes live (behind `OPENGENI_SITES_LIVE_ENABLED`, off by default, plus the gateway's `SITE_LIVE` Durable Object binding). Site Data writes take a per-Site change number in the write transaction and, while a page follows changes, record a small outbox row; pages connect only once their code calls `onChange`, notices are coalesced per Site, and hidden pages let the connection go; the gateway pushes `{collections, seq}` hints (never records) over a WebSocket held by a per-Site Durable Object, and Site code follows them with `site.data.onChange` / `collection.onChange`. The console's Site view uses the same connection for new versions, backs off its fallback checks while nothing changes, and makes none while hidden.

  Site Data inserts accept an `idempotencyKey` (a retry returns the original record), and filters accept `$now` (server time, optionally offset) for lease expiry. Site speed is measured: per-operation API histograms with `Server-Timing`, Site SQL round trips, and sampled page timings (app load, first data, bridge calls) batched through the gateway. The sites Skill asks agents to review who sees what before publishing or sharing.

- 443b97b: Store Site SQL databases in Cloudflare's EU jurisdiction. Databases created before this move to the EU on first use (or with `scripts/move-site-databases-to-eu.ts`), verified against the original before they switch; a database that cannot move keeps working from its original object, and original objects are never deleted automatically (a reset or rebuild erases their data). The API treats a "moving" 503 as retryable with nothing run and logs databases not yet in the EU.

### Patch Changes

- Updated dependencies [c2fe398]
- Updated dependencies [9ecc26c]
- Updated dependencies [047b487]
- Updated dependencies [cafa73f]
- Updated dependencies [890c910]
- Updated dependencies [1f5ea5b]
- Updated dependencies [993bd7b]
- Updated dependencies [443b97b]
- Updated dependencies [46d677b]
  - @opengeni/contracts@6.31.0
  - @opengeni/sdk@6.31.0

## 0.2.7

### Patch Changes

- @opengeni/contracts@6.30.1
- @opengeni/sdk@6.30.1

## 0.2.6

### Patch Changes

- Updated dependencies [133db2c]
- Updated dependencies [df0c5ac]
  - @opengeni/contracts@6.30.0
  - @opengeni/sdk@6.30.0

## 0.2.5

### Patch Changes

- @opengeni/contracts@6.29.2
- @opengeni/sdk@6.29.2

## 0.2.4

### Patch Changes

- Updated dependencies [5b05b73]
- Updated dependencies [b23ec3f]
- Updated dependencies [825e714]
  - @opengeni/contracts@6.29.1
  - @opengeni/sdk@6.29.1

## 0.2.3

### Patch Changes

- @opengeni/sdk@6.29.0
- @opengeni/contracts@6.29.0

## 0.2.2

### Patch Changes

- Updated dependencies [d5cadac]
- Updated dependencies [515bc72]
  - @opengeni/contracts@6.28.0
  - @opengeni/sdk@6.28.0

## 0.2.1

### Patch Changes

- Updated dependencies [02804ec]
  - @opengeni/contracts@6.27.1
  - @opengeni/sdk@6.27.1

## 0.2.0

### Minor Changes

- 5d63995: Sites can ask what each of their tools needs for the current viewer before a click: `site.tools.$readiness(targets)` (`POST /v1/workspaces/:id/tools/readiness`) answers `ready`, `confirm`, `choose_account`, `connect`, `reconnect`, `blocked`, `open_in_opengeni` or `unavailable`, with the account the tool runs as, and `site.tools.$onReadinessChange` fires after a connect, a reconnect, an "Always allow" or a reset. It reads the same authority as a call and never reaches the provider; calls still enforce everything.

  The Site tool confirmation shows which account the action runs as ("Shared with workspace" for a workspace account, "You" when none is involved). The checkbox now reads "Always allow on this Site from this account". The Site menu has "Reset allowed actions" (`POST /v1/workspaces/:id/tools/site-allowances/reset`).

  Typed failures: a tool set to Block answers 403 with `details.code` `tool_blocked` (Site code: `site_tool_blocked`); a confirmation a published address can't show is `site_tool_open_in_opengeni`. A tool server that couldn't be reached before anything was sent (refused connection, DNS failure, a tunnel that is gone, decided only at the MCP transport's own request) now answers 503 `upstream_unavailable` with `details.code` `tool_server_unreachable`, `retryable: true` and `outcomeUnknown: false` for every gateway caller instead of a 500 (Site code: `site_tool_upstream_unavailable`).

### Patch Changes

- 5d63995: Site tools now run on a person's own account that was added in another workspace and turned on here ("Use it here"), the same account a chat in this workspace uses. Before, the Site's tool gateway read that credential in the current workspace, found nothing, and the call failed with `tool_unavailable`.

  When the provider can't read what an action would do because the account must allow more access, the confirmation now answers 409 with `details.code` `tool_connection_needs_more_access` (with the connection and scopes) instead of a generic 422; signing in again answers `tool_connection_needs_attention`, and a provider refusal for that account answers 403 `tool_unavailable_for_account`. Site code receives the new typed code `site_tool_grant_required`, or `site_tool_reconnect_required` and `site_tool_permission_denied`.

- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
  - @opengeni/contracts@6.27.0
  - @opengeni/sdk@6.27.0

## 0.1.52

### Patch Changes

- Updated dependencies [6d7ea1e]
- Updated dependencies [8fae328]
- Updated dependencies [c8efcb0]
- Updated dependencies [20e4937]
  - @opengeni/contracts@6.26.0
  - @opengeni/sdk@6.26.0

## 0.1.51

### Patch Changes

- Updated dependencies [e126cb5]
- Updated dependencies [61abc98]
- Updated dependencies [81570f9]
- Updated dependencies [f99f940]
- Updated dependencies [f99f940]
- Updated dependencies [bfd2970]
  - @opengeni/contracts@6.25.0
  - @opengeni/sdk@6.25.0

## 0.1.50

### Patch Changes

- Updated dependencies [e5ce845]
- Updated dependencies [5fd2c21]
  - @opengeni/sdk@6.24.1
  - @opengeni/contracts@6.24.1

## 0.1.49

### Patch Changes

- Updated dependencies [c0248a5]
  - @opengeni/contracts@6.24.0
  - @opengeni/sdk@6.24.0

## 0.1.48

### Patch Changes

- Updated dependencies [c0089e1]
- Updated dependencies [9dd96b0]
- Updated dependencies [adc2409]
- Updated dependencies [f6a7c28]
  - @opengeni/contracts@6.23.0
  - @opengeni/sdk@6.23.0

## 0.1.47

### Patch Changes

- Updated dependencies [d50092b]
  - @opengeni/contracts@6.22.0
  - @opengeni/sdk@6.22.0

## 0.1.46

### Patch Changes

- Updated dependencies [7d0d52b]
- Updated dependencies [ef4c334]
- Updated dependencies [ce864c0]
- Updated dependencies [6ac2cd4]
  - @opengeni/contracts@6.21.0
  - @opengeni/sdk@6.21.0

## 0.1.45

### Patch Changes

- @opengeni/contracts@6.20.1
- @opengeni/sdk@6.20.1

## 0.1.44

### Patch Changes

- Updated dependencies [c624443]
- Updated dependencies [ae3972e]
- Updated dependencies [e37485b]
- Updated dependencies [9c17a87]
  - @opengeni/sdk@6.20.0
  - @opengeni/contracts@6.20.0

## 0.1.43

### Patch Changes

- Updated dependencies [a85adef]
  - @opengeni/sdk@6.19.0
  - @opengeni/contracts@6.19.0

## 0.1.42

### Patch Changes

- Updated dependencies [f313a0e]
- Updated dependencies [6813960]
- Updated dependencies [9188c1d]
- Updated dependencies [3105a8b]
- Updated dependencies [a16189c]
- Updated dependencies [89cf4ba]
  - @opengeni/contracts@6.18.0
  - @opengeni/sdk@6.18.0

## 0.1.41

### Patch Changes

- Updated dependencies [8073ab6]
- Updated dependencies [43aa19d]
- Updated dependencies [b1b69fc]
- Updated dependencies [deccb54]
- Updated dependencies [668c5ed]
- Updated dependencies [e3cb3c1]
- Updated dependencies [389de66]
- Updated dependencies [42ef2a2]
- Updated dependencies [241ce71]
  - @opengeni/contracts@6.17.0
  - @opengeni/sdk@6.17.0

## 0.1.40

### Patch Changes

- Updated dependencies [fb19875]
- Updated dependencies [54dc5da]
- Updated dependencies [86e5358]
  - @opengeni/contracts@6.16.0
  - @opengeni/sdk@6.16.0

## 0.1.39

### Patch Changes

- Updated dependencies [708848c]
- Updated dependencies [5525e63]
- Updated dependencies [60d067d]
- Updated dependencies [da60317]
- Updated dependencies [f92ff08]
- Updated dependencies [060c983]
- Updated dependencies [bf804ef]
- Updated dependencies [dfeab20]
- Updated dependencies [6a5023d]
- Updated dependencies [02ac654]
- Updated dependencies [b0fce89]
- Updated dependencies [9885d37]
- Updated dependencies [f22647a]
- Updated dependencies [7a83f9b]
- Updated dependencies [850b4d5]
  - @opengeni/contracts@6.15.0
  - @opengeni/sdk@6.15.0

## 0.1.38

### Patch Changes

- Updated dependencies [c976c87]
- Updated dependencies [6ae0528]
- Updated dependencies [3b853ca]
- Updated dependencies [dd11dad]
- Updated dependencies [904eae7]
- Updated dependencies [91320a4]
- Updated dependencies [7c926f8]
- Updated dependencies [c472500]
  - @opengeni/contracts@6.14.0
  - @opengeni/sdk@6.14.0

## 0.1.37

### Patch Changes

- Updated dependencies [1c7aa2a]
  - @opengeni/contracts@6.13.0
  - @opengeni/sdk@6.13.0

## 0.1.36

### Patch Changes

- Updated dependencies [64fd53f]
- Updated dependencies [2e7c01e]
- Updated dependencies [281af3a]
- Updated dependencies [e9222e0]
- Updated dependencies [8cc1ddd]
- Updated dependencies [98938f0]
- Updated dependencies [3929153]
- Updated dependencies [2e1e9c6]
- Updated dependencies [2e749ad]
- Updated dependencies [fcdf7de]
- Updated dependencies [bee1e4c]
- Updated dependencies [65e1fb9]
- Updated dependencies [c0b9f88]
- Updated dependencies [00dd24b]
  - @opengeni/contracts@6.12.0
  - @opengeni/sdk@6.12.0

## 0.1.35

### Patch Changes

- Updated dependencies [9bb1b56]
- Updated dependencies [7e92bda]
- Updated dependencies [71395d6]
- Updated dependencies [88de211]
- Updated dependencies [5dabaa2]
- Updated dependencies [d8e2bbc]
- Updated dependencies [276001c]
- Updated dependencies [0e8b3b2]
- Updated dependencies [90b961f]
- Updated dependencies [f12070a]
- Updated dependencies [56801f4]
- Updated dependencies [a505ce8]
- Updated dependencies [840a780]
- Updated dependencies [9d52126]
- Updated dependencies [2a02889]
- Updated dependencies [06606ef]
- Updated dependencies [888aaf5]
- Updated dependencies [b05587f]
- Updated dependencies [3345899]
- Updated dependencies [11550b6]
- Updated dependencies [d96bc4d]
- Updated dependencies [650e54a]
- Updated dependencies [7ab60df]
- Updated dependencies [e10e748]
- Updated dependencies [1b8dc89]
- Updated dependencies [7d86f8b]
- Updated dependencies [3f64150]
- Updated dependencies [486e0bf]
- Updated dependencies [cd349e6]
- Updated dependencies [ba482ea]
- Updated dependencies [6abf872]
- Updated dependencies [b1b8f58]
- Updated dependencies [6d81049]
- Updated dependencies [57748cf]
- Updated dependencies [04d36ce]
- Updated dependencies [3b81d9b]
- Updated dependencies [d355388]
- Updated dependencies [d8e2bbc]
- Updated dependencies [b9523c1]
- Updated dependencies [cf9358a]
  - @opengeni/contracts@6.11.0
  - @opengeni/sdk@6.11.0

## 0.1.34

### Patch Changes

- Updated dependencies [c9e5547]
- Updated dependencies [1fd358c]
- Updated dependencies [a143aaf]
- Updated dependencies [fb37d99]
- Updated dependencies [4fc9529]
- Updated dependencies [f619179]
- Updated dependencies [15763a2]
- Updated dependencies [b089060]
- Updated dependencies [116acad]
- Updated dependencies [e551a50]
- Updated dependencies [f45ab2f]
- Updated dependencies [9cf9b58]
- Updated dependencies [d717b72]
  - @opengeni/contracts@6.10.0
  - @opengeni/sdk@6.10.0

## 0.1.33

### Patch Changes

- Updated dependencies [f1c6437]
- Updated dependencies [8572155]
- Updated dependencies [54bf495]
  - @opengeni/sdk@6.9.0
  - @opengeni/contracts@6.9.0

## 0.1.32

### Patch Changes

- Updated dependencies [58b04d1]
- Updated dependencies [feaecf8]
  - @opengeni/contracts@6.8.0
  - @opengeni/sdk@6.8.0

## 0.1.31

### Patch Changes

- Updated dependencies [c08233e]
- Updated dependencies [cb37e4d]
- Updated dependencies [0d04cf4]
- Updated dependencies [57237db]
- Updated dependencies [cf35731]
- Updated dependencies [4a7da4c]
  - @opengeni/contracts@6.7.0
  - @opengeni/sdk@6.7.0

## 0.1.30

### Patch Changes

- Updated dependencies [fb49abf]
- Updated dependencies [2c76a2a]
- Updated dependencies [09bc485]
- Updated dependencies [2e72a00]
- Updated dependencies [029497c]
- Updated dependencies [3cb05f9]
  - @opengeni/sdk@6.6.0
  - @opengeni/contracts@6.6.0

## 0.1.29

### Patch Changes

- f699a4e: Large Sites no longer risk Cloudflare's "Error 1102 Worker exceeded resource limits" from CPU time. The streaming rewrite handled a page in the 4 KB pieces workerd delivers a fetched body in, passing each through several streams, so a 65 MB page cost the gateway 4 to 9 seconds of its 10 second CPU limit on every cache miss. The page is now read in pieces of up to 256 KB and rewritten in a single stage, which cuts that work to a fraction of a second. Pages still start as soon as their first bytes arrive, and a page full of Site client tags is handed on in bounded pieces rather than one huge string.
- Updated dependencies [f1998df]
- Updated dependencies [3f9ef93]
- Updated dependencies [ebfd447]
- Updated dependencies [7a9c492]
- Updated dependencies [468e8c3]
- Updated dependencies [e4484f1]
- Updated dependencies [7f3d037]
- Updated dependencies [f4f82c0]
- Updated dependencies [317fb4d]
- Updated dependencies [033cd63]
- Updated dependencies [b18bd6c]
- Updated dependencies [83ccc2b]
- Updated dependencies [da9b7e5]
- Updated dependencies [0f7f559]
- Updated dependencies [0f7f559]
- Updated dependencies [de8fc61]
- Updated dependencies [dd7759c]
- Updated dependencies [70c726c]
- Updated dependencies [4682263]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [abb4af1]
- Updated dependencies [86e35f1]
- Updated dependencies [0f7f559]
  - @opengeni/contracts@6.5.0
  - @opengeni/sdk@6.5.0

## 0.1.28

### Patch Changes

- Updated dependencies [1f918a4]
- Updated dependencies [92f419c]
- Updated dependencies [000c023]
- Updated dependencies [bc5c6d5]
- Updated dependencies [b4e780e]
- Updated dependencies [06adef4]
- Updated dependencies [ace882b]
- Updated dependencies [dcb2352]
- Updated dependencies [894121c]
- Updated dependencies [f3e6835]
- Updated dependencies [0b19c29]
- Updated dependencies [b098518]
- Updated dependencies [a853c7a]
- Updated dependencies [a99a7d6]
- Updated dependencies [c2f978b]
- Updated dependencies [c59d7f8]
- Updated dependencies [237329e]
- Updated dependencies [bf3cf84]
- Updated dependencies [d55f740]
- Updated dependencies [cdb9d27]
- Updated dependencies [0d409a7]
- Updated dependencies [cfce969]
- Updated dependencies [df44bd8]
- Updated dependencies [cf9415d]
- Updated dependencies [4bd54f1]
- Updated dependencies [3b9a997]
- Updated dependencies [1efa378]
- Updated dependencies [237329e]
- Updated dependencies [af8a173]
  - @opengeni/contracts@6.4.0
  - @opengeni/sdk@6.4.0

## 0.1.27

### Patch Changes

- d9b9b0a: Large Sites open instead of failing with Cloudflare's "Error 1102 Worker exceeded resource limits". The gateway used to hold a Site's page as several full copies while adding the bridge bootstrap, resolving the client script tag and hashing it for the ETag, so a 65 MB page with inlined media ran past the Worker's memory limit. The page is now streamed through a bounded rewrite that holds only the leading head and short client-script tags, its ETag comes from the Site, version and gateway runtime instead of the body (a 304 still needs an edge-cache hit or the API's answer), and the edge cache is filled from a backpressured tee. A page the API reports as over 256 MB gets a clear "Site too large" page (one that runs past it while streaming is cut off and never cached), any unexpected gateway error shows a plain "Something went wrong" page instead of Cloudflare's, and the report form reads at most its size cap.
- Updated dependencies [d5db2de]
- Updated dependencies [d91058a]
- Updated dependencies [b5c112c]
- Updated dependencies [32bc3e9]
- Updated dependencies [923c161]
- Updated dependencies [ced76d5]
- Updated dependencies [40b79c9]
- Updated dependencies [d872b12]
- Updated dependencies [d010825]
- Updated dependencies [c35704f]
- Updated dependencies [c0b945b]
- Updated dependencies [008d073]
- Updated dependencies [d0295f8]
- Updated dependencies [e8b24d1]
- Updated dependencies [f4ad926]
- Updated dependencies [e53c5ad]
- Updated dependencies [a550481]
- Updated dependencies [af8fb16]
- Updated dependencies [139a2be]
- Updated dependencies [1afdda0]
  - @opengeni/sdk@6.3.0
  - @opengeni/contracts@6.3.0

## 0.1.26

### Patch Changes

- Updated dependencies [cbfd911]
- Updated dependencies [7c94b6e]
- Updated dependencies [7af3643]
  - @opengeni/contracts@6.2.0
  - @opengeni/sdk@6.2.0

## 0.1.25

### Patch Changes

- Updated dependencies [0422c7b]
- Updated dependencies [9f02c05]
- Updated dependencies [6573dc7]
- Updated dependencies [9cf4bc0]
  - @opengeni/contracts@6.1.0
  - @opengeni/sdk@6.1.0

## 0.1.24

### Patch Changes

- Updated dependencies [e1ebd25]
- Updated dependencies [44ba53b]
- Updated dependencies [d4fd76d]
- Updated dependencies [f385091]
- Updated dependencies [7a5395e]
- Updated dependencies [aa6b340]
- Updated dependencies [f2e1953]
- Updated dependencies [12b773f]
- Updated dependencies [7f627c9]
- Updated dependencies [1271da5]
- Updated dependencies [e8bc121]
- Updated dependencies [ecc876a]
- Updated dependencies [f6c6c0f]
- Updated dependencies [dfc7190]
- Updated dependencies [09972b5]
- Updated dependencies [cebc433]
- Updated dependencies [0ba40f0]
- Updated dependencies [449bcae]
- Updated dependencies [37538aa]
- Updated dependencies [c6ba725]
- Updated dependencies [5a3ed41]
- Updated dependencies [a02dca4]
- Updated dependencies [a1a060b]
- Updated dependencies [60c6c56]
- Updated dependencies [177de8d]
- Updated dependencies [d166d88]
- Updated dependencies [66d1e08]
- Updated dependencies [6c5a6b5]
- Updated dependencies [accee33]
- Updated dependencies [399757b]
- Updated dependencies [21856c5]
- Updated dependencies [4b0dd0b]
- Updated dependencies [ce001ee]
- Updated dependencies [3c0113c]
- Updated dependencies [71bcf11]
- Updated dependencies [942fcc1]
- Updated dependencies [fb41dfd]
- Updated dependencies [31e07a6]
- Updated dependencies [a744c56]
- Updated dependencies [a895f0b]
- Updated dependencies [ad1dc82]
- Updated dependencies [b0f7062]
- Updated dependencies [670913f]
- Updated dependencies [3aaf6ed]
- Updated dependencies [0f77b2d]
- Updated dependencies [77f483f]
- Updated dependencies [a1e75dc]
- Updated dependencies [5cab358]
- Updated dependencies [35387c2]
- Updated dependencies [149a15c]
  - @opengeni/contracts@6.0.0
  - @opengeni/sdk@6.0.0

## 0.1.23

### Patch Changes

- Updated dependencies [fa7516a]
- Updated dependencies [23fb6ef]
- Updated dependencies [f23588a]
- Updated dependencies [1600e2d]
- Updated dependencies [e555018]
- Updated dependencies [22b129b]
- Updated dependencies [9180cf8]
- Updated dependencies [1908715]
- Updated dependencies [a4b57e6]
- Updated dependencies [729329e]
- Updated dependencies [cc59c02]
- Updated dependencies [e473f84]
- Updated dependencies [4a86d4d]
- Updated dependencies [220c431]
- Updated dependencies [d569481]
- Updated dependencies [8382bdb]
- Updated dependencies [fbcc3cd]
- Updated dependencies [18c7cfa]
- Updated dependencies [b1673ab]
- Updated dependencies [b56bf3f]
- Updated dependencies [031e173]
- Updated dependencies [81502bb]
- Updated dependencies [9c8a5d5]
  - @opengeni/sdk@5.5.0
  - @opengeni/contracts@5.5.0

## 0.1.22

### Patch Changes

- Updated dependencies [931325b]
- Updated dependencies [d649005]
- Updated dependencies [5aa883b]
- Updated dependencies [4488c59]
- Updated dependencies [5a48fe7]
- Updated dependencies [3ee89da]
- Updated dependencies [f6298be]
- Updated dependencies [58d272f]
- Updated dependencies [01188c9]
- Updated dependencies [415c32b]
- Updated dependencies [995c16f]
- Updated dependencies [53e1fe5]
- Updated dependencies [d30a243]
- Updated dependencies [659f5a4]
- Updated dependencies [5b9feb9]
- Updated dependencies [de7087a]
- Updated dependencies [a2ae2ce]
- Updated dependencies [cb15454]
- Updated dependencies [a8b429e]
- Updated dependencies [57cfc37]
- Updated dependencies [f20b8fb]
- Updated dependencies [96502c5]
- Updated dependencies [5f332c1]
- Updated dependencies [24b71c6]
- Updated dependencies [1320698]
- Updated dependencies [54c2f9e]
- Updated dependencies [936d9e0]
- Updated dependencies [4651b0d]
- Updated dependencies [30b9cd2]
  - @opengeni/contracts@5.4.0
  - @opengeni/sdk@5.4.0

## 0.1.21

### Patch Changes

- Updated dependencies [c8ddf55]
- Updated dependencies [1988e97]
- Updated dependencies [e7f5d38]
- Updated dependencies [c5974ea]
- Updated dependencies [15b4701]
- Updated dependencies [e3782bb]
- Updated dependencies [e1838ff]
- Updated dependencies [eb30cb4]
- Updated dependencies [ce72530]
- Updated dependencies [4c6bf32]
- Updated dependencies [f3d19a2]
- Updated dependencies [f6f112a]
- Updated dependencies [2dc5e41]
- Updated dependencies [9f6cab2]
- Updated dependencies [6f6c356]
- Updated dependencies [d502ba3]
- Updated dependencies [cccd692]
- Updated dependencies [3fa5c6e]
- Updated dependencies [d6c7c4a]
- Updated dependencies [dca33ef]
- Updated dependencies [392db50]
- Updated dependencies [3b9f0e5]
- Updated dependencies [dcbe25d]
- Updated dependencies [31bca3c]
- Updated dependencies [1d5bc4e]
- Updated dependencies [6acfbd3]
- Updated dependencies [21e7ecf]
- Updated dependencies [fb90446]
- Updated dependencies [0826dfd]
- Updated dependencies [627b2f1]
- Updated dependencies [bd57ea7]
- Updated dependencies [c307566]
- Updated dependencies [a97c71b]
- Updated dependencies [8bd2c99]
- Updated dependencies [406d1b9]
- Updated dependencies [2c34440]
- Updated dependencies [c992791]
- Updated dependencies [87d1b8a]
- Updated dependencies [1cac78f]
- Updated dependencies [826b002]
- Updated dependencies [4998a79]
- Updated dependencies [4695d41]
- Updated dependencies [d6c7c4a]
- Updated dependencies [68b195d]
- Updated dependencies [f9f0607]
- Updated dependencies [75348a5]
- Updated dependencies [cc319f3]
- Updated dependencies [314522c]
- Updated dependencies [3b1d8c1]
- Updated dependencies [ee4df07]
- Updated dependencies [7d419e2]
- Updated dependencies [e5446f1]
- Updated dependencies [83682c3]
- Updated dependencies [a9809ee]
- Updated dependencies [acac580]
- Updated dependencies [f3d19a2]
- Updated dependencies [31c3308]
- Updated dependencies [e509f04]
- Updated dependencies [34f54fe]
- Updated dependencies [4e44f04]
- Updated dependencies [b7a14bd]
- Updated dependencies [119f33d]
- Updated dependencies [c194abb]
- Updated dependencies [0383280]
- Updated dependencies [1534f12]
- Updated dependencies [7c02dbd]
  - @opengeni/contracts@5.3.0
  - @opengeni/sdk@5.3.0

## 0.1.20

### Patch Changes

- Updated dependencies [fb72b9d]
- Updated dependencies [2d6484c]
  - @opengeni/contracts@5.2.0
  - @opengeni/sdk@5.2.0

## 0.1.19

### Patch Changes

- Updated dependencies [5d377a7]
  - @opengeni/sdk@5.1.0
  - @opengeni/contracts@5.1.0

## 0.1.18

### Patch Changes

- Updated dependencies [ca3f931]
- Updated dependencies [487bd43]
- Updated dependencies [a9d20b3]
- Updated dependencies [171cdb7]
- Updated dependencies [3083c1e]
- Updated dependencies [6d29c01]
- Updated dependencies [f975174]
- Updated dependencies [4afe92f]
- Updated dependencies [217ed52]
  - @opengeni/sdk@5.0.0
  - @opengeni/contracts@5.0.0

## 0.1.17

### Patch Changes

- Updated dependencies [3089aaf]
- Updated dependencies [e2a641c]
- Updated dependencies [85fb89e]
  - @opengeni/sdk@4.8.0
  - @opengeni/contracts@4.8.0

## 0.1.16

### Patch Changes

- Updated dependencies [c6499fc]
- Updated dependencies [a6a1dac]
- Updated dependencies [8301382]
  - @opengeni/contracts@4.7.2
  - @opengeni/sdk@4.7.2

## 0.1.15

### Patch Changes

- @opengeni/contracts@4.7.1
- @opengeni/sdk@4.7.1

## 0.1.14

### Patch Changes

- Updated dependencies [31095f1]
  - @opengeni/contracts@4.7.0
  - @opengeni/sdk@4.7.0

## 0.1.13

### Patch Changes

- Updated dependencies [e7ca55f]
  - @opengeni/sdk@4.6.0
  - @opengeni/contracts@4.6.0

## 0.1.12

### Patch Changes

- Updated dependencies [f838cb7]
- Updated dependencies [debd64e]
- Updated dependencies [3e4426e]
- Updated dependencies [68c3907]
- Updated dependencies [e38f20d]
- Updated dependencies [e22eeca]
- Updated dependencies [4e8a749]
- Updated dependencies [d0bc2d6]
- Updated dependencies [60e9756]
  - @opengeni/contracts@4.5.0
  - @opengeni/sdk@4.5.0

## 0.1.11

### Patch Changes

- Updated dependencies [e697879]
- Updated dependencies [11e56da]
- Updated dependencies [524ddde]
- Updated dependencies [b58a428]
- Updated dependencies [25d1500]
- Updated dependencies [dbc847f]
- Updated dependencies [d295544]
- Updated dependencies [614c744]
- Updated dependencies [81a516c]
- Updated dependencies [60e031c]
- Updated dependencies [9c0c6d1]
- Updated dependencies [a75f55e]
- Updated dependencies [84c8b32]
- Updated dependencies [84b1a18]
  - @opengeni/contracts@4.4.0
  - @opengeni/sdk@4.4.0

## 0.1.10

### Patch Changes

- Updated dependencies [49f2177]
- Updated dependencies [bb438b0]
- Updated dependencies [0e135b2]
- Updated dependencies [03947ed]
- Updated dependencies [f1fd83b]
- Updated dependencies [659c01a]
- Updated dependencies [bf39d5e]
- Updated dependencies [fda625e]
- Updated dependencies [2963eca]
- Updated dependencies [374dd81]
- Updated dependencies [91329fc]
- Updated dependencies [46a2ef3]
- Updated dependencies [579239a]
- Updated dependencies [ffe09c2]
- Updated dependencies [1b57d74]
- Updated dependencies [277c99c]
- Updated dependencies [b20c9b2]
- Updated dependencies [70f0522]
- Updated dependencies [c236847]
- Updated dependencies [23fed2a]
- Updated dependencies [e4915c1]
- Updated dependencies [16781e5]
- Updated dependencies [7517fbc]
- Updated dependencies [6f150d1]
- Updated dependencies [9976132]
- Updated dependencies [427f2a5]
- Updated dependencies [724b529]
- Updated dependencies [2058cd3]
- Updated dependencies [3915617]
- Updated dependencies [908c0d3]
- Updated dependencies [4fadd37]
- Updated dependencies [9508318]
- Updated dependencies [b95784c]
- Updated dependencies [83a467d]
- Updated dependencies [b603f10]
- Updated dependencies [67262de]
  - @opengeni/sdk@4.3.0
  - @opengeni/contracts@4.3.0

## 0.1.9

### Patch Changes

- Updated dependencies [641e179]
- Updated dependencies [8c38fe4]
- Updated dependencies [e018445]
- Updated dependencies [5715a3e]
- Updated dependencies [47eeb80]
  - @opengeni/contracts@4.2.0
  - @opengeni/sdk@4.2.0

## 0.1.8

### Patch Changes

- Updated dependencies [404e017]
  - @opengeni/sdk@4.1.2
  - @opengeni/contracts@4.1.2

## 0.1.7

### Patch Changes

- Updated dependencies [afff3f9]
- Updated dependencies [04019de]
- Updated dependencies [57e3a3e]
- Updated dependencies [9be9a82]
  - @opengeni/contracts@4.1.0
  - @opengeni/sdk@4.1.0

## 0.1.6

### Patch Changes

- Updated dependencies [e7113e3]
- Updated dependencies [2f6b8bd]
- Updated dependencies [9482fe0]
- Updated dependencies [2a81601]
- Updated dependencies [71dfe30]
- Updated dependencies [f010292]
- Updated dependencies [9fb9db3]
- Updated dependencies [79ec9fd]
- Updated dependencies [5927aae]
- Updated dependencies [6ab7b55]
- Updated dependencies [3e061d6]
- Updated dependencies [a22ed79]
- Updated dependencies [5b10fc9]
- Updated dependencies [e2e75c0]
- Updated dependencies [24b346d]
  - @opengeni/contracts@4.0.0
  - @opengeni/sdk@4.0.0

## 0.1.5

### Patch Changes

- Updated dependencies [28844d8]
- Updated dependencies [ceaf911]
- Updated dependencies [60191f6]
- Updated dependencies [c594c1d]
- Updated dependencies [7998676]
- Updated dependencies [7998676]
  - @opengeni/contracts@3.4.0
  - @opengeni/sdk@3.4.0

## 0.1.4

### Patch Changes

- Updated dependencies [38ac98e]
  - @opengeni/sdk@3.3.0
  - @opengeni/contracts@3.3.0

## 0.1.3

### Patch Changes

- Updated dependencies [a0c35a1]
  - @opengeni/contracts@3.2.0
  - @opengeni/sdk@3.2.0

## 0.1.2

### Patch Changes

- Updated dependencies [17d61c6]
- Updated dependencies [74a259d]
- Updated dependencies [1e67711]
- Updated dependencies [0bdb953]
- Updated dependencies [79af429]
- Updated dependencies [877c70d]
  - @opengeni/contracts@3.1.0
  - @opengeni/sdk@3.1.0

## 0.1.1

### Patch Changes

- Updated dependencies [9a15dda]
- Updated dependencies [501bb83]
- Updated dependencies [664368a]
- Updated dependencies [2077293]
- Updated dependencies [db3efc5]
- Updated dependencies [957f6ee]
- Updated dependencies [6339cec]
- Updated dependencies [37169cd]
- Updated dependencies [d367818]
  - @opengeni/sdk@3.0.0
  - @opengeni/contracts@3.0.0
