# @opengeni/documents

## 6.61.1

### Patch Changes

- Updated dependencies [e4c9e6f]
  - @opengeni/db@6.61.1
  - @opengeni/config@6.61.1
  - @opengeni/contracts@6.61.1
  - @opengeni/network@6.61.1
  - @opengeni/storage@6.61.1

## 6.61.0

### Patch Changes

- Updated dependencies [ec86ecf]
- Updated dependencies [b6c33b5]
- Updated dependencies [c979328]
- Updated dependencies [03ad2ad]
- Updated dependencies [e78588c]
- Updated dependencies [2b3ea24]
- Updated dependencies [b4ecf03]
- Updated dependencies [6058c5a]
- Updated dependencies [9327051]
- Updated dependencies [e0a076c]
- Updated dependencies [afce87f]
- Updated dependencies [c8e46bb]
- Updated dependencies [f7df82d]
- Updated dependencies [1c5b98f]
- Updated dependencies [6796821]
- Updated dependencies [d8cff18]
  - @opengeni/db@6.61.0
  - @opengeni/contracts@6.61.0
  - @opengeni/config@6.61.0
  - @opengeni/network@6.61.0
  - @opengeni/storage@6.61.0

## 6.60.0

### Patch Changes

- Updated dependencies [cb0301b]
- Updated dependencies [2d6de27]
- Updated dependencies [fce46ac]
- Updated dependencies [9e517c7]
- Updated dependencies [2d6cc67]
- Updated dependencies [14ef71d]
- Updated dependencies [e8e86af]
- Updated dependencies [7686dd4]
  - @opengeni/contracts@6.60.0
  - @opengeni/db@6.60.0
  - @opengeni/config@6.60.0
  - @opengeni/storage@6.60.0
  - @opengeni/network@6.60.0

## 6.59.1

### Patch Changes

- Updated dependencies [d5576a9]
  - @opengeni/storage@6.59.1
  - @opengeni/config@6.59.1
  - @opengeni/contracts@6.59.1
  - @opengeni/db@6.59.1
  - @opengeni/network@6.59.1

## 6.59.0

### Patch Changes

- Updated dependencies [95fbc4a]
- Updated dependencies [12343f7]
- Updated dependencies [c236bc7]
- Updated dependencies [d8f8390]
  - @opengeni/contracts@6.59.0
  - @opengeni/db@6.59.0
  - @opengeni/storage@6.59.0
  - @opengeni/config@6.59.0
  - @opengeni/network@6.59.0

## 6.58.0

### Patch Changes

- Updated dependencies [fb22da1]
- Updated dependencies [41fcff4]
- Updated dependencies [6309d81]
- Updated dependencies [715569b]
- Updated dependencies [412fd9f]
- Updated dependencies [c06fa87]
- Updated dependencies [4a00a0b]
- Updated dependencies [340e61e]
- Updated dependencies [d87cd55]
- Updated dependencies [4a00a0b]
- Updated dependencies [7dcc7cc]
- Updated dependencies [c762352]
  - @opengeni/contracts@6.58.0
  - @opengeni/db@6.58.0
  - @opengeni/config@6.58.0
  - @opengeni/storage@6.58.0
  - @opengeni/network@6.58.0

## 6.57.0

### Patch Changes

- 14c55da: Knowledge vector indexing keeps working while work remains and takes turns between organizations. One pass used to embed at most 2 jobs of 32 chunks every 15 seconds (256 chunks per minute), in strict oldest-first order, so one large import held back every other organization's new entries. A pass now runs rounds until nothing is due or its time budget is spent, paced by a long-run chunk cap (256 chunks per minute by default) that holds across passes and control workers: each request waits until the cap allows its own chunks, so a one-chunk note is sent within a quarter of a second instead of after a full round's allowance, a job waits only after its funding and other gates have passed (outside its transaction, which is rolled back first so the gates' writes such as the frozen billing mode are not kept, with every gate run again in the transaction that sends the request) so a job that will not be sent never delays the next one, a request's chunks are counted when it is sent, a rate below the configured round sends smaller requests, and an indexing request is sent once (`embedMany(texts, { retry: false })`; the job's backoff retries it, search requests keep the client's retries), so any 60 seconds hold at most the rate plus one round, and the claim gives one place to the longest-waiting job and the others to one job per organization in turn. Every per-batch gate (funding, allowances, usage limits, EU residency) is unchanged. New settings: `OPENGENI_KNOWLEDGE_INDEX_JOBS_PER_ROUND` (4), `OPENGENI_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST` (32), `OPENGENI_KNOWLEDGE_INDEX_PASS_BUDGET_MS` (180000; 0 restores one round per pass) and `OPENGENI_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE` (256; raise it up to your embedding provider's quota, 0 removes the cap for unlimited indexing). The cap is a long-run limit, not a promise of unchanged embedding usage: the old schedule reached 256 chunks a minute only with full 32-chunk jobs (a backlog of one-chunk notes went at 8 a minute), while the new pass uses the cap whenever work is due. Size provider headroom from the burst bound, the cap plus one round in any 60 seconds (384 chunks with the defaults), leaving room for search traffic. A chunk is a Knowledge excerpt of up to 1,200 UTF-16 code units with the entry title added (`OPENGENI_DOCUMENT_CHUNK_SIZE` does not change it); token usage depends on the text, so measure representative inputs. New control-worker metrics: `opengeni_knowledge_index_chunks_embedded_total`, `opengeni_knowledge_index_jobs_total`, `opengeni_knowledge_index_passes_total`, `opengeni_knowledge_index_oldest_due_wait_seconds` and `opengeni_knowledge_index_due`. A locked job never hides a due job behind it from the claim. A pass ends itself inside its five-minute activity timeout: no round starts after the pass budget (at most 4:00, read immediately before each claim), and at a fixed hard stop at 4:30, or whenever the activity is cancelled, no further request starts, the request in flight is aborted (`embedMany(texts, { signal })`) and the jobs the round had not finished go back to the queue due at once, without a backoff or a failed attempt (`outcome="released"`, `ended="hard_stop"`); a request the provider answered before the stop keeps its own outcome, stored or failed with its backoff. Migrations 2048 and 2049 are rolling.
- 4e641c5: Record stateless token counts and provider costs separately from credit charges on billing usage events. Chat completions now accept the same optional reporting label as embeddings and decisions. Opengeni's own Knowledge and tool-search embedding requests and every dictation call now leave one usage record each, and a decision served by an Azure resource is recorded as Azure.
- Updated dependencies [477c90a]
- Updated dependencies [7c35d1a]
- Updated dependencies [90509d5]
- Updated dependencies [1586a89]
- Updated dependencies [e8e5cdf]
- Updated dependencies [46a15d5]
- Updated dependencies [ee2dcc8]
- Updated dependencies [dcdcf5f]
- Updated dependencies [e87bcbe]
- Updated dependencies [f7f24ea]
- Updated dependencies [ab4a1b0]
- Updated dependencies [f7081ae]
- Updated dependencies [8c84655]
- Updated dependencies [06e2474]
- Updated dependencies [be2aba5]
- Updated dependencies [944b52e]
- Updated dependencies [f20b4c3]
- Updated dependencies [510bd9d]
- Updated dependencies [339ca1b]
- Updated dependencies [efb1c6d]
- Updated dependencies [f61efe5]
- Updated dependencies [78fa43e]
- Updated dependencies [3535671]
- Updated dependencies [0f733ad]
- Updated dependencies [14c55da]
- Updated dependencies [e8af5f1]
- Updated dependencies [0d06d3a]
- Updated dependencies [a060fad]
- Updated dependencies [c763a5a]
- Updated dependencies [ff3612e]
- Updated dependencies [7667aa9]
- Updated dependencies [e8e5cdf]
- Updated dependencies [368d2e9]
- Updated dependencies [1baa3af]
- Updated dependencies [1dad585]
- Updated dependencies [e083f49]
- Updated dependencies [308f03b]
- Updated dependencies [e81a028]
- Updated dependencies [1f3dab6]
- Updated dependencies [075253a]
- Updated dependencies [65b1206]
- Updated dependencies [3ea9228]
- Updated dependencies [f1a565d]
- Updated dependencies [7975545]
- Updated dependencies [408194d]
- Updated dependencies [ee9a6ad]
- Updated dependencies [9d28b33]
- Updated dependencies [bfb4eda]
- Updated dependencies [cb38486]
- Updated dependencies [f1a565d]
- Updated dependencies [2f7edd6]
- Updated dependencies [66bff87]
- Updated dependencies [d4f4399]
- Updated dependencies [13eec89]
- Updated dependencies [0aad95c]
- Updated dependencies [af0973d]
- Updated dependencies [ae5cf6f]
- Updated dependencies [d60a05b]
- Updated dependencies [f1a565d]
- Updated dependencies [f1a565d]
- Updated dependencies [66b65b5]
- Updated dependencies [744c41e]
- Updated dependencies [e62d8a7]
- Updated dependencies [5a9ca36]
- Updated dependencies [c6b3abd]
- Updated dependencies [45872f5]
- Updated dependencies [f1a565d]
- Updated dependencies [1d17a4b]
- Updated dependencies [1124a3d]
- Updated dependencies [4e641c5]
- Updated dependencies [4f2c135]
- Updated dependencies [72e26b4]
- Updated dependencies [aeebe5f]
- Updated dependencies [e8e5cdf]
- Updated dependencies [f1a565d]
- Updated dependencies [3c656f1]
- Updated dependencies [3c2168e]
- Updated dependencies [9376e20]
- Updated dependencies [f051e3b]
- Updated dependencies [3cd6382]
- Updated dependencies [cda6306]
- Updated dependencies [a131ac3]
- Updated dependencies [7a5d1be]
- Updated dependencies [f114c1e]
  - @opengeni/db@6.57.0
  - @opengeni/contracts@6.57.0
  - @opengeni/config@6.57.0
  - @opengeni/storage@6.57.0
  - @opengeni/network@6.57.0

## 6.56.1

### Patch Changes

- Updated dependencies [5888465]
  - @opengeni/db@6.56.1
  - @opengeni/config@6.56.1
  - @opengeni/contracts@6.56.1
  - @opengeni/network@6.56.1
  - @opengeni/storage@6.56.1

## 6.56.0

### Patch Changes

- @opengeni/config@6.56.0
- @opengeni/contracts@6.56.0
- @opengeni/db@6.56.0
- @opengeni/network@6.56.0
- @opengeni/storage@6.56.0

## 6.55.1

### Patch Changes

- Updated dependencies [4303499]
- Updated dependencies [f9b4ca2]
  - @opengeni/contracts@6.55.1
  - @opengeni/db@6.55.1
  - @opengeni/config@6.55.1
  - @opengeni/storage@6.55.1
  - @opengeni/network@6.55.1

## 6.55.0

### Patch Changes

- Updated dependencies [daead38]
  - @opengeni/contracts@6.55.0
  - @opengeni/db@6.55.0
  - @opengeni/config@6.55.0
  - @opengeni/storage@6.55.0
  - @opengeni/network@6.55.0

## 6.54.0

### Patch Changes

- Updated dependencies [cc0e031]
- Updated dependencies [e93f90b]
- Updated dependencies [c02efe0]
- Updated dependencies [793550d]
- Updated dependencies [e329042]
- Updated dependencies [db7b80e]
- Updated dependencies [6a5dc12]
  - @opengeni/config@6.54.0
  - @opengeni/contracts@6.54.0
  - @opengeni/db@6.54.0
  - @opengeni/storage@6.54.0
  - @opengeni/network@6.54.0

## 6.53.1

### Patch Changes

- Updated dependencies [17a3720]
- Updated dependencies [01fc90c]
- Updated dependencies [0ff0917]
  - @opengeni/db@6.53.1
  - @opengeni/config@6.53.1
  - @opengeni/contracts@6.53.1
  - @opengeni/network@6.53.1
  - @opengeni/storage@6.53.1

## 6.53.0

### Patch Changes

- Updated dependencies [202ba39]
- Updated dependencies [d55eb56]
- Updated dependencies [1b2f0ba]
- Updated dependencies [ebd90b4]
- Updated dependencies [e046b81]
- Updated dependencies [cf7086d]
- Updated dependencies [a1bc39f]
- Updated dependencies [2b9baf6]
- Updated dependencies [6385d9e]
- Updated dependencies [d1b36e0]
- Updated dependencies [48de3a3]
- Updated dependencies [76c1c1c]
  - @opengeni/contracts@6.53.0
  - @opengeni/db@6.53.0
  - @opengeni/config@6.53.0
  - @opengeni/storage@6.53.0
  - @opengeni/network@6.53.0

## 6.52.0

### Patch Changes

- Updated dependencies [79ae8ba]
- Updated dependencies [2eb6fba]
- Updated dependencies [8a9ab2a]
- Updated dependencies [bbf7e3c]
- Updated dependencies [626b967]
- Updated dependencies [42cc004]
- Updated dependencies [4c50164]
- Updated dependencies [989f5d2]
- Updated dependencies [289fba6]
  - @opengeni/contracts@6.52.0
  - @opengeni/db@6.52.0
  - @opengeni/config@6.52.0
  - @opengeni/storage@6.52.0
  - @opengeni/network@6.52.0

## 6.51.1

### Patch Changes

- Updated dependencies [0509f23]
  - @opengeni/db@6.51.1
  - @opengeni/config@6.51.1
  - @opengeni/contracts@6.51.1
  - @opengeni/network@6.51.1
  - @opengeni/storage@6.51.1

## 6.51.0

### Patch Changes

- Updated dependencies [68d6d49]
- Updated dependencies [21a4479]
  - @opengeni/contracts@6.51.0
  - @opengeni/db@6.51.0
  - @opengeni/config@6.51.0
  - @opengeni/storage@6.51.0
  - @opengeni/network@6.51.0

## 6.50.0

### Patch Changes

- Updated dependencies [44f6a85]
- Updated dependencies [b5cf9bd]
- Updated dependencies [7fa96e1]
- Updated dependencies [c94d160]
- Updated dependencies [dc3542d]
- Updated dependencies [dc3542d]
  - @opengeni/contracts@6.50.0
  - @opengeni/config@6.50.0
  - @opengeni/db@6.50.0
  - @opengeni/storage@6.50.0
  - @opengeni/network@6.50.0

## 6.49.0

### Patch Changes

- Updated dependencies [3d9c709]
- Updated dependencies [af6bda6]
- Updated dependencies [b628998]
- Updated dependencies [5591d7f]
- Updated dependencies [2e865cf]
- Updated dependencies [996731f]
- Updated dependencies [566b2c2]
- Updated dependencies [f809da2]
- Updated dependencies [9b64628]
- Updated dependencies [290c776]
- Updated dependencies [953fc78]
- Updated dependencies [90ac6e1]
- Updated dependencies [0f58430]
- Updated dependencies [7b47ff1]
- Updated dependencies [30c013a]
- Updated dependencies [9333683]
  - @opengeni/db@6.49.0
  - @opengeni/storage@6.49.0
  - @opengeni/config@6.49.0
  - @opengeni/network@6.49.0
  - @opengeni/contracts@6.49.0

## 6.48.0

### Patch Changes

- ddbba18: A self-hosted deployment without `OPENGENI_PUBLIC_BASE_URL` no longer hands out Connected Machine commands that point at the hosted Opengeni service. The install scripts it serves (`/install.sh`, `/install.ps1`) default to the address the request reached, and the `connected_machine_enroll_token` and `sandbox_provision` tools refuse with a message naming the setting instead of returning a command for `app.opengeni.ai`. Deployments that set the public base URL behave as before. The control worker also says once which endpoint Knowledge text is embedded by, and its warning for a missing embedding credential now names the settings to set. With Azure OpenAI as the built-in chat provider signed in without a key (managed, workload or deployment identity) and no embedding settings, document embeddings are now unavailable instead of sending text that Azure could only refuse.
- Updated dependencies [0c0b9a0]
- Updated dependencies [dd30ab6]
- Updated dependencies [5c2a4cc]
- Updated dependencies [548c7ae]
- Updated dependencies [f26c15a]
- Updated dependencies [4fda5d2]
- Updated dependencies [424ac05]
- Updated dependencies [c5a00a6]
- Updated dependencies [de9c5ad]
- Updated dependencies [5a0d37d]
- Updated dependencies [35cec06]
- Updated dependencies [e04f06b]
- Updated dependencies [d715ccd]
- Updated dependencies [f9a27de]
- Updated dependencies [a69cd98]
- Updated dependencies [9ffd844]
- Updated dependencies [f19ce96]
- Updated dependencies [2d4bdd5]
- Updated dependencies [b0080ef]
- Updated dependencies [594b996]
- Updated dependencies [a766240]
- Updated dependencies [92930e6]
- Updated dependencies [b0c8da1]
- Updated dependencies [66a28db]
- Updated dependencies [87623c4]
- Updated dependencies [5d37061]
- Updated dependencies [d7731b7]
- Updated dependencies [17e669e]
- Updated dependencies [4ca4974]
- Updated dependencies [5dedc89]
- Updated dependencies [845d1f0]
- Updated dependencies [26600c1]
- Updated dependencies [57b4c48]
- Updated dependencies [0b2aac1]
- Updated dependencies [3bff237]
- Updated dependencies [7a982a4]
- Updated dependencies [d950066]
- Updated dependencies [01ca9c3]
- Updated dependencies [a7f4851]
- Updated dependencies [b5244bb]
- Updated dependencies [91630b3]
- Updated dependencies [967a523]
- Updated dependencies [9c839d3]
- Updated dependencies [a5b202d]
- Updated dependencies [fa0866b]
- Updated dependencies [56e03d6]
- Updated dependencies [749d0ed]
- Updated dependencies [580f8b7]
- Updated dependencies [5d2c26a]
- Updated dependencies [096b167]
- Updated dependencies [8a877ea]
- Updated dependencies [634f78c]
- Updated dependencies [6aa4a07]
- Updated dependencies [9737669]
- Updated dependencies [e3095ae]
- Updated dependencies [e9e310a]
- Updated dependencies [21d4bbf]
- Updated dependencies [8397eb4]
- Updated dependencies [ab0d8c2]
- Updated dependencies [23de966]
- Updated dependencies [3b66823]
- Updated dependencies [d28199f]
- Updated dependencies [b68265e]
- Updated dependencies [a5df33a]
- Updated dependencies [e700b61]
- Updated dependencies [2882ee9]
- Updated dependencies [6d14672]
- Updated dependencies [cca5130]
- Updated dependencies [b623a30]
- Updated dependencies [3d4986c]
- Updated dependencies [062843d]
  - @opengeni/config@6.48.0
  - @opengeni/contracts@6.48.0
  - @opengeni/db@6.48.0
  - @opengeni/network@6.48.0
  - @opengeni/storage@6.48.0

## 6.47.0

### Patch Changes

- Updated dependencies [13920cb]
- Updated dependencies [bb9580e]
  - @opengeni/db@6.47.0
  - @opengeni/contracts@6.47.0
  - @opengeni/config@6.47.0
  - @opengeni/storage@6.47.0
  - @opengeni/network@6.47.0

## 6.46.1

### Patch Changes

- Updated dependencies [a33cfa9]
- Updated dependencies [cbfb8a7]
- Updated dependencies [60be8ac]
  - @opengeni/contracts@6.46.1
  - @opengeni/db@6.46.1
  - @opengeni/config@6.46.1
  - @opengeni/storage@6.46.1
  - @opengeni/network@6.46.1

## 6.46.0

### Patch Changes

- Updated dependencies [6e8b232]
- Updated dependencies [9b610ba]
- Updated dependencies [3b5a4e9]
- Updated dependencies [aa863a7]
- Updated dependencies [86538af]
- Updated dependencies [d303f4a]
- Updated dependencies [ee74e44]
- Updated dependencies [bff72c2]
- Updated dependencies [b88d6a7]
- Updated dependencies [6bd83aa]
- Updated dependencies [de1f115]
- Updated dependencies [9c959f6]
- Updated dependencies [fef25c2]
- Updated dependencies [d3122ae]
- Updated dependencies [239e9ea]
- Updated dependencies [b88d6a7]
- Updated dependencies [163a701]
- Updated dependencies [738ece6]
- Updated dependencies [6429a6e]
- Updated dependencies [06336cd]
- Updated dependencies [03f8484]
- Updated dependencies [1ebd49e]
- Updated dependencies [0e6be14]
- Updated dependencies [ab466be]
- Updated dependencies [b47ff02]
- Updated dependencies [9265b7c]
- Updated dependencies [12bfd00]
- Updated dependencies [bf249dd]
- Updated dependencies [641c896]
- Updated dependencies [8c7904f]
- Updated dependencies [8493e60]
- Updated dependencies [8f56247]
- Updated dependencies [92a123a]
- Updated dependencies [133c183]
- Updated dependencies [92118df]
- Updated dependencies [61ee612]
- Updated dependencies [fe60567]
- Updated dependencies [140d90c]
- Updated dependencies [8d971d0]
- Updated dependencies [1cb7489]
- Updated dependencies [0d50654]
- Updated dependencies [d6727ef]
- Updated dependencies [8ba3032]
- Updated dependencies [a4cfed2]
- Updated dependencies [ff2aa51]
- Updated dependencies [1091e7b]
- Updated dependencies [fdbcdb4]
- Updated dependencies [11788d3]
- Updated dependencies [2f3e3c3]
- Updated dependencies [e18c080]
- Updated dependencies [94bba5b]
- Updated dependencies [9b610ba]
- Updated dependencies [9c77979]
  - @opengeni/contracts@6.46.0
  - @opengeni/db@6.46.0
  - @opengeni/config@6.46.0
  - @opengeni/storage@6.46.0
  - @opengeni/network@6.46.0

## 6.45.1

### Patch Changes

- Updated dependencies [56810e5]
- Updated dependencies [33058b9]
  - @opengeni/contracts@6.45.1
  - @opengeni/config@6.45.1
  - @opengeni/db@6.45.1
  - @opengeni/storage@6.45.1
  - @opengeni/network@6.45.1

## 6.45.0

### Patch Changes

- Updated dependencies [e98213e]
- Updated dependencies [d57265a]
- Updated dependencies [b507368]
- Updated dependencies [88756d7]
- Updated dependencies [1aa2a72]
- Updated dependencies [1809c7c]
- Updated dependencies [f62bc67]
- Updated dependencies [465f69d]
- Updated dependencies [37cfd0b]
  - @opengeni/config@6.45.0
  - @opengeni/db@6.45.0
  - @opengeni/network@6.45.0
  - @opengeni/contracts@6.45.0
  - @opengeni/storage@6.45.0

## 6.44.0

### Patch Changes

- Updated dependencies [639ec54]
- Updated dependencies [65a7088]
- Updated dependencies [eb6c41f]
- Updated dependencies [c0355db]
- Updated dependencies [14ae944]
- Updated dependencies [c033fa6]
- Updated dependencies [bf58405]
- Updated dependencies [b2df3ed]
- Updated dependencies [72cb5cf]
- Updated dependencies [16258de]
- Updated dependencies [da4e39d]
- Updated dependencies [e4ddb8a]
- Updated dependencies [0a255a8]
- Updated dependencies [e2ede0b]
- Updated dependencies [e54635a]
- Updated dependencies [7b12b21]
- Updated dependencies [8d995e6]
- Updated dependencies [8cefd06]
- Updated dependencies [09f96c5]
- Updated dependencies [5fb2505]
- Updated dependencies [ec3a005]
- Updated dependencies [93ab3bf]
- Updated dependencies [e2ede0b]
- Updated dependencies [d76584c]
  - @opengeni/contracts@6.44.0
  - @opengeni/db@6.44.0
  - @opengeni/network@6.44.0
  - @opengeni/config@6.44.0
  - @opengeni/storage@6.44.0

## 6.43.0

### Patch Changes

- Updated dependencies [bc56bf0]
- Updated dependencies [73be2cb]
- Updated dependencies [240a57e]
- Updated dependencies [e4b5533]
- Updated dependencies [2d054b6]
- Updated dependencies [70c6343]
- Updated dependencies [f4898c1]
- Updated dependencies [8ba958c]
- Updated dependencies [982f99b]
- Updated dependencies [6111731]
- Updated dependencies [b9a1fd6]
- Updated dependencies [5a33515]
- Updated dependencies [78df5ae]
- Updated dependencies [8765f03]
- Updated dependencies [3499020]
- Updated dependencies [1450728]
- Updated dependencies [214dec3]
- Updated dependencies [31d82e7]
- Updated dependencies [9224269]
- Updated dependencies [62bc6f0]
- Updated dependencies [5932b7c]
- Updated dependencies [bbb0e01]
- Updated dependencies [047fd2a]
- Updated dependencies [8382613]
  - @opengeni/contracts@6.43.0
  - @opengeni/db@6.43.0
  - @opengeni/network@6.43.0
  - @opengeni/config@6.43.0
  - @opengeni/storage@6.43.0

## 6.42.1

### Patch Changes

- Updated dependencies [a28280a]
- Updated dependencies [7508c74]
- Updated dependencies [d13b53d]
- Updated dependencies [335184d]
  - @opengeni/db@6.42.1
  - @opengeni/config@6.42.1
  - @opengeni/contracts@6.42.1
  - @opengeni/network@6.42.1
  - @opengeni/storage@6.42.1

## 6.42.0

### Patch Changes

- Updated dependencies [81c930e]
- Updated dependencies [531532b]
- Updated dependencies [1b8fd9c]
- Updated dependencies [82de8aa]
- Updated dependencies [c79fae8]
- Updated dependencies [52c2fea]
- Updated dependencies [9d0896d]
- Updated dependencies [c00db19]
- Updated dependencies [2f8dd47]
- Updated dependencies [a55b31b]
- Updated dependencies [bf87544]
- Updated dependencies [cd461f0]
- Updated dependencies [27ba8d2]
- Updated dependencies [42dc05c]
- Updated dependencies [826dcce]
- Updated dependencies [3ace70b]
- Updated dependencies [b70dfb9]
- Updated dependencies [ae08e32]
- Updated dependencies [b7064b0]
- Updated dependencies [d8d2b46]
- Updated dependencies [024d5ee]
- Updated dependencies [962c6d7]
- Updated dependencies [ebca2a8]
- Updated dependencies [df9d061]
  - @opengeni/db@6.42.0
  - @opengeni/config@6.42.0
  - @opengeni/contracts@6.42.0
  - @opengeni/storage@6.42.0
  - @opengeni/network@6.42.0

## 6.41.0

### Patch Changes

- Updated dependencies [bbbeecf]
- Updated dependencies [dd6dd0b]
  - @opengeni/config@6.41.0
  - @opengeni/contracts@6.41.0
  - @opengeni/db@6.41.0
  - @opengeni/storage@6.41.0
  - @opengeni/network@6.41.0

## 6.40.0

### Patch Changes

- Updated dependencies [8a8579a]
- Updated dependencies [2a4f625]
- Updated dependencies [2a4f625]
  - @opengeni/contracts@6.40.0
  - @opengeni/db@6.40.0
  - @opengeni/config@6.40.0
  - @opengeni/storage@6.40.0
  - @opengeni/network@6.40.0

## 6.39.0

### Patch Changes

- Updated dependencies [e4598af]
- Updated dependencies [e4598af]
- Updated dependencies [9012657]
- Updated dependencies [fb71d94]
- Updated dependencies [b8a49e1]
  - @opengeni/contracts@6.39.0
  - @opengeni/config@6.39.0
  - @opengeni/db@6.39.0
  - @opengeni/storage@6.39.0
  - @opengeni/network@6.39.0

## 6.38.0

### Patch Changes

- Updated dependencies [f1289fa]
- Updated dependencies [f9b646c]
- Updated dependencies [5b2cd0d]
- Updated dependencies [bd4550b]
- Updated dependencies [b193d0c]
- Updated dependencies [279ae6e]
- Updated dependencies [bfe5398]
- Updated dependencies [b76dd79]
- Updated dependencies [b902e4e]
- Updated dependencies [262c8b2]
  - @opengeni/contracts@6.38.0
  - @opengeni/db@6.38.0
  - @opengeni/config@6.38.0
  - @opengeni/storage@6.38.0
  - @opengeni/network@6.38.0

## 6.37.3

### Patch Changes

- Updated dependencies [556abe5]
  - @opengeni/contracts@6.37.3
  - @opengeni/db@6.37.3
  - @opengeni/config@6.37.3
  - @opengeni/storage@6.37.3
  - @opengeni/network@6.37.3

## 6.37.2

### Patch Changes

- Updated dependencies [c78d62c]
- Updated dependencies [8ee5e81]
  - @opengeni/contracts@6.37.2
  - @opengeni/db@6.37.2
  - @opengeni/config@6.37.2
  - @opengeni/storage@6.37.2
  - @opengeni/network@6.37.2

## 6.37.1

### Patch Changes

- ae9c227: Require Node.js 22.15 or later (`engines.node`) for the packages that load `@opengeni/storage`, which uses zlib's zstd streams; on older Node versions the import fails.
- Updated dependencies [3595193]
- Updated dependencies [e71502d]
- Updated dependencies [ae9c227]
- Updated dependencies [bc538e2]
- Updated dependencies [17783d3]
- Updated dependencies [e71502d]
  - @opengeni/db@6.37.1
  - @opengeni/storage@6.37.1
  - @opengeni/config@6.37.1
  - @opengeni/contracts@6.37.1
  - @opengeni/network@6.37.1

## 6.37.0

### Patch Changes

- Updated dependencies [cc649c3]
- Updated dependencies [c778f4a]
- Updated dependencies [9eee30c]
- Updated dependencies [a2ad192]
- Updated dependencies [36f5f96]
- Updated dependencies [cf218c3]
- Updated dependencies [9f7efdb]
- Updated dependencies [20daa38]
- Updated dependencies [a0b9135]
  - @opengeni/db@6.37.0
  - @opengeni/contracts@6.37.0
  - @opengeni/network@6.37.0
  - @opengeni/config@6.37.0
  - @opengeni/storage@6.37.0

## 6.36.0

### Patch Changes

- Updated dependencies [f2c07c2]
- Updated dependencies [8ace4d4]
- Updated dependencies [27832fd]
- Updated dependencies [23e52db]
- Updated dependencies [27832fd]
- Updated dependencies [bede91b]
- Updated dependencies [59235cb]
- Updated dependencies [b1abd39]
- Updated dependencies [9cfc4b7]
- Updated dependencies [837e58f]
- Updated dependencies [26b0190]
- Updated dependencies [e765d11]
- Updated dependencies [b419673]
- Updated dependencies [4e1a07f]
- Updated dependencies [23e52db]
- Updated dependencies [55539f1]
- Updated dependencies [66fc51d]
- Updated dependencies [db606a9]
- Updated dependencies [27832fd]
- Updated dependencies [f2c07c2]
- Updated dependencies [53320fa]
- Updated dependencies [f2c07c2]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [188cef1]
- Updated dependencies [267e190]
- Updated dependencies [b7b28cf]
- Updated dependencies [684587a]
  - @opengeni/contracts@6.36.0
  - @opengeni/config@6.36.0
  - @opengeni/db@6.36.0
  - @opengeni/storage@6.36.0
  - @opengeni/network@6.36.0

## 6.35.0

### Patch Changes

- Updated dependencies [5fe41ba]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [fa938cd]
- Updated dependencies [74f4771]
- Updated dependencies [8bf1ec2]
- Updated dependencies [c36504f]
  - @opengeni/contracts@6.35.0
  - @opengeni/db@6.35.0
  - @opengeni/config@6.35.0
  - @opengeni/storage@6.35.0
  - @opengeni/network@6.35.0

## 6.34.0

### Patch Changes

- Updated dependencies [393f876]
- Updated dependencies [71c05a3]
- Updated dependencies [9a84b63]
- Updated dependencies [17ae971]
- Updated dependencies [e292b4a]
  - @opengeni/db@6.34.0
  - @opengeni/config@6.34.0
  - @opengeni/contracts@6.34.0
  - @opengeni/storage@6.34.0
  - @opengeni/network@6.34.0

## 6.33.0

### Patch Changes

- Updated dependencies [176ccd5]
- Updated dependencies [03d58fd]
- Updated dependencies [3091618]
- Updated dependencies [0d394ec]
- Updated dependencies [a204fd7]
- Updated dependencies [d6b29a4]
  - @opengeni/config@6.33.0
  - @opengeni/contracts@6.33.0
  - @opengeni/db@6.33.0
  - @opengeni/network@6.33.0
  - @opengeni/storage@6.33.0

## 6.32.0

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
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [01663b4]
  - @opengeni/contracts@6.32.0
  - @opengeni/db@6.32.0
  - @opengeni/config@6.32.0
  - @opengeni/storage@6.32.0
  - @opengeni/network@6.32.0

## 6.31.1

### Patch Changes

- Updated dependencies [23f4d6c]
  - @opengeni/db@6.31.1
  - @opengeni/config@6.31.1
  - @opengeni/contracts@6.31.1
  - @opengeni/network@6.31.1
  - @opengeni/storage@6.31.1

## 6.31.0

### Patch Changes

- Updated dependencies [e75ea20]
- Updated dependencies [c2fe398]
- Updated dependencies [5fb457f]
- Updated dependencies [d07d727]
- Updated dependencies [9ecc26c]
- Updated dependencies [047b487]
- Updated dependencies [cafa73f]
- Updated dependencies [890c910]
- Updated dependencies [1f5ea5b]
- Updated dependencies [ea21b19]
- Updated dependencies [993bd7b]
- Updated dependencies [443b97b]
- Updated dependencies [46d677b]
- Updated dependencies [8e1f06d]
  - @opengeni/db@6.31.0
  - @opengeni/contracts@6.31.0
  - @opengeni/config@6.31.0
  - @opengeni/network@6.31.0
  - @opengeni/storage@6.31.0

## 6.30.1

### Patch Changes

- Updated dependencies [24939b2]
- Updated dependencies [c3d6b66]
- Updated dependencies [9cd3256]
  - @opengeni/db@6.30.1
  - @opengeni/config@6.30.1
  - @opengeni/contracts@6.30.1
  - @opengeni/network@6.30.1
  - @opengeni/storage@6.30.1

## 6.30.0

### Patch Changes

- Updated dependencies [133db2c]
- Updated dependencies [df0c5ac]
  - @opengeni/db@6.30.0
  - @opengeni/contracts@6.30.0
  - @opengeni/config@6.30.0
  - @opengeni/storage@6.30.0
  - @opengeni/network@6.30.0

## 6.29.2

### Patch Changes

- Updated dependencies [2c58048]
  - @opengeni/db@6.29.2
  - @opengeni/config@6.29.2
  - @opengeni/contracts@6.29.2
  - @opengeni/network@6.29.2
  - @opengeni/storage@6.29.2

## 6.29.1

### Patch Changes

- Updated dependencies [5b05b73]
- Updated dependencies [b23ec3f]
- Updated dependencies [a641523]
- Updated dependencies [4884618]
- Updated dependencies [825e714]
  - @opengeni/contracts@6.29.1
  - @opengeni/db@6.29.1
  - @opengeni/config@6.29.1
  - @opengeni/storage@6.29.1
  - @opengeni/network@6.29.1

## 6.29.0

### Patch Changes

- Updated dependencies [7b590d3]
- Updated dependencies [59e5248]
- Updated dependencies [c5a628c]
- Updated dependencies [30bd11c]
- Updated dependencies [6581a0f]
- Updated dependencies [b34167e]
- Updated dependencies [c64d1e4]
- Updated dependencies [60f6dea]
- Updated dependencies [bdecc33]
- Updated dependencies [41414cf]
- Updated dependencies [7b590d3]
- Updated dependencies [7b590d3]
  - @opengeni/db@6.29.0
  - @opengeni/config@6.29.0
  - @opengeni/storage@6.29.0
  - @opengeni/contracts@6.29.0
  - @opengeni/network@6.29.0

## 6.28.0

### Patch Changes

- Updated dependencies [d5cadac]
- Updated dependencies [515bc72]
- Updated dependencies [4ef5ef6]
- Updated dependencies [e09a38b]
  - @opengeni/contracts@6.28.0
  - @opengeni/db@6.28.0
  - @opengeni/config@6.28.0
  - @opengeni/storage@6.28.0
  - @opengeni/network@6.28.0

## 6.27.1

### Patch Changes

- Updated dependencies [afcb2d6]
- Updated dependencies [02804ec]
  - @opengeni/db@6.27.1
  - @opengeni/contracts@6.27.1
  - @opengeni/config@6.27.1
  - @opengeni/storage@6.27.1
  - @opengeni/network@6.27.1

## 6.27.0

### Patch Changes

- Updated dependencies [5d63995]
- Updated dependencies [c3ca657]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [8f1f5e2]
- Updated dependencies [5d63995]
- Updated dependencies [d85f57f]
- Updated dependencies [5d63995]
- Updated dependencies [d51e6e5]
  - @opengeni/contracts@6.27.0
  - @opengeni/db@6.27.0
  - @opengeni/config@6.27.0
  - @opengeni/storage@6.27.0
  - @opengeni/network@6.27.0

## 6.26.0

### Patch Changes

- Updated dependencies [6d7ea1e]
- Updated dependencies [b6b3579]
- Updated dependencies [8fae328]
- Updated dependencies [47eb375]
- Updated dependencies [5e3441a]
  - @opengeni/contracts@6.26.0
  - @opengeni/db@6.26.0
  - @opengeni/config@6.26.0
  - @opengeni/storage@6.26.0
  - @opengeni/network@6.26.0

## 6.25.0

### Patch Changes

- Updated dependencies [e126cb5]
- Updated dependencies [43435d5]
- Updated dependencies [61abc98]
- Updated dependencies [81570f9]
- Updated dependencies [f99f940]
- Updated dependencies [43435d5]
- Updated dependencies [7f09ad6]
- Updated dependencies [f99f940]
- Updated dependencies [43435d5]
- Updated dependencies [bfd2970]
  - @opengeni/contracts@6.25.0
  - @opengeni/db@6.25.0
  - @opengeni/config@6.25.0
  - @opengeni/storage@6.25.0
  - @opengeni/network@6.25.0

## 6.24.1

### Patch Changes

- Updated dependencies [f041392]
- Updated dependencies [5fd2c21]
- Updated dependencies [e4c5c29]
  - @opengeni/db@6.24.1
  - @opengeni/config@6.24.1
  - @opengeni/contracts@6.24.1
  - @opengeni/storage@6.24.1
  - @opengeni/network@6.24.1

## 6.24.0

### Patch Changes

- Updated dependencies [0ad29b9]
- Updated dependencies [8924854]
- Updated dependencies [e6c9e45]
- Updated dependencies [8924854]
- Updated dependencies [c0248a5]
- Updated dependencies [1b544b0]
- Updated dependencies [477f1db]
  - @opengeni/db@6.24.0
  - @opengeni/contracts@6.24.0
  - @opengeni/config@6.24.0
  - @opengeni/storage@6.24.0
  - @opengeni/network@6.24.0

## 6.23.0

### Patch Changes

- Updated dependencies [c0089e1]
- Updated dependencies [c0089e1]
- Updated dependencies [9dd96b0]
- Updated dependencies [adc2409]
- Updated dependencies [f6a7c28]
- Updated dependencies [1d7e007]
- Updated dependencies [892b27b]
- Updated dependencies [cfde5ba]
- Updated dependencies [37c35ed]
- Updated dependencies [32a19a3]
- Updated dependencies [621f4d2]
- Updated dependencies [92a5650]
- Updated dependencies [f0cc559]
  - @opengeni/contracts@6.23.0
  - @opengeni/db@6.23.0
  - @opengeni/config@6.23.0
  - @opengeni/storage@6.23.0
  - @opengeni/network@6.23.0

## 6.22.0

### Patch Changes

- Updated dependencies [1f25da5]
- Updated dependencies [6597d38]
- Updated dependencies [d50092b]
- Updated dependencies [c36183c]
- Updated dependencies [0d72a8b]
- Updated dependencies [07ecbcc]
- Updated dependencies [c105ed2]
  - @opengeni/db@6.22.0
  - @opengeni/contracts@6.22.0
  - @opengeni/config@6.22.0
  - @opengeni/storage@6.22.0
  - @opengeni/network@6.22.0

## 6.21.0

### Patch Changes

- Updated dependencies [92396d0]
- Updated dependencies [7d0d52b]
- Updated dependencies [ef4c334]
- Updated dependencies [ce864c0]
- Updated dependencies [3a1bc06]
- Updated dependencies [6ac2cd4]
- Updated dependencies [6acbb24]
  - @opengeni/db@6.21.0
  - @opengeni/config@6.21.0
  - @opengeni/contracts@6.21.0
  - @opengeni/storage@6.21.0
  - @opengeni/network@6.21.0

## 6.20.1

### Patch Changes

- @opengeni/config@6.20.1
- @opengeni/contracts@6.20.1
- @opengeni/db@6.20.1
- @opengeni/network@6.20.1
- @opengeni/storage@6.20.1

## 6.20.0

### Patch Changes

- Updated dependencies [ae3972e]
- Updated dependencies [0e273b0]
- Updated dependencies [52ef65b]
- Updated dependencies [e37485b]
- Updated dependencies [cf65a72]
- Updated dependencies [2a207b4]
- Updated dependencies [9c17a87]
  - @opengeni/contracts@6.20.0
  - @opengeni/db@6.20.0
  - @opengeni/config@6.20.0
  - @opengeni/storage@6.20.0
  - @opengeni/network@6.20.0

## 6.19.0

### Patch Changes

- Updated dependencies [227650c]
- Updated dependencies [a85adef]
- Updated dependencies [973329a]
- Updated dependencies [7c378ac]
- Updated dependencies [1b6b22f]
- Updated dependencies [226fe73]
  - @opengeni/db@6.19.0
  - @opengeni/contracts@6.19.0
  - @opengeni/config@6.19.0
  - @opengeni/storage@6.19.0
  - @opengeni/network@6.19.0

## 6.18.0

### Patch Changes

- Updated dependencies [f313a0e]
- Updated dependencies [6813960]
- Updated dependencies [9188c1d]
- Updated dependencies [3bc721a]
- Updated dependencies [d83e5f2]
- Updated dependencies [3105a8b]
- Updated dependencies [d83e5f2]
- Updated dependencies [3d2f6ed]
- Updated dependencies [35a2a06]
- Updated dependencies [f318955]
- Updated dependencies [a16189c]
- Updated dependencies [89cf4ba]
- Updated dependencies [917393e]
  - @opengeni/contracts@6.18.0
  - @opengeni/db@6.18.0
  - @opengeni/config@6.18.0
  - @opengeni/network@6.18.0
  - @opengeni/storage@6.18.0

## 6.17.0

### Patch Changes

- Updated dependencies [8073ab6]
- Updated dependencies [43aa19d]
- Updated dependencies [b1b69fc]
- Updated dependencies [deccb54]
- Updated dependencies [849c7f8]
- Updated dependencies [668c5ed]
- Updated dependencies [e3cb3c1]
- Updated dependencies [1fcdfaa]
- Updated dependencies [2a1d906]
- Updated dependencies [8f94b2c]
- Updated dependencies [241ce71]
- Updated dependencies [b2372f2]
  - @opengeni/config@6.17.0
  - @opengeni/contracts@6.17.0
  - @opengeni/db@6.17.0
  - @opengeni/storage@6.17.0
  - @opengeni/network@6.17.0

## 6.16.0

### Patch Changes

- Updated dependencies [fb19875]
- Updated dependencies [54dc5da]
- Updated dependencies [4c84667]
  - @opengeni/contracts@6.16.0
  - @opengeni/db@6.16.0
  - @opengeni/config@6.16.0
  - @opengeni/storage@6.16.0
  - @opengeni/network@6.16.0

## 6.15.0

### Patch Changes

- Updated dependencies [708848c]
- Updated dependencies [b110015]
- Updated dependencies [20e9d79]
- Updated dependencies [5525e63]
- Updated dependencies [60d067d]
- Updated dependencies [da60317]
- Updated dependencies [cd033ae]
- Updated dependencies [464e61f]
- Updated dependencies [3bab763]
- Updated dependencies [b81b7be]
- Updated dependencies [f92ff08]
- Updated dependencies [2107e6f]
- Updated dependencies [060c983]
- Updated dependencies [bf804ef]
- Updated dependencies [dfeab20]
- Updated dependencies [ab4941f]
- Updated dependencies [05ac4a2]
- Updated dependencies [9885d37]
- Updated dependencies [6c6eac9]
- Updated dependencies [c71c1d1]
- Updated dependencies [329ad8f]
- Updated dependencies [f22647a]
- Updated dependencies [3721c96]
- Updated dependencies [850b4d5]
- Updated dependencies [4459bd7]
- Updated dependencies [ee44e4b]
  - @opengeni/contracts@6.15.0
  - @opengeni/config@6.15.0
  - @opengeni/db@6.15.0
  - @opengeni/storage@6.15.0
  - @opengeni/network@6.15.0

## 6.14.0

### Patch Changes

- Updated dependencies [23964f7]
- Updated dependencies [c976c87]
- Updated dependencies [cb3cf2c]
- Updated dependencies [936423e]
- Updated dependencies [6ae0528]
- Updated dependencies [e33947d]
- Updated dependencies [3b853ca]
- Updated dependencies [dd11dad]
- Updated dependencies [91320a4]
- Updated dependencies [f80cd7a]
- Updated dependencies [5628a56]
- Updated dependencies [c472500]
- Updated dependencies [0b65ea4]
  - @opengeni/db@6.14.0
  - @opengeni/contracts@6.14.0
  - @opengeni/storage@6.14.0
  - @opengeni/config@6.14.0
  - @opengeni/network@6.14.0

## 6.13.0

### Patch Changes

- Updated dependencies [b15212e]
- Updated dependencies [1c7aa2a]
- Updated dependencies [67905a7]
  - @opengeni/db@6.13.0
  - @opengeni/contracts@6.13.0
  - @opengeni/config@6.13.0
  - @opengeni/storage@6.13.0
  - @opengeni/network@6.13.0

## 6.12.0

### Patch Changes

- Updated dependencies [64fd53f]
- Updated dependencies [2aa8ba4]
- Updated dependencies [7332869]
- Updated dependencies [34ff418]
- Updated dependencies [d29c500]
- Updated dependencies [831f2ef]
- Updated dependencies [4eb53af]
- Updated dependencies [281af3a]
- Updated dependencies [2117a2d]
- Updated dependencies [a898141]
- Updated dependencies [85622d5]
- Updated dependencies [e9222e0]
- Updated dependencies [f817cf5]
- Updated dependencies [8cc1ddd]
- Updated dependencies [a43ce53]
- Updated dependencies [c63eeb2]
- Updated dependencies [a64e6e4]
- Updated dependencies [3929153]
- Updated dependencies [752da12]
- Updated dependencies [2e1e9c6]
- Updated dependencies [2e749ad]
- Updated dependencies [bd4f53a]
- Updated dependencies [fcdf7de]
- Updated dependencies [bee1e4c]
- Updated dependencies [94360cf]
- Updated dependencies [913e2b4]
- Updated dependencies [f1999bf]
- Updated dependencies [c0b9f88]
- Updated dependencies [00dd24b]
- Updated dependencies [1445841]
  - @opengeni/config@6.12.0
  - @opengeni/contracts@6.12.0
  - @opengeni/db@6.12.0
  - @opengeni/network@6.12.0
  - @opengeni/storage@6.12.0

## 6.11.0

### Minor Changes

- 6abf872: Integration Knowledge sync is fully removed. A migration deletes the leftover Knowledge source sync tasks with their runs, sync state and wakes, and any saved `knowledge_source` facets; Automations no longer show "Sync retired" and the integration facets panel no longer shows "Retired" sources. Native Google Drive and Atlassian source connections left from the old sync stay hidden and inert; the generic connection DELETE still revokes them. Schedules only run agent turns. The native Google Drive and Atlassian source OAuth, callbacks, lifecycle and source routes are gone; Google Drive, OneDrive and Atlassian keep working through their agent-tool connections.

  - Removed internal entry points: `@opengeni/documents/google-drive`, `@opengeni/documents/atlassian` and `@opengeni/contracts/google-drive-native-retirement`. `@opengeni/contracts/knowledge-source-sync-retirement` now exports only `KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE`, and `@opengeni/contracts/atlassian-native-retirement` only the historical tool names.
  - Removed internal `@opengeni/contracts` root exports: `KnowledgeSourceSyncScheduleControl`, `scheduledTaskKnowledgeSource`, `requireScheduledTaskKnowledgeSource` and `knowledgeSourceAgentConfig`.
  - The `OPENGENI_GOOGLE_DRIVE_CLIENT_ID`, `OPENGENI_GOOGLE_DRIVE_CLIENT_SECRET`, `OPENGENI_GOOGLE_DRIVE_SYNC_*`, `OPENGENI_GOOGLE_DRIVE_PROVIDER_*`, `OPENGENI_ATLASSIAN_CLIENT_ID` and `OPENGENI_ATLASSIAN_CLIENT_SECRET` settings are no longer read.
  - Public SDK surface is unchanged until the next major: `browseAtlassianSources`, `saveAtlassianSources`, `setAtlassianLifecycle`, `transitionGoogleDriveLifecycle`, `browseGoogleDriveFacetSource`, `saveGoogleDriveFacetSource`, `disconnectGoogleDriveConnection`, `CreateKnowledgeSourceSyncScheduledTaskRequest`, `agentConfig.knowledgeSource` and `KnowledgeSourceSyncRunSummary` are deprecated. Their routes answer 410, except `disconnectGoogleDriveConnection`, which now revokes through the generic connection DELETE.

### Patch Changes

- Updated dependencies [9bb1b56]
- Updated dependencies [10ee575]
- Updated dependencies [7e92bda]
- Updated dependencies [ee15e95]
- Updated dependencies [71395d6]
- Updated dependencies [8d1edfc]
- Updated dependencies [88de211]
- Updated dependencies [5dabaa2]
- Updated dependencies [80ff42d]
- Updated dependencies [d8e2bbc]
- Updated dependencies [d8e2bbc]
- Updated dependencies [276001c]
- Updated dependencies [336970a]
- Updated dependencies [0e8b3b2]
- Updated dependencies [90b961f]
- Updated dependencies [f12070a]
- Updated dependencies [56801f4]
- Updated dependencies [2a02889]
- Updated dependencies [f21e253]
- Updated dependencies [a505ce8]
- Updated dependencies [9b96f0e]
- Updated dependencies [1ee6ee2]
- Updated dependencies [a2abf51]
- Updated dependencies [06606ef]
- Updated dependencies [8b01834]
- Updated dependencies [d7252be]
- Updated dependencies [b271f6d]
- Updated dependencies [b631728]
- Updated dependencies [217bd09]
- Updated dependencies [8a8864c]
- Updated dependencies [b05587f]
- Updated dependencies [3345899]
- Updated dependencies [b5d8da2]
- Updated dependencies [11550b6]
- Updated dependencies [aa5b122]
- Updated dependencies [5853742]
- Updated dependencies [d96bc4d]
- Updated dependencies [ca69414]
- Updated dependencies [9ea4868]
- Updated dependencies [bb33f35]
- Updated dependencies [a31cd5d]
- Updated dependencies [650e54a]
- Updated dependencies [432bccf]
- Updated dependencies [7ab60df]
- Updated dependencies [e10e748]
- Updated dependencies [1b8dc89]
- Updated dependencies [7d86f8b]
- Updated dependencies [3f64150]
- Updated dependencies [c663db0]
- Updated dependencies [c8c10a8]
- Updated dependencies [386586f]
- Updated dependencies [9420c9b]
- Updated dependencies [99e117e]
- Updated dependencies [ba482ea]
- Updated dependencies [6abf872]
- Updated dependencies [b1b8f58]
- Updated dependencies [9c65c34]
- Updated dependencies [57748cf]
- Updated dependencies [54e9620]
- Updated dependencies [04d36ce]
- Updated dependencies [1a207de]
- Updated dependencies [3ef0bd4]
- Updated dependencies [84647c6]
- Updated dependencies [0b91aac]
- Updated dependencies [a531446]
- Updated dependencies [3b81d9b]
- Updated dependencies [de1210c]
- Updated dependencies [60a67e6]
  - @opengeni/contracts@6.11.0
  - @opengeni/db@6.11.0
  - @opengeni/config@6.11.0
  - @opengeni/storage@6.11.0
  - @opengeni/network@6.11.0

## 6.10.0

### Patch Changes

- b5201d5: Dependency security updates: sharp 0.35.5 (bundled libvips fixes), Electron 44.10.1, @azure/msal-node 7.1.2, undici 6.29.1, @grpc/grpc-js 1.14.7, and patched transitive versions of dompurify, ip-address, js-yaml, proxy-addr, fast-uri, seroval, follow-redirects and body-parser. This clears the critical and most high advisories reported by `bun audit` for server and desktop code.
- Updated dependencies [2caf31f]
- Updated dependencies [c9e5547]
- Updated dependencies [25a0452]
- Updated dependencies [681bbac]
- Updated dependencies [b032ab0]
- Updated dependencies [2e02796]
- Updated dependencies [b5a7db4]
- Updated dependencies [a143aaf]
- Updated dependencies [fb37d99]
- Updated dependencies [4fc9529]
- Updated dependencies [b5201d5]
- Updated dependencies [b089060]
- Updated dependencies [6674146]
- Updated dependencies [116acad]
- Updated dependencies [e551a50]
- Updated dependencies [f45ab2f]
- Updated dependencies [9cf9b58]
- Updated dependencies [d717b72]
  - @opengeni/db@6.10.0
  - @opengeni/contracts@6.10.0
  - @opengeni/config@6.10.0
  - @opengeni/network@6.10.0
  - @opengeni/storage@6.10.0

## 6.9.0

### Patch Changes

- Updated dependencies [ff8b164]
- Updated dependencies [8572155]
- Updated dependencies [54bf495]
  - @opengeni/db@6.9.0
  - @opengeni/contracts@6.9.0
  - @opengeni/config@6.9.0
  - @opengeni/storage@6.9.0
  - @opengeni/network@6.9.0

## 6.8.0

### Patch Changes

- Updated dependencies [58b04d1]
- Updated dependencies [fbb70bc]
- Updated dependencies [feaecf8]
  - @opengeni/contracts@6.8.0
  - @opengeni/db@6.8.0
  - @opengeni/config@6.8.0
  - @opengeni/storage@6.8.0
  - @opengeni/network@6.8.0

## 6.7.0

### Patch Changes

- Updated dependencies [c08233e]
- Updated dependencies [e764a94]
- Updated dependencies [b0736b7]
- Updated dependencies [57237db]
- Updated dependencies [cf35731]
- Updated dependencies [af08d2a]
- Updated dependencies [d7a740f]
- Updated dependencies [4a7da4c]
  - @opengeni/db@6.7.0
  - @opengeni/contracts@6.7.0
  - @opengeni/config@6.7.0
  - @opengeni/storage@6.7.0
  - @opengeni/network@6.7.0

## 6.6.0

### Patch Changes

- Updated dependencies [3d82830]
- Updated dependencies [fb49abf]
- Updated dependencies [2c76a2a]
- Updated dependencies [80eb21d]
- Updated dependencies [09bc485]
- Updated dependencies [2e72a00]
- Updated dependencies [029497c]
- Updated dependencies [3cb05f9]
- Updated dependencies [c0ba1cc]
  - @opengeni/config@6.6.0
  - @opengeni/db@6.6.0
  - @opengeni/contracts@6.6.0
  - @opengeni/storage@6.6.0
  - @opengeni/network@6.6.0

## 6.5.1

### Patch Changes

- Updated dependencies [4e4f77e]
- Updated dependencies [e797d94]
- Updated dependencies [4b67778]
- Updated dependencies [7de2adf]
- Updated dependencies [89eabf0]
- Updated dependencies [f1998df]
- Updated dependencies [564efe9]
- Updated dependencies [6bdd4d0]
- Updated dependencies [89eabf0]
- Updated dependencies [3f9ef93]
- Updated dependencies [02e68d1]
- Updated dependencies [ebfd447]
- Updated dependencies [7a9c492]
- Updated dependencies [468e8c3]
- Updated dependencies [d5ce7de]
- Updated dependencies [e4484f1]
- Updated dependencies [7f3d037]
- Updated dependencies [c649c2e]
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
- Updated dependencies [a8d1310]
- Updated dependencies [7b0f510]
- Updated dependencies [c314c95]
- Updated dependencies [707c444]
- Updated dependencies [27ac6cd]
- Updated dependencies [f866a11]
- Updated dependencies [4682263]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [abb4af1]
- Updated dependencies [86e35f1]
- Updated dependencies [0f7f559]
  - @opengeni/db@6.5.0
  - @opengeni/contracts@6.5.0
  - @opengeni/config@6.5.0
  - @opengeni/storage@6.5.0
  - @opengeni/network@6.5.0

## 6.4.0

### Patch Changes

- cfce969: Integration Knowledge sync is retired. Integrations give agents tools and access; for recurring work, create an ordinary agent schedule that uses the integration's tools.

  - Google Drive and OneDrive no longer offer a "Knowledge source" (`drive-content`) facet. Configuring a `knowledge_source` facet, or browsing or saving a source, returns 410.
  - Creating a schedule with `agentConfig.knowledgeSource`, or changing a saved task's source, returns 410.
  - Saved source tasks (a `knowledge_source_sync` action or `agentConfig.knowledgeSource`) for any provider now read as retired. Fires, manual runs and resume are refused, and queued runs fail with `knowledge_source_sync_retired`. Google Drive and Atlassian tasks keep their existing retirement reasons. You can still read and delete these tasks.
  - The worker no longer contains the source sync workflow, its activities, or the `knowledge_source_fetch` and `knowledge_source_read` attempt tools.
  - New in `@opengeni/contracts/knowledge-source-sync-retirement`: `retiredKnowledgeSourceSyncTask`, `isRetiredKnowledgeSourceSyncTask` and the shared retirement reasons. `isRetiredNativeGoogleDriveTask` and `isRetiredNativeAtlassianTask` are deprecated.
  - Imported Documents, Knowledge entries, source provenance and run history stay readable. Public schemas and SDK types are unchanged, and no data or tables are removed.

- Updated dependencies [1f918a4]
- Updated dependencies [106652b]
- Updated dependencies [000c023]
- Updated dependencies [bc5c6d5]
- Updated dependencies [f13df88]
- Updated dependencies [7a9dc90]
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
- Updated dependencies [b3cc70d]
- Updated dependencies [53f851d]
- Updated dependencies [237329e]
- Updated dependencies [8a7d1c8]
- Updated dependencies [bf3cf84]
- Updated dependencies [3c16116]
- Updated dependencies [5ebed12]
- Updated dependencies [4a48589]
- Updated dependencies [cdb9d27]
- Updated dependencies [1e98c19]
- Updated dependencies [cfce969]
- Updated dependencies [df44bd8]
- Updated dependencies [4bd54f1]
- Updated dependencies [67f4f3e]
- Updated dependencies [3b9a997]
- Updated dependencies [1efa378]
- Updated dependencies [237329e]
- Updated dependencies [ed0ba73]
- Updated dependencies [e9e5640]
- Updated dependencies [af8a173]
  - @opengeni/contracts@6.4.0
  - @opengeni/db@6.4.0
  - @opengeni/config@6.4.0
  - @opengeni/storage@6.4.0
  - @opengeni/network@6.4.0

## 6.3.1

### Patch Changes

- Updated dependencies [d5db2de]
- Updated dependencies [d91058a]
- Updated dependencies [b5c112c]
- Updated dependencies [32bc3e9]
- Updated dependencies [c2e0db6]
- Updated dependencies [923c161]
- Updated dependencies [e104fbb]
- Updated dependencies [ced76d5]
- Updated dependencies [40b79c9]
- Updated dependencies [d872b12]
- Updated dependencies [64beb77]
- Updated dependencies [c35704f]
- Updated dependencies [98542ad]
- Updated dependencies [008d073]
- Updated dependencies [d0295f8]
- Updated dependencies [e8b24d1]
- Updated dependencies [99159e9]
- Updated dependencies [f4ad926]
- Updated dependencies [e53c5ad]
- Updated dependencies [83520e5]
- Updated dependencies [a550481]
- Updated dependencies [278ad58]
- Updated dependencies [59d708c]
- Updated dependencies [79605f2]
- Updated dependencies [af8fb16]
- Updated dependencies [bb16142]
- Updated dependencies [94ba6a2]
- Updated dependencies [3a47d0b]
- Updated dependencies [139a2be]
- Updated dependencies [1afdda0]
  - @opengeni/contracts@6.3.0
  - @opengeni/db@6.3.0
  - @opengeni/config@6.3.0
  - @opengeni/storage@6.3.0
  - @opengeni/network@6.3.0

## 6.2.1

### Patch Changes

- Updated dependencies [cbfd911]
- Updated dependencies [7c94b6e]
- Updated dependencies [7af3643]
  - @opengeni/contracts@6.2.0
  - @opengeni/db@6.2.0
  - @opengeni/config@6.2.0
  - @opengeni/storage@6.2.0
  - @opengeni/network@6.2.0

## 6.1.1

### Patch Changes

- Updated dependencies [0422c7b]
- Updated dependencies [9f02c05]
- Updated dependencies [6573dc7]
- Updated dependencies [9cf4bc0]
  - @opengeni/contracts@6.1.0
  - @opengeni/db@6.1.0
  - @opengeni/config@6.1.0
  - @opengeni/storage@6.1.0
  - @opengeni/network@6.1.0

## 6.0.2

### Minor Changes

- f6c6c0f: EU-only inference covers side features. Web search, image and video
  generation, live voice, transcription, Knowledge embeddings and decision
  models each have residency records; under EU only routes with an EU record
  run, nothing falls back outside the EU, and switched-off features report
  `region_restricted` (shown as "Not supported in EU"). Operators declare EU
  routes with `OPENGENI_SIDE_FEATURE_RESIDENCY_JSON`, each for the one endpoint
  (and, for Azure voice and transcription, the one deployment) it describes; a
  declaration missing that deployment leaves the route unknown with a warning
  rather than failing boot. Usage events record where each call ran. Under EU
  the model transport admits only tools Opengeni executes itself.

### Patch Changes

- 3742a21: Knowledge embeddings can run on an Azure OpenAI resource that has key sign-in turned off. Set `OPENGENI_DOCUMENT_EMBEDDING_AUTH=deployment_identity` with the resource's v1 base URL in `OPENGENI_DOCUMENT_EMBEDDING_BASE_URL` and the embedding deployment's name as the model, and requests are signed with a cached Microsoft Entra token for the deployment's own identity. A rejected token is dropped so the next request signs in again. Without a usable identity or base URL, embeddings report themselves unavailable and no other key is tried. `OpenAIEmbeddingProvider` and `OpenAICurationProvider` accept an access-token function in place of a static key.
- 7148073: Tool search finds tools by meaning and loads everything a search asks for. When the deployment has a document embedding model, each request in a query is ranked by meaning as well as keywords, and the rankings are fused into the candidate list; tool vectors are computed once per process. With a decision model, every search that is not purely tool names is judged over those candidates, every tool judged to belong to the requested actions is loaded without a fixed cap, and the next candidates are listed when the choice is unclear. Without one, the best candidate for each request is loaded and the others are listed on every route, so a search never comes back empty while candidates exist. The keyword strong-match shortcut past the decision model is removed, a decision model gets 5 seconds before search continues without it, and a name written with a dot or underscores now resolves to the one shortened digest alias it denotes instead of every alias that shares its prefix.
- Updated dependencies [e1ebd25]
- Updated dependencies [b1cffc3]
- Updated dependencies [83ed5c0]
- Updated dependencies [073127d]
- Updated dependencies [44ba53b]
- Updated dependencies [9a450e3]
- Updated dependencies [202e3fd]
- Updated dependencies [c7e16f0]
- Updated dependencies [d4fd76d]
- Updated dependencies [f385091]
- Updated dependencies [7a5395e]
- Updated dependencies [d8a1b83]
- Updated dependencies [aa6b340]
- Updated dependencies [df7dd0d]
- Updated dependencies [12b773f]
- Updated dependencies [050ca2f]
- Updated dependencies [86c3295]
- Updated dependencies [7f627c9]
- Updated dependencies [3742a21]
- Updated dependencies [e8bc121]
- Updated dependencies [ecc876a]
- Updated dependencies [f6c6c0f]
- Updated dependencies [dfc7190]
- Updated dependencies [7bb4ea9]
- Updated dependencies [ad1dc82]
- Updated dependencies [09972b5]
- Updated dependencies [54f07b1]
- Updated dependencies [f249828]
- Updated dependencies [a6004c8]
- Updated dependencies [cebc433]
- Updated dependencies [ac9aeba]
- Updated dependencies [0ba40f0]
- Updated dependencies [28a87b9]
- Updated dependencies [449bcae]
- Updated dependencies [37538aa]
- Updated dependencies [6e33a98]
- Updated dependencies [d9df3db]
- Updated dependencies [c6ba725]
- Updated dependencies [5a3ed41]
- Updated dependencies [a02dca4]
- Updated dependencies [a1a060b]
- Updated dependencies [60c6c56]
- Updated dependencies [177de8d]
- Updated dependencies [8e0b7e2]
- Updated dependencies [840d3fc]
- Updated dependencies [d166d88]
- Updated dependencies [047bf8c]
- Updated dependencies [f74d748]
- Updated dependencies [66d1e08]
- Updated dependencies [6c5a6b5]
- Updated dependencies [a133a9d]
- Updated dependencies [676426c]
- Updated dependencies [21856c5]
- Updated dependencies [4b0dd0b]
- Updated dependencies [3c0113c]
- Updated dependencies [71bcf11]
- Updated dependencies [46f1de4]
- Updated dependencies [942fcc1]
- Updated dependencies [fb41dfd]
- Updated dependencies [31e07a6]
- Updated dependencies [fd80817]
- Updated dependencies [a744c56]
- Updated dependencies [a895f0b]
- Updated dependencies [b0f7062]
- Updated dependencies [670913f]
- Updated dependencies [3aaf6ed]
- Updated dependencies [0f77b2d]
- Updated dependencies [77f483f]
- Updated dependencies [e4f699c]
- Updated dependencies [a1e75dc]
- Updated dependencies [5c4f5b0]
- Updated dependencies [ac2e841]
- Updated dependencies [067d06b]
- Updated dependencies [5cab358]
- Updated dependencies [35387c2]
- Updated dependencies [af0437b]
- Updated dependencies [149a15c]
  - @opengeni/contracts@6.0.0
  - @opengeni/db@6.0.0
  - @opengeni/config@6.0.0
  - @opengeni/storage@6.0.0
  - @opengeni/network@6.0.0

## 5.5.1

### Patch Changes

- Updated dependencies [23fb6ef]
- Updated dependencies [f23588a]
- Updated dependencies [1600e2d]
- Updated dependencies [e555018]
- Updated dependencies [22b129b]
- Updated dependencies [093b9e2]
- Updated dependencies [a4b57e6]
- Updated dependencies [b2e3119]
- Updated dependencies [c09ae08]
- Updated dependencies [729329e]
- Updated dependencies [e473f84]
- Updated dependencies [4a86d4d]
- Updated dependencies [220c431]
- Updated dependencies [d569481]
- Updated dependencies [8382bdb]
- Updated dependencies [9e8fb2f]
- Updated dependencies [83bd1e4]
- Updated dependencies [fbcc3cd]
- Updated dependencies [18c7cfa]
- Updated dependencies [b1673ab]
- Updated dependencies [b56bf3f]
- Updated dependencies [031e173]
- Updated dependencies [81502bb]
- Updated dependencies [d450fe5]
- Updated dependencies [9c8a5d5]
  - @opengeni/contracts@5.5.0
  - @opengeni/db@5.5.0
  - @opengeni/config@5.5.0
  - @opengeni/storage@5.5.0

## 5.4.2

### Patch Changes

- Updated dependencies [931325b]
- Updated dependencies [23e7e1e]
- Updated dependencies [d649005]
- Updated dependencies [5aa883b]
- Updated dependencies [f884a9b]
- Updated dependencies [a57cfa8]
- Updated dependencies [8a13aa9]
- Updated dependencies [4488c59]
- Updated dependencies [5a48fe7]
- Updated dependencies [3ee89da]
- Updated dependencies [2408444]
- Updated dependencies [f6298be]
- Updated dependencies [58d272f]
- Updated dependencies [4024f23]
- Updated dependencies [0b76a0a]
- Updated dependencies [801743c]
- Updated dependencies [01188c9]
- Updated dependencies [7ba1be6]
- Updated dependencies [995c16f]
- Updated dependencies [53e1fe5]
- Updated dependencies [f721495]
- Updated dependencies [d30a243]
- Updated dependencies [659f5a4]
- Updated dependencies [5b9feb9]
- Updated dependencies [de7087a]
- Updated dependencies [cb15454]
- Updated dependencies [a8b429e]
- Updated dependencies [57cfc37]
- Updated dependencies [f20b8fb]
- Updated dependencies [96502c5]
- Updated dependencies [51915c3]
- Updated dependencies [5f332c1]
- Updated dependencies [3cd4985]
- Updated dependencies [fd43805]
- Updated dependencies [bd71666]
- Updated dependencies [ba4c9dc]
- Updated dependencies [e4eaded]
- Updated dependencies [24b71c6]
- Updated dependencies [50989e2]
- Updated dependencies [54c2f9e]
- Updated dependencies [936d9e0]
- Updated dependencies [4651b0d]
- Updated dependencies [f5b8289]
- Updated dependencies [b833bfc]
- Updated dependencies [30b9cd2]
  - @opengeni/contracts@5.4.0
  - @opengeni/config@5.4.0
  - @opengeni/db@5.4.0
  - @opengeni/storage@5.4.0

## 5.3.1

### Patch Changes

- Updated dependencies [c8ddf55]
- Updated dependencies [de7e142]
- Updated dependencies [e0b3ccf]
- Updated dependencies [1988e97]
- Updated dependencies [0676499]
- Updated dependencies [e7f5d38]
- Updated dependencies [e3782bb]
- Updated dependencies [e1838ff]
- Updated dependencies [ce72530]
- Updated dependencies [4c6bf32]
- Updated dependencies [f3d19a2]
- Updated dependencies [f6f112a]
- Updated dependencies [2dc5e41]
- Updated dependencies [9f6cab2]
- Updated dependencies [6f6c356]
- Updated dependencies [d502ba3]
- Updated dependencies [cccd692]
- Updated dependencies [226bb1d]
- Updated dependencies [3fa5c6e]
- Updated dependencies [d6c7c4a]
- Updated dependencies [bbc8f6d]
- Updated dependencies [392db50]
- Updated dependencies [f6f3ed1]
- Updated dependencies [31bca3c]
- Updated dependencies [41bff65]
- Updated dependencies [6acfbd3]
- Updated dependencies [21e7ecf]
- Updated dependencies [627b2f1]
- Updated dependencies [0854838]
- Updated dependencies [2c34440]
- Updated dependencies [c307566]
- Updated dependencies [1cac78f]
- Updated dependencies [826b002]
- Updated dependencies [4998a79]
- Updated dependencies [baf128f]
- Updated dependencies [4695d41]
- Updated dependencies [1ac6e9d]
- Updated dependencies [d6c7c4a]
- Updated dependencies [fa00bb2]
- Updated dependencies [f9f0607]
- Updated dependencies [a42a3b5]
- Updated dependencies [cc319f3]
- Updated dependencies [3b1d8c1]
- Updated dependencies [3c486ea]
- Updated dependencies [7d419e2]
- Updated dependencies [e5446f1]
- Updated dependencies [83682c3]
- Updated dependencies [efd5e62]
- Updated dependencies [2b72f7c]
- Updated dependencies [a5e68e4]
- Updated dependencies [a9809ee]
- Updated dependencies [acac580]
- Updated dependencies [eafdd84]
- Updated dependencies [f3d19a2]
- Updated dependencies [31c3308]
- Updated dependencies [e509f04]
- Updated dependencies [34f54fe]
- Updated dependencies [4e44f04]
- Updated dependencies [7c9904b]
- Updated dependencies [119f33d]
- Updated dependencies [c194abb]
- Updated dependencies [19d9791]
- Updated dependencies [c665cd4]
- Updated dependencies [0383280]
- Updated dependencies [286058a]
- Updated dependencies [7c02dbd]
  - @opengeni/contracts@5.3.0
  - @opengeni/db@5.3.0
  - @opengeni/config@5.3.0
  - @opengeni/storage@5.3.0

## 5.2.1

### Patch Changes

- Updated dependencies [fb72b9d]
- Updated dependencies [9413acc]
  - @opengeni/db@5.2.0
  - @opengeni/contracts@5.2.0
  - @opengeni/config@5.2.0
  - @opengeni/storage@5.2.0

## 5.1.2

### Patch Changes

- Updated dependencies [4e1a73f]
  - @opengeni/db@5.1.0
  - @opengeni/config@5.1.0
  - @opengeni/contracts@5.1.0
  - @opengeni/storage@5.1.0

## 5.0.2

### Patch Changes

- Updated dependencies [93bd89d]
- Updated dependencies [487bd43]
- Updated dependencies [3f6fd05]
- Updated dependencies [a9d20b3]
- Updated dependencies [2ffad67]
- Updated dependencies [6d29c01]
- Updated dependencies [217ed52]
  - @opengeni/db@5.0.0
  - @opengeni/contracts@5.0.0
  - @opengeni/config@5.0.0
  - @opengeni/storage@5.0.0

## 4.8.0

### Patch Changes

- Updated dependencies [b0d752d]
- Updated dependencies [85fb89e]
- Updated dependencies [e4712be]
- Updated dependencies [238c599]
  - @opengeni/db@4.8.0
  - @opengeni/contracts@4.8.0
  - @opengeni/config@4.8.0
  - @opengeni/storage@4.8.0

## 4.7.2

### Patch Changes

- Updated dependencies [c6499fc]
- Updated dependencies [a6a1dac]
- Updated dependencies [106b430]
- Updated dependencies [8301382]
- Updated dependencies [61ec823]
- Updated dependencies [b3fc68b]
  - @opengeni/contracts@4.7.2
  - @opengeni/db@4.7.2
  - @opengeni/config@4.7.2
  - @opengeni/storage@4.7.2

## 4.7.1

### Patch Changes

- Updated dependencies [2138bba]
  - @opengeni/db@4.7.1
  - @opengeni/config@4.7.1
  - @opengeni/contracts@4.7.1
  - @opengeni/storage@4.7.1

## 4.7.0

### Patch Changes

- Updated dependencies [31ef5b7]
- Updated dependencies [31095f1]
- Updated dependencies [5e3fb3c]
- Updated dependencies [afb32f5]
- Updated dependencies [1ea2039]
- Updated dependencies [7308de5]
- Updated dependencies [b8452ee]
  - @opengeni/db@4.7.0
  - @opengeni/config@4.7.0
  - @opengeni/contracts@4.7.0
  - @opengeni/storage@4.7.0

## 4.6.1

### Patch Changes

- Updated dependencies [d0eb91c]
  - @opengeni/db@4.6.0
  - @opengeni/config@4.6.0
  - @opengeni/contracts@4.6.0
  - @opengeni/storage@4.6.0

## 4.5.0

### Patch Changes

- Updated dependencies [cfefee3]
- Updated dependencies [f838cb7]
- Updated dependencies [1b8ca50]
- Updated dependencies [acbf24e]
- Updated dependencies [bce44cc]
- Updated dependencies [4e8a749]
- Updated dependencies [d0bc2d6]
- Updated dependencies [60e9756]
- Updated dependencies [51d84b7]
  - @opengeni/db@4.5.0
  - @opengeni/config@4.5.0
  - @opengeni/contracts@4.5.0
  - @opengeni/storage@4.5.0

## 4.4.1

### Patch Changes

- Updated dependencies [2677b14]
- Updated dependencies [032d671]
- Updated dependencies [d705817]
- Updated dependencies [e697879]
- Updated dependencies [11e56da]
- Updated dependencies [9ba6486]
- Updated dependencies [eec0cab]
- Updated dependencies [25d1500]
- Updated dependencies [9a3df31]
- Updated dependencies [73a4ad9]
- Updated dependencies [dbc847f]
- Updated dependencies [ec6a821]
- Updated dependencies [d295544]
- Updated dependencies [81a516c]
- Updated dependencies [9c0c6d1]
- Updated dependencies [6282659]
- Updated dependencies [a75f55e]
- Updated dependencies [f4508d6]
- Updated dependencies [f0c2065]
- Updated dependencies [84b1a18]
- Updated dependencies [aa280c9]
  - @opengeni/db@4.4.0
  - @opengeni/contracts@4.4.0
  - @opengeni/config@4.4.0
  - @opengeni/storage@4.4.0

## 4.3.1

### Patch Changes

- Updated dependencies [2d1350b]
- Updated dependencies [cca885b]
- Updated dependencies [29a1d94]
- Updated dependencies [31c6406]
- Updated dependencies [1b1805f]
- Updated dependencies [b1a5fad]
- Updated dependencies [a363a8c]
- Updated dependencies [29a1d94]
- Updated dependencies [3d83bfd]
- Updated dependencies [0e135b2]
- Updated dependencies [03947ed]
- Updated dependencies [5e32e0f]
- Updated dependencies [cd3fdb2]
- Updated dependencies [74f6ab1]
- Updated dependencies [f1fd83b]
- Updated dependencies [659c01a]
- Updated dependencies [b7ee3dc]
- Updated dependencies [f47e3b2]
- Updated dependencies [b8aaefa]
- Updated dependencies [c2cbeae]
- Updated dependencies [2acb52c]
- Updated dependencies [2963eca]
- Updated dependencies [374dd81]
- Updated dependencies [91329fc]
- Updated dependencies [1ce8ea5]
- Updated dependencies [46a2ef3]
- Updated dependencies [579239a]
- Updated dependencies [ffe09c2]
- Updated dependencies [1b57d74]
- Updated dependencies [277c99c]
- Updated dependencies [b20c9b2]
- Updated dependencies [70f0522]
- Updated dependencies [dc9a23b]
- Updated dependencies [a252bf9]
- Updated dependencies [18030c8]
- Updated dependencies [23fed2a]
- Updated dependencies [29a1d94]
- Updated dependencies [95c5219]
- Updated dependencies [eeab39f]
- Updated dependencies [8f66667]
- Updated dependencies [ebdd6dc]
- Updated dependencies [f83cd2a]
- Updated dependencies [4a2e10f]
- Updated dependencies [559eaa8]
- Updated dependencies [00a0865]
- Updated dependencies [e4915c1]
- Updated dependencies [1d62cf3]
- Updated dependencies [6794bf2]
- Updated dependencies [1e63001]
- Updated dependencies [d8289f0]
- Updated dependencies [dc1dd93]
- Updated dependencies [a00e4bb]
- Updated dependencies [16781e5]
- Updated dependencies [0432630]
- Updated dependencies [27a5a89]
- Updated dependencies [7517fbc]
- Updated dependencies [6f150d1]
- Updated dependencies [18030c8]
- Updated dependencies [59a90e2]
- Updated dependencies [9976132]
- Updated dependencies [b45d380]
- Updated dependencies [0cc6b93]
- Updated dependencies [724b529]
- Updated dependencies [bc64dbb]
- Updated dependencies [3915617]
- Updated dependencies [4fadd37]
- Updated dependencies [9508318]
- Updated dependencies [29a1d94]
- Updated dependencies [390562e]
- Updated dependencies [a1265ca]
- Updated dependencies [7b1da5b]
- Updated dependencies [017121f]
- Updated dependencies [d21ada4]
- Updated dependencies [a78e908]
- Updated dependencies [6e61993]
- Updated dependencies [1bc6fe5]
- Updated dependencies [d0c8261]
- Updated dependencies [a82b6a4]
- Updated dependencies [a5d6f8a]
- Updated dependencies [06b8b74]
- Updated dependencies [b95784c]
- Updated dependencies [d6a83bc]
- Updated dependencies [b603f10]
- Updated dependencies [67262de]
- Updated dependencies [e6b2285]
- Updated dependencies [1b76e0d]
  - @opengeni/db@4.3.0
  - @opengeni/config@4.3.0
  - @opengeni/contracts@4.3.0
  - @opengeni/storage@4.3.0

## 4.2.0

### Patch Changes

- Updated dependencies [641e179]
- Updated dependencies [7dcb1d5]
- Updated dependencies [93e20fe]
- Updated dependencies [641e179]
- Updated dependencies [507caf7]
- Updated dependencies [e018445]
- Updated dependencies [b8d5b64]
- Updated dependencies [a336e51]
- Updated dependencies [5715a3e]
- Updated dependencies [523bac6]
- Updated dependencies [47eeb80]
- Updated dependencies [78bd3fd]
- Updated dependencies [641e179]
- Updated dependencies [32c356f]
- Updated dependencies [641e179]
- Updated dependencies [184167c]
- Updated dependencies [6c603cb]
- Updated dependencies [fd7e63f]
- Updated dependencies [ac63730]
- Updated dependencies [daec93b]
  - @opengeni/db@4.2.0
  - @opengeni/contracts@4.2.0
  - @opengeni/config@4.2.0
  - @opengeni/storage@4.2.0

## 4.1.3

### Patch Changes

- Updated dependencies [175f595]
  - @opengeni/db@4.1.2
  - @opengeni/config@4.1.2
  - @opengeni/contracts@4.1.2
  - @opengeni/storage@4.1.2

## 4.1.1

### Patch Changes

- Updated dependencies [a254a76]
- Updated dependencies [afff3f9]
- Updated dependencies [cf899f4]
- Updated dependencies [7837e4f]
- Updated dependencies [57e3a3e]
- Updated dependencies [f20f60c]
- Updated dependencies [9be9a82]
  - @opengeni/db@4.1.0
  - @opengeni/contracts@4.1.0
  - @opengeni/config@4.1.0
  - @opengeni/storage@4.1.0

## 4.0.4

### Patch Changes

- Updated dependencies [e7113e3]
- Updated dependencies [fb0a25f]
- Updated dependencies [b5fe653]
- Updated dependencies [1e2ebb6]
- Updated dependencies [e428801]
- Updated dependencies [327d53a]
- Updated dependencies [2f6b8bd]
- Updated dependencies [9482fe0]
- Updated dependencies [2708a32]
- Updated dependencies [2a81601]
- Updated dependencies [f2d5d8b]
- Updated dependencies [903a3f5]
- Updated dependencies [aeea237]
- Updated dependencies [605af85]
- Updated dependencies [d5b0003]
- Updated dependencies [9cc3e18]
- Updated dependencies [4098e67]
- Updated dependencies [62a3815]
- Updated dependencies [85889a5]
- Updated dependencies [eeab688]
- Updated dependencies [bf7a8f7]
- Updated dependencies [0f1ea90]
- Updated dependencies [71dfe30]
- Updated dependencies [f010292]
- Updated dependencies [9fb9db3]
- Updated dependencies [c378f15]
- Updated dependencies [47584d8]
- Updated dependencies [0eab0c8]
- Updated dependencies [c6be5c7]
- Updated dependencies [7931f9c]
- Updated dependencies [79ec9fd]
- Updated dependencies [40b175f]
- Updated dependencies [6384b14]
- Updated dependencies [a34aebb]
- Updated dependencies [5927aae]
- Updated dependencies [ff38f1d]
- Updated dependencies [5632ffc]
- Updated dependencies [790ac6e]
- Updated dependencies [6ab7b55]
- Updated dependencies [3e061d6]
- Updated dependencies [9c61ebd]
- Updated dependencies [a22ed79]
- Updated dependencies [0ce7609]
- Updated dependencies [cc182c7]
- Updated dependencies [a312aaf]
- Updated dependencies [6e15cfe]
- Updated dependencies [2072131]
- Updated dependencies [a2a47b3]
- Updated dependencies [0c82106]
- Updated dependencies [e47c979]
- Updated dependencies [ba9ff31]
- Updated dependencies [eaf6de4]
- Updated dependencies [7b7b2b5]
- Updated dependencies [23fc624]
- Updated dependencies [9ddadf6]
  - @opengeni/contracts@4.0.0
  - @opengeni/db@4.0.0
  - @opengeni/config@4.0.0
  - @opengeni/storage@4.0.0

## 3.4.0

### Patch Changes

- Updated dependencies [28844d8]
- Updated dependencies [ceaf911]
- Updated dependencies [acc2718]
- Updated dependencies [2f370c3]
- Updated dependencies [960fea8]
- Updated dependencies [cac0334]
- Updated dependencies [33bf04d]
- Updated dependencies [ab48465]
- Updated dependencies [8d93488]
- Updated dependencies [c594c1d]
- Updated dependencies [7998676]
- Updated dependencies [7998676]
- Updated dependencies [7998676]
- Updated dependencies [8053c9b]
  - @opengeni/contracts@3.4.0
  - @opengeni/db@3.4.0
  - @opengeni/config@3.4.0
  - @opengeni/storage@3.4.0

## 3.3.0

### Patch Changes

- Updated dependencies [38ac98e]
  - @opengeni/contracts@3.3.0
  - @opengeni/db@3.3.0
  - @opengeni/config@3.3.0
  - @opengeni/storage@3.3.0

## 3.2.2

### Patch Changes

- Updated dependencies [5af5889]
- Updated dependencies [a0c35a1]
- Updated dependencies [7e50b4a]
- Updated dependencies [a0c35a1]
- Updated dependencies [a0c35a1]
- Updated dependencies [a0c35a1]
  - @opengeni/db@3.2.0
  - @opengeni/config@3.2.0
  - @opengeni/contracts@3.2.0
  - @opengeni/storage@3.2.0

## 3.1.2

### Patch Changes

- Updated dependencies [17d61c6]
- Updated dependencies [2bdc71f]
- Updated dependencies [1e67711]
- Updated dependencies [0bdb953]
- Updated dependencies [79af429]
- Updated dependencies [877c70d]
- Updated dependencies [86df483]
  - @opengeni/db@3.1.0
  - @opengeni/contracts@3.1.0
  - @opengeni/config@3.1.0
  - @opengeni/storage@3.1.0

## 3.0.0

### Patch Changes

- Updated dependencies [99ab991]
- Updated dependencies [2fef158]
- Updated dependencies [b5a790a]
- Updated dependencies [1e4bed2]
- Updated dependencies [b0f5351]
- Updated dependencies [501bb83]
- Updated dependencies [dfb3ef7]
- Updated dependencies [5087e5d]
- Updated dependencies [03ff7a1]
- Updated dependencies [0031661]
- Updated dependencies [664368a]
- Updated dependencies [2077293]
- Updated dependencies [db3efc5]
- Updated dependencies [6339cec]
- Updated dependencies [957f6ee]
- Updated dependencies [6339cec]
- Updated dependencies [6339cec]
- Updated dependencies [37169cd]
- Updated dependencies [ae3a892]
- Updated dependencies [d367818]
- Updated dependencies [76c6a73]
  - @opengeni/db@3.0.0
  - @opengeni/contracts@3.0.0
  - @opengeni/config@3.0.0
  - @opengeni/storage@3.0.0

## 2.0.1

### Patch Changes

- Updated dependencies [dfc66e9]
- Updated dependencies [a9052e9]
- Updated dependencies [2ea5f7b]
- Updated dependencies [f2ffb76]
  - @opengeni/db@2.0.1
  - @opengeni/contracts@2.0.1
  - @opengeni/config@2.0.1
  - @opengeni/storage@2.0.1

## 2.0.0

### Patch Changes

- b55185c: Knowledge indexing stays idle when no document embedding credential is configured. Before, every queued Knowledge revision was claimed, failed before reaching the provider and retried on backoff forever, so the 15-second maintenance check always reported work and started a workflow each tick. Now the check reports no work and logs one warning, the indexing activity claims nothing, and queued revisions keep their place and index as soon as a credential is configured.
- Updated dependencies [fc57bd2]
- Updated dependencies [04ebc42]
- Updated dependencies [dbb2cb6]
- Updated dependencies [e03f1ff]
- Updated dependencies [c2f4153]
- Updated dependencies [d4c17b3]
- Updated dependencies [de2d721]
- Updated dependencies [35fb6fd]
- Updated dependencies [7ae7683]
- Updated dependencies [931ac51]
- Updated dependencies [055015d]
- Updated dependencies [1ee99c1]
- Updated dependencies [1756cfe]
- Updated dependencies [262e6b5]
- Updated dependencies [40e2542]
- Updated dependencies [90f297f]
- Updated dependencies [6861501]
- Updated dependencies [cd6bf1d]
- Updated dependencies [91c7c0e]
- Updated dependencies [e8a3d83]
- Updated dependencies [69a3f42]
- Updated dependencies [f86c658]
- Updated dependencies [ab1ea00]
- Updated dependencies [35fb6fd]
- Updated dependencies [f5ad69f]
- Updated dependencies [bfed4f1]
- Updated dependencies [4532435]
- Updated dependencies [92b6aef]
- Updated dependencies [851cbdc]
- Updated dependencies [efb4c0c]
- Updated dependencies [590e42a]
- Updated dependencies [7e59f42]
- Updated dependencies [e112198]
- Updated dependencies [17b262f]
- Updated dependencies [124bf22]
- Updated dependencies [c9f2c11]
- Updated dependencies [f96605f]
- Updated dependencies [715e812]
- Updated dependencies [496ce55]
- Updated dependencies [4943abb]
- Updated dependencies [5b31ec7]
- Updated dependencies [3822e5f]
- Updated dependencies [3962da3]
- Updated dependencies [a90e943]
- Updated dependencies [e656292]
- Updated dependencies [c4dd318]
- Updated dependencies [4192cb9]
- Updated dependencies [225fcfc]
- Updated dependencies [4c42f16]
- Updated dependencies [adf96dc]
- Updated dependencies [bc599cc]
- Updated dependencies [aeabfec]
- Updated dependencies [129ead3]
- Updated dependencies [ce7b403]
- Updated dependencies [f0244af]
- Updated dependencies [445baf4]
- Updated dependencies [7ae7683]
- Updated dependencies [5b4a738]
- Updated dependencies [9712020]
- Updated dependencies [5baab79]
- Updated dependencies [3e00c37]
- Updated dependencies [b061e43]
- Updated dependencies [17374c1]
- Updated dependencies [334c470]
- Updated dependencies [296e862]
- Updated dependencies [96d7167]
- Updated dependencies [f7d53b2]
- Updated dependencies [9a84080]
- Updated dependencies [c13d080]
- Updated dependencies [0a743b9]
- Updated dependencies [c878320]
- Updated dependencies [061ae01]
- Updated dependencies [810d1d9]
- Updated dependencies [8e7cb8d]
- Updated dependencies [6313dd8]
- Updated dependencies [945490f]
- Updated dependencies [4d8eb5e]
- Updated dependencies [8e878ac]
- Updated dependencies [757c3d5]
- Updated dependencies [c502add]
- Updated dependencies [0001298]
- Updated dependencies [72b0312]
- Updated dependencies [9701372]
- Updated dependencies [bc40348]
- Updated dependencies [4e4507c]
- Updated dependencies [5eb1c32]
- Updated dependencies [da01634]
- Updated dependencies [ab3306a]
- Updated dependencies [0152516]
- Updated dependencies [4cb80a9]
- Updated dependencies [9ffe528]
- Updated dependencies [c7f468c]
- Updated dependencies [4435af0]
- Updated dependencies [560acdd]
- Updated dependencies [259d77e]
- Updated dependencies [eb68b58]
- Updated dependencies [86797dd]
- Updated dependencies [6b506e5]
- Updated dependencies [945c247]
- Updated dependencies [906d3c2]
- Updated dependencies [38b1ba1]
- Updated dependencies [1da17d9]
- Updated dependencies [6960770]
- Updated dependencies [4c73e2e]
- Updated dependencies [9a252af]
- Updated dependencies [7b825ec]
- Updated dependencies [a4f19c2]
- Updated dependencies [3426850]
- Updated dependencies [412671a]
- Updated dependencies [55eb9b0]
- Updated dependencies [63bf721]
- Updated dependencies [bd61cb7]
- Updated dependencies [d060b10]
- Updated dependencies [3a4a435]
- Updated dependencies [83af41e]
- Updated dependencies [ae01a91]
- Updated dependencies [14343e4]
- Updated dependencies [2b8ee21]
- Updated dependencies [78c28ca]
- Updated dependencies [71c42bf]
- Updated dependencies [9a7c8fe]
- Updated dependencies [5d42a57]
- Updated dependencies [a9f5b24]
- Updated dependencies [a390b9e]
- Updated dependencies [7b51a1a]
- Updated dependencies [10624f7]
- Updated dependencies [2fb5ec6]
- Updated dependencies [feb1737]
- Updated dependencies [6861501]
- Updated dependencies [a81a567]
- Updated dependencies [6861501]
- Updated dependencies [6861501]
- Updated dependencies [d2abf63]
- Updated dependencies [322f26c]
- Updated dependencies [945c247]
- Updated dependencies [d1796f9]
- Updated dependencies [e8c3557]
- Updated dependencies [5cdfbaa]
- Updated dependencies [7926f10]
- Updated dependencies [1041a61]
- Updated dependencies [5cb6d71]
- Updated dependencies [732a788]
- Updated dependencies [8cf9e0a]
- Updated dependencies [132684f]
- Updated dependencies [726bdc1]
- Updated dependencies [11779ba]
- Updated dependencies [dde17a8]
- Updated dependencies [66b3026]
- Updated dependencies [844c089]
- Updated dependencies [6d97d6a]
- Updated dependencies [bc1f47f]
- Updated dependencies [3179009]
- Updated dependencies [a9a0395]
- Updated dependencies [7ce535f]
- Updated dependencies [d7be9e8]
- Updated dependencies [2be8529]
- Updated dependencies [340472b]
- Updated dependencies [90561db]
- Updated dependencies [35fb6fd]
- Updated dependencies [df83216]
- Updated dependencies [35fb6fd]
- Updated dependencies [ab4378c]
- Updated dependencies [733f01d]
- Updated dependencies [0613dca]
- Updated dependencies [f7c7eec]
- Updated dependencies [ce61681]
- Updated dependencies [d94b666]
- Updated dependencies [43f9b03]
- Updated dependencies [347b581]
- Updated dependencies [35fb6fd]
- Updated dependencies [35fb6fd]
- Updated dependencies [35fb6fd]
- Updated dependencies [b6ce509]
- Updated dependencies [35fb6fd]
- Updated dependencies [1727b17]
- Updated dependencies [a34d8f5]
- Updated dependencies [35fb6fd]
- Updated dependencies [fe01a43]
- Updated dependencies [35fb6fd]
- Updated dependencies [9975001]
- Updated dependencies [35fb6fd]
- Updated dependencies [5a4a742]
- Updated dependencies [8906166]
- Updated dependencies [1382728]
- Updated dependencies [2889108]
- Updated dependencies [7bf1a02]
- Updated dependencies [a13bf1a]
- Updated dependencies [443ac28]
- Updated dependencies [4750ce7]
- Updated dependencies [51c2be9]
- Updated dependencies [4e19def]
- Updated dependencies [4b568b4]
- Updated dependencies [d7b947e]
- Updated dependencies [e8a5b0a]
- Updated dependencies [a91718c]
- Updated dependencies [c245c16]
  - @opengeni/contracts@2.0.0
  - @opengeni/config@2.0.0
  - @opengeni/db@2.0.0
  - @opengeni/storage@2.0.0

## 1.4.4

### Patch Changes

- Updated dependencies [db21f93]
- Updated dependencies [6384dbd]
  - @opengeni/db@1.4.4
  - @opengeni/contracts@1.4.4
  - @opengeni/config@1.4.4
  - @opengeni/storage@1.4.4

## 1.4.3

### Patch Changes

- Updated dependencies [1a05862]
  - @opengeni/config@1.4.3
  - @opengeni/db@1.4.3
  - @opengeni/storage@1.4.3
  - @opengeni/contracts@1.4.3

## 1.4.2

### Patch Changes

- @opengeni/config@1.4.2
- @opengeni/contracts@1.4.2
- @opengeni/db@1.4.2
- @opengeni/storage@1.4.2

## 1.4.1

### Patch Changes

- Updated dependencies [fe1f64d]
- Updated dependencies [9145bad]
- Updated dependencies [e6d35b9]
- Updated dependencies [55bddfe]
- Updated dependencies [f290348]
- Updated dependencies [aedc3b9]
  - @opengeni/db@1.4.1
  - @opengeni/contracts@1.4.1
  - @opengeni/config@1.4.1
  - @opengeni/storage@1.4.1

## 1.4.0

### Patch Changes

- Updated dependencies [bd9521c]
- Updated dependencies [664eabf]
- Updated dependencies [08ce841]
- Updated dependencies [673bb53]
- Updated dependencies [5451b38]
- Updated dependencies [36ff885]
- Updated dependencies [2a65d6e]
  - @opengeni/contracts@1.4.0
  - @opengeni/db@1.4.0
  - @opengeni/config@1.4.0
  - @opengeni/storage@1.4.0

## 1.3.0

### Patch Changes

- Updated dependencies [1670f64]
- Updated dependencies [178b5ae]
- Updated dependencies [414d416]
  - @opengeni/db@1.3.0
  - @opengeni/contracts@1.3.0
  - @opengeni/config@1.3.0
  - @opengeni/storage@1.3.0

## 1.2.0

### Patch Changes

- Updated dependencies [7424e7c]
- Updated dependencies [1033595]
- Updated dependencies [21c8904]
- Updated dependencies [d870f32]
  - @opengeni/db@1.2.0
  - @opengeni/config@1.2.0
  - @opengeni/contracts@1.2.0
  - @opengeni/storage@1.2.0

## 1.1.0

### Patch Changes

- Updated dependencies [5fd6c55]
- Updated dependencies [c600e3a]
- Updated dependencies [f895d19]
- Updated dependencies [411b3b5]
- Updated dependencies [208dec1]
- Updated dependencies [4cd01cd]
  - @opengeni/contracts@1.1.0
  - @opengeni/db@1.1.0
  - @opengeni/config@1.1.0
  - @opengeni/storage@1.1.0

## 1.0.2

### Patch Changes

- Updated dependencies [ee6b145]
- Updated dependencies [6fccfa0]
- Updated dependencies [4476ca7]
- Updated dependencies [e16aa17]
- Updated dependencies [cbe4357]
- Updated dependencies [9925fe2]
  - @opengeni/db@1.0.1
  - @opengeni/contracts@1.0.1
  - @opengeni/config@1.0.1
  - @opengeni/storage@1.0.1

## 1.0.0

### Major Changes

- Reset package versioning: every published `@opengeni/*` package now releases together at one shared version, starting at 1.0.0. Install all `@opengeni` packages at the same version. Earlier versions are retired.

## 0.8.44

### Patch Changes

- Updated dependencies [6fee02a]
  - @opengeni/db@6.7.2

## 0.8.43

### Patch Changes

- @opengeni/db@6.7.1

## 0.8.42

### Patch Changes

- Updated dependencies [a0f5728]
- Updated dependencies [aa41b15]
- Updated dependencies [3be5798]
- Updated dependencies [af57cf9]
- Updated dependencies [6ca71f6]
- Updated dependencies [8ce490f]
- Updated dependencies [692a1f5]
- Updated dependencies [fe2aa8c]
- Updated dependencies [a651f55]
- Updated dependencies [e0d4bd4]
- Updated dependencies [c7c09fd]
- Updated dependencies [2f09c54]
- Updated dependencies [303ed6c]
- Updated dependencies [9ca494c]
- Updated dependencies [3395acc]
- Updated dependencies [18216d2]
- Updated dependencies [746464c]
- Updated dependencies [fa0a9ef]
- Updated dependencies [6fc73e3]
- Updated dependencies [6cdc0aa]
- Updated dependencies [b32b5f6]
- Updated dependencies [0fba21e]
- Updated dependencies [97d4f07]
- Updated dependencies [14e95e9]
- Updated dependencies [8323e90]
- Updated dependencies [8f8629d]
  - @opengeni/db@6.7.0
  - @opengeni/contracts@5.8.0
  - @opengeni/config@3.4.0
  - @opengeni/storage@0.2.140

## 0.8.41

### Patch Changes

- Updated dependencies [12ef019]
- Updated dependencies [45e1b4f]
- Updated dependencies [521ae01]
- Updated dependencies [da4ba6f]
- Updated dependencies [697263e]
- Updated dependencies [56584f9]
- Updated dependencies [31e3771]
- Updated dependencies [76ff363]
- Updated dependencies [d2fe11d]
- Updated dependencies [c60d38a]
- Updated dependencies [4a63d4f]
- Updated dependencies [7dc8eaf]
- Updated dependencies [91cc03e]
- Updated dependencies [3b7496e]
- Updated dependencies [c755ff4]
- Updated dependencies [e9b9730]
- Updated dependencies [1133a8e]
- Updated dependencies [351cd79]
- Updated dependencies [cbb3e36]
- Updated dependencies [479ec20]
- Updated dependencies [351cd79]
- Updated dependencies [fcaf518]
- Updated dependencies [70af8bb]
- Updated dependencies [103faae]
- Updated dependencies [3a921bf]
  - @opengeni/contracts@5.7.0
  - @opengeni/db@6.6.0
  - @opengeni/config@3.3.0
  - @opengeni/storage@0.2.139

## 0.8.40

### Patch Changes

- Updated dependencies [3a688de]
- Updated dependencies [5e1175d]
  - @opengeni/db@6.5.0

## 0.8.39

### Patch Changes

- Updated dependencies [e5b0123]
- Updated dependencies [4762e1a]
  - @opengeni/contracts@5.6.0
  - @opengeni/db@6.4.0
  - @opengeni/config@3.2.1
  - @opengeni/storage@0.2.138

## 0.8.38

### Patch Changes

- Updated dependencies [e01fc8e]
- Updated dependencies [a6ff780]
- Updated dependencies [0bbe2e7]
- Updated dependencies [55f1cdd]
- Updated dependencies [45d1301]
- Updated dependencies [45d1301]
- Updated dependencies [fd5fb34]
- Updated dependencies [b45621d]
- Updated dependencies [b45621d]
- Updated dependencies [45d1301]
- Updated dependencies [f874217]
- Updated dependencies [b45621d]
- Updated dependencies [45d1301]
- Updated dependencies [c7bb6f1]
- Updated dependencies [0bbe2e7]
- Updated dependencies [46e3a8e]
- Updated dependencies [3545ca3]
- Updated dependencies [45d1301]
- Updated dependencies [45d1301]
- Updated dependencies [0bbe2e7]
- Updated dependencies [dd6795c]
- Updated dependencies [0bbe2e7]
- Updated dependencies [45d1301]
- Updated dependencies [5b48f00]
- Updated dependencies [5b48f00]
- Updated dependencies [5b48f00]
- Updated dependencies [0bbe2e7]
  - @opengeni/db@6.3.0
  - @opengeni/contracts@5.5.0
  - @opengeni/config@3.2.0
  - @opengeni/storage@0.2.137

## 0.8.37

### Patch Changes

- Updated dependencies [01f50bf]
- Updated dependencies [3f9c757]
- Updated dependencies [378327b]
- Updated dependencies [872391f]
- Updated dependencies [aad6598]
- Updated dependencies [6146167]
- Updated dependencies [e14db2a]
- Updated dependencies [a5e93ba]
- Updated dependencies [3f9c757]
- Updated dependencies [c4d0d1a]
- Updated dependencies [3b58ff8]
- Updated dependencies [9732749]
- Updated dependencies [6f28afd]
- Updated dependencies [32598eb]
- Updated dependencies [a6854a7]
- Updated dependencies [b591ea1]
- Updated dependencies [5ab0b13]
- Updated dependencies [a82657f]
- Updated dependencies [cabfc5e]
- Updated dependencies [f68b176]
- Updated dependencies [8669490]
- Updated dependencies [126a395]
- Updated dependencies [2088678]
- Updated dependencies [8d19289]
- Updated dependencies [7a08660]
- Updated dependencies [57f030c]
- Updated dependencies [3f9c757]
- Updated dependencies [3f9c757]
- Updated dependencies [3f9c757]
- Updated dependencies [f986809]
- Updated dependencies [1ea4c69]
- Updated dependencies [11151c6]
- Updated dependencies [1ffeb7c]
- Updated dependencies [30414a0]
- Updated dependencies [740bebd]
- Updated dependencies [514f8ea]
- Updated dependencies [b28d5fa]
- Updated dependencies [b37af05]
- Updated dependencies [e193b13]
- Updated dependencies [14990d0]
- Updated dependencies [22e8ebf]
- Updated dependencies [b99fd06]
- Updated dependencies [bcd9988]
- Updated dependencies [d1f4724]
- Updated dependencies [6f4be14]
- Updated dependencies [c823664]
  - @opengeni/contracts@5.4.0
  - @opengeni/db@6.2.0
  - @opengeni/config@3.1.1
  - @opengeni/storage@0.2.136

## 0.8.36

### Patch Changes

- Updated dependencies [74e0dfb]
- Updated dependencies [1842911]
- Updated dependencies [585f2c1]
- Updated dependencies [ec707de]
- Updated dependencies [a63a029]
- Updated dependencies [4124c7c]
- Updated dependencies [3aab8f9]
- Updated dependencies [2563950]
  - @opengeni/config@3.1.0
  - @opengeni/contracts@5.3.0
  - @opengeni/db@6.1.1
  - @opengeni/storage@0.2.135

## 0.8.35

### Patch Changes

- Updated dependencies [084616e]
- Updated dependencies [b6d65a1]
- Updated dependencies [1a427e0]
- Updated dependencies [d582db0]
- Updated dependencies [cbb7aa4]
- Updated dependencies [6fd328b]
- Updated dependencies [9b9c6df]
- Updated dependencies [6eb431b]
- Updated dependencies [f11a3e3]
- Updated dependencies [48a8774]
- Updated dependencies [51aa35e]
- Updated dependencies [e422b62]
- Updated dependencies [36e1764]
- Updated dependencies [f2ee81e]
- Updated dependencies [f48191e]
- Updated dependencies [c1756ef]
- Updated dependencies [bd365b7]
  - @opengeni/contracts@5.2.0
  - @opengeni/config@3.0.0
  - @opengeni/db@6.1.0
  - @opengeni/storage@0.2.134

## 0.8.34

### Patch Changes

- Updated dependencies [f4192b2]
  - @opengeni/db@6.0.3

## 0.8.33

### Patch Changes

- Updated dependencies [31cf6ac]
- Updated dependencies [c41aecd]
- Updated dependencies [23f4717]
- Updated dependencies [c41aecd]
- Updated dependencies [7217a79]
  - @opengeni/config@2.1.1
  - @opengeni/contracts@5.1.1
  - @opengeni/db@6.0.2
  - @opengeni/storage@0.2.133

## 0.8.32

### Patch Changes

- Updated dependencies [793a6c9]
- Updated dependencies [d92af11]
- Updated dependencies [f60ca2b]
- Updated dependencies [56ddcfb]
- Updated dependencies [a11d810]
- Updated dependencies [86c710a]
- Updated dependencies [38b9857]
- Updated dependencies [ab3adb3]
- Updated dependencies [2f8bc58]
- Updated dependencies [a11d810]
- Updated dependencies [90e089a]
- Updated dependencies [b1ad0c6]
- Updated dependencies [a463199]
  - @opengeni/config@2.1.0
  - @opengeni/db@6.0.1
  - @opengeni/contracts@5.1.0
  - @opengeni/storage@0.2.132

## 0.8.31

### Patch Changes

- 9d9b94b: Keep the published dependency closure aligned with the updated plugin removal
  contracts. The SDK exposes named removal outcomes and optional preview-token
  confirmation alongside the existing installation-version check.
- Updated dependencies [4ddab4a]
- Updated dependencies [6d0a4de]
- Updated dependencies [59bad3f]
- Updated dependencies [c64a94f]
- Updated dependencies [1c924ed]
- Updated dependencies [c31a951]
- Updated dependencies [f90d628]
- Updated dependencies [348e54d]
- Updated dependencies [aa09567]
- Updated dependencies [d1ab270]
- Updated dependencies [f90d628]
- Updated dependencies [0bf014d]
- Updated dependencies [c702159]
- Updated dependencies [3977932]
- Updated dependencies [f90d628]
- Updated dependencies [c8bb974]
- Updated dependencies [3fa175e]
- Updated dependencies [332a02d]
- Updated dependencies [132b945]
- Updated dependencies [779b16b]
- Updated dependencies [9d5bb1c]
- Updated dependencies [1cb688d]
- Updated dependencies [9d9b94b]
- Updated dependencies [621201d]
- Updated dependencies [e261b39]
- Updated dependencies [f90d628]
- Updated dependencies [a6251eb]
- Updated dependencies [ac006ef]
- Updated dependencies [1bfb6a4]
- Updated dependencies [f90d628]
- Updated dependencies [7e2436a]
- Updated dependencies [0bf014d]
- Updated dependencies [6ed7dfb]
- Updated dependencies [b0a5a54]
- Updated dependencies [1d6e49a]
- Updated dependencies [23d4542]
- Updated dependencies [f90d628]
- Updated dependencies [c2b66d5]
- Updated dependencies [9d9b94b]
- Updated dependencies [c66ba31]
- Updated dependencies [f7c9169]
- Updated dependencies [0ea365c]
  - @opengeni/db@6.0.0
  - @opengeni/contracts@5.0.0
  - @opengeni/config@2.0.0
  - @opengeni/storage@0.2.131

## 0.8.30

### Patch Changes

- Updated dependencies [de5569f]
- Updated dependencies [7746251]
- Updated dependencies [85cafd0]
  - @opengeni/db@5.0.1
  - @opengeni/contracts@4.1.0
  - @opengeni/config@1.2.2
  - @opengeni/storage@0.2.130

## 0.8.29

### Patch Changes

- Updated dependencies [50ac837]
- Updated dependencies [ad9dc2f]
- Updated dependencies [750060c]
- Updated dependencies [71fd840]
- Updated dependencies [da4a85f]
- Updated dependencies [123cf57]
- Updated dependencies [efeaa9c]
  - @opengeni/contracts@4.0.0
  - @opengeni/config@1.2.1
  - @opengeni/db@5.0.0
  - @opengeni/storage@0.2.129

## 0.8.28

### Patch Changes

- Updated dependencies [4e2b59d]
- Updated dependencies [a1bb8db]
- Updated dependencies [4e2b59d]
- Updated dependencies [e41027c]
- Updated dependencies [488a69b]
- Updated dependencies [935af4e]
- Updated dependencies [22a9e4d]
- Updated dependencies [d08dbb6]
  - @opengeni/db@4.4.0
  - @opengeni/contracts@3.1.0
  - @opengeni/config@1.2.0
  - @opengeni/storage@0.2.128

## 0.8.27

### Patch Changes

- Updated dependencies [e1a50ba]
  - @opengeni/storage@0.2.127
  - @opengeni/contracts@3.0.2
  - @opengeni/db@4.3.3
  - @opengeni/config@1.1.2

## 0.8.26

### Patch Changes

- Updated dependencies [a9cc903]
  - @opengeni/db@4.3.2

## 0.8.25

### Patch Changes

- Updated dependencies [6a60a58]
  - @opengeni/db@4.3.1
  - @opengeni/contracts@3.0.1
  - @opengeni/config@1.1.1
  - @opengeni/storage@0.2.126

## 0.8.24

### Patch Changes

- Updated dependencies [cffd21b]
- Updated dependencies [f8be7df]
- Updated dependencies [cffd21b]
  - @opengeni/contracts@3.0.0
  - @opengeni/db@4.3.0
  - @opengeni/config@1.1.0
  - @opengeni/storage@0.2.125

## 0.8.23

### Patch Changes

- Updated dependencies [1b0f4f2]
- Updated dependencies [87fbd92]
- Updated dependencies [5835c27]
- Updated dependencies [eb21b93]
  - @opengeni/contracts@2.15.2
  - @opengeni/db@4.2.2
  - @opengeni/config@1.0.4
  - @opengeni/storage@0.2.124

## 0.8.22

### Patch Changes

- Updated dependencies [068be26]
- Updated dependencies [69924e8]
- Updated dependencies [9233c88]
- Updated dependencies [2fa33e4]
  - @opengeni/contracts@2.15.1
  - @opengeni/db@4.2.1
  - @opengeni/config@1.0.3
  - @opengeni/storage@0.2.123

## 0.8.21

### Patch Changes

- Updated dependencies [231b103]
- Updated dependencies [392c575]
- Updated dependencies [9827c25]
- Updated dependencies [7e73418]
- Updated dependencies [5904fd1]
- Updated dependencies [14dd6fe]
  - @opengeni/db@4.2.0
  - @opengeni/contracts@2.15.0
  - @opengeni/config@1.0.2
  - @opengeni/storage@0.2.122

## 0.8.20

### Patch Changes

- Updated dependencies [22a6704]
- Updated dependencies [4536385]
- Updated dependencies [7dac7e3]
- Updated dependencies [8db607e]
- Updated dependencies [d8b0012]
- Updated dependencies [fa2b99a]
- Updated dependencies [694c1ff]
- Updated dependencies [5cc0aac]
- Updated dependencies [341a7f6]
- Updated dependencies [fa12951]
- Updated dependencies [c1dc59b]
- Updated dependencies [ac7e07c]
- Updated dependencies [cc1bfe0]
- Updated dependencies [1fc0889]
- Updated dependencies [ba9e5a4]
- Updated dependencies [d06450c]
- Updated dependencies [d9dbd5d]
- Updated dependencies [c69ad5f]
- Updated dependencies [123a72a]
- Updated dependencies [1c4b707]
- Updated dependencies [cc1bfe0]
- Updated dependencies [c90f3fc]
- Updated dependencies [414946c]
- Updated dependencies [0c39126]
- Updated dependencies [ba890d1]
- Updated dependencies [0c39126]
- Updated dependencies [b1d479b]
- Updated dependencies [64c7c5c]
- Updated dependencies [6e167eb]
- Updated dependencies [575af5b]
- Updated dependencies [b43a821]
- Updated dependencies [6de9fe3]
- Updated dependencies [732bece]
- Updated dependencies [19c51e2]
- Updated dependencies [baa1c36]
- Updated dependencies [380bba5]
- Updated dependencies [cda46e8]
- Updated dependencies [c1dc59b]
- Updated dependencies [b1d3673]
- Updated dependencies [2fb17fd]
- Updated dependencies [3a29372]
- Updated dependencies [107aa14]
- Updated dependencies [d8a70ec]
- Updated dependencies [0a81cc8]
  - @opengeni/contracts@2.14.0
  - @opengeni/db@4.1.0
  - @opengeni/config@1.0.1
  - @opengeni/storage@0.2.121

## 0.8.19

### Patch Changes

- Updated dependencies [6b65383]
- Updated dependencies [6f84c02]
  - @opengeni/contracts@2.13.0
  - @opengeni/db@4.0.0
  - @opengeni/config@1.0.0
  - @opengeni/storage@0.2.120

## 0.8.18

### Patch Changes

- Updated dependencies [d63ee0f]
- Updated dependencies [b420912]
- Updated dependencies [fab39d2]
  - @opengeni/contracts@2.12.0
  - @opengeni/db@3.9.0
  - @opengeni/config@0.23.3
  - @opengeni/storage@0.2.119

## 0.8.17

### Patch Changes

- Updated dependencies [38de50d]
- Updated dependencies [8b42f58]
- Updated dependencies [0214875]
- Updated dependencies [7c5897f]
- Updated dependencies [e2a668b]
- Updated dependencies [9c45eae]
- Updated dependencies [ae19409]
  - @opengeni/contracts@2.11.1
  - @opengeni/db@3.8.2
  - @opengeni/config@0.23.2
  - @opengeni/storage@0.2.118

## 0.8.16

### Patch Changes

- Updated dependencies [a5ca001]
- Updated dependencies [8f81b57]
  - @opengeni/db@3.8.1
  - @opengeni/contracts@2.11.0
  - @opengeni/config@0.23.1
  - @opengeni/storage@0.2.117

## 0.8.15

### Patch Changes

- Updated dependencies [f5e2dfc]
- Updated dependencies [2d0fad4]
- Updated dependencies [9fe5c5b]
- Updated dependencies [bcacd54]
- Updated dependencies [c356468]
- Updated dependencies [5ef0757]
- Updated dependencies [9af1666]
  - @opengeni/db@3.8.0
  - @opengeni/config@0.23.0
  - @opengeni/contracts@2.10.0
  - @opengeni/storage@0.2.116

## 0.8.14

### Patch Changes

- Updated dependencies [3589136]
  - @opengeni/db@3.7.4

## 0.8.13

### Patch Changes

- Updated dependencies [463c709]
  - @opengeni/db@3.7.3

## 0.8.12

### Patch Changes

- Updated dependencies [59b286a]
- Updated dependencies [3a7fe2f]
- Updated dependencies [4fb337b]
- Updated dependencies [478f572]
- Updated dependencies [5b9acd1]
  - @opengeni/config@0.22.5
  - @opengeni/db@3.7.2
  - @opengeni/contracts@2.9.2
  - @opengeni/storage@0.2.115

## 0.8.11

### Patch Changes

- Updated dependencies [c3b43a5]
- Updated dependencies [fab355b]
- Updated dependencies [b471a90]
- Updated dependencies [e41285f]
- Updated dependencies [1f289a0]
- Updated dependencies [c9ac869]
- Updated dependencies [96624a7]
- Updated dependencies [fab355b]
- Updated dependencies [fab355b]
- Updated dependencies [4bacdd3]
- Updated dependencies [72de39c]
  - @opengeni/db@3.7.1
  - @opengeni/contracts@2.9.1
  - @opengeni/config@0.22.4
  - @opengeni/storage@0.2.114

## 0.8.10

### Patch Changes

- Updated dependencies [699477a]
- Updated dependencies [3ef2488]
- Updated dependencies [ddce5cc]
- Updated dependencies [132c8d3]
- Updated dependencies [88b6b48]
  - @opengeni/contracts@2.9.0
  - @opengeni/db@3.7.0
  - @opengeni/config@0.22.3
  - @opengeni/storage@0.2.113

## 0.8.9

### Patch Changes

- Updated dependencies [551cead]
- Updated dependencies [06fda28]
  - @opengeni/db@3.6.3

## 0.8.8

### Patch Changes

- e4655a7: Make common Documents uploads reliable by replacing ImageMagick-dependent image conversion, shipping Office conversion and local OCR prerequisites in the stock workloads, recognizing ordinary text files with generic MIME types, and surfacing indexing failures during upload.
- Updated dependencies [595939e]
- Updated dependencies [8dc432d]
- Updated dependencies [c705de3]
- Updated dependencies [80d7594]
  - @opengeni/config@0.22.2
  - @opengeni/contracts@2.8.0
  - @opengeni/db@3.6.2
  - @opengeni/storage@0.2.112

## 0.8.7

### Patch Changes

- Updated dependencies [17d253b]
- Updated dependencies [ff4af61]
- Updated dependencies [c116379]
- Updated dependencies [c116379]
  - @opengeni/config@0.22.1
  - @opengeni/db@3.6.1
  - @opengeni/contracts@2.7.1
  - @opengeni/storage@0.2.111

## 0.8.6

### Patch Changes

- Updated dependencies [7238fa4]
  - @opengeni/config@0.22.0
  - @opengeni/contracts@2.7.0
  - @opengeni/db@3.6.0
  - @opengeni/storage@0.2.110

## 0.8.5

### Patch Changes

- Updated dependencies [18afc44]
- Updated dependencies [bc88a28]
- Updated dependencies [3a004ff]
  - @opengeni/db@3.5.2

## 0.8.4

### Patch Changes

- Updated dependencies [da0c2d2]
- Updated dependencies [92f227f]
  - @opengeni/db@3.5.1

## 0.8.3

### Patch Changes

- 9ef491b: Add the Agent Knowledge product surface, Personal workspace knowledge views and defaults, workspace learning-autonomy administration, explicit routing guidance between Memory, Skills, and Workspace instructions, authority-first organization Document search, exact replay-safe confirmed Memory materialization, and the narrower organization identity/mission boundary with richer facts retrieved from organization knowledge.
- Updated dependencies [a7912ea]
- Updated dependencies [d7ab403]
- Updated dependencies [9ef491b]
- Updated dependencies [986f5fe]
- Updated dependencies [03d1c6e]
- Updated dependencies [6e12f3a]
  - @opengeni/config@0.21.0
  - @opengeni/contracts@2.6.0
  - @opengeni/db@3.5.0
  - @opengeni/storage@0.2.109

## 0.8.2

### Patch Changes

- Updated dependencies [76d6396]
- Updated dependencies [b5071cf]
  - @opengeni/contracts@2.5.0
  - @opengeni/db@3.4.0
  - @opengeni/config@0.20.1
  - @opengeni/storage@0.2.108

## 0.8.1

### Patch Changes

- Updated dependencies [8fabf12]
- Updated dependencies [8fabf12]
  - @opengeni/db@3.3.1

## 0.8.0

### Minor Changes

- c5e4684: Expose bounded organization-admin audit APIs and SDK methods for Default-collection backfill runs, operations, workspace receipts, and organization-wide Document authority reclassifications.

### Patch Changes

- Updated dependencies [47b88d3]
- Updated dependencies [d47da57]
- Updated dependencies [c5e4684]
- Updated dependencies [977fa0f]
- Updated dependencies [ba29352]
- Updated dependencies [9d251cb]
- Updated dependencies [dc10a36]
- Updated dependencies [dc6cfff]
  - @opengeni/contracts@2.4.0
  - @opengeni/db@3.3.0
  - @opengeni/config@0.20.0
  - @opengeni/storage@0.2.107

## 0.7.0

### Minor Changes

- b74e557: Add an explicit, replay-safe Document authority-reclassification lifecycle and
  a resumable organization Default-collection backfill. Reclassification requires
  the exact expected authority tuple, updates the Document and every chunk in one
  transaction, and retains immutable before/after receipts. The SDK and API expose
  the account-admin and actor-fenced operations, bounded cursor-paginated receipt
  history, and same-organization portable-personal behavior without making
  collections an authority boundary.

### Patch Changes

- Updated dependencies [1b21135]
- Updated dependencies [f30555c]
- Updated dependencies [4d83368]
- Updated dependencies [47ccfab]
- Updated dependencies [cb116e0]
- Updated dependencies [b74e557]
- Updated dependencies [b2cd0f0]
- Updated dependencies [fc80fdf]
- Updated dependencies [1789977]
- Updated dependencies [4e48785]
- Updated dependencies [e720d3e]
- Updated dependencies [3e3b09a]
- Updated dependencies [64d8d2c]
- Updated dependencies [ad6acbe]
  - @opengeni/contracts@2.3.0
  - @opengeni/db@3.2.0
  - @opengeni/config@0.19.1
  - @opengeni/storage@0.2.106

## 0.6.9

### Patch Changes

- Updated dependencies [4be2055]
- Updated dependencies [4be2055]
- Updated dependencies [4be2055]
- Updated dependencies [1fc235b]
- Updated dependencies [de3f376]
- Updated dependencies [a9cd9e7]
- Updated dependencies [e6ffdc7]
- Updated dependencies [e6ffdc7]
- Updated dependencies [e6ffdc7]
- Updated dependencies [0b3b8df]
- Updated dependencies [bbd19e0]
- Updated dependencies [acd38d1]
- Updated dependencies [e91d89e]
- Updated dependencies [8e2361b]
- Updated dependencies [5d664d8]
- Updated dependencies [45bffc3]
  - @opengeni/config@0.19.0
  - @opengeni/contracts@2.2.0
  - @opengeni/db@3.1.0
  - @opengeni/storage@0.2.105

## 0.6.8

### Patch Changes

- Updated dependencies [b2dd2f7]
- Updated dependencies [ab81e47]
  - @opengeni/db@3.0.1
  - @opengeni/config@0.18.1
  - @opengeni/contracts@2.1.1
  - @opengeni/storage@0.2.104

## 0.6.7

### Patch Changes

- Updated dependencies [3e1ad07]
- Updated dependencies [e57ce11]
- Updated dependencies [438e476]
- Updated dependencies [3825727]
- Updated dependencies [1cd0eb0]
- Updated dependencies [ebb3669]
- Updated dependencies [dc8c73f]
- Updated dependencies [3999dd5]
- Updated dependencies [9b4d5d5]
- Updated dependencies [492fb71]
- Updated dependencies [66593eb]
- Updated dependencies [fbc760e]
- Updated dependencies [650d6f9]
- Updated dependencies [cc2fa1b]
- Updated dependencies [e9ff652]
- Updated dependencies [650d6f9]
- Updated dependencies [fe54954]
- Updated dependencies [f7497fd]
- Updated dependencies [ff011e6]
- Updated dependencies [ba0be3d]
- Updated dependencies [9530e19]
- Updated dependencies [d8ba09d]
- Updated dependencies [72736ef]
- Updated dependencies [5b509be]
- Updated dependencies [6909443]
- Updated dependencies [c7cafb1]
- Updated dependencies [5a651c8]
- Updated dependencies [29a44c2]
- Updated dependencies [c83c590]
- Updated dependencies [48b9f09]
- Updated dependencies [3b6b30e]
  - @opengeni/contracts@2.1.0
  - @opengeni/db@3.0.0
  - @opengeni/config@0.18.0
  - @opengeni/storage@0.2.103

## 0.6.6

### Patch Changes

- f275cc7: Treat a resolved object PUT as the write. Expected-present reads retry not-found. Screenshot history re-resolves from the artifact row instead of a sticky unavailable receipt.
- Updated dependencies [81d2da0]
- Updated dependencies [3e60b2a]
- Updated dependencies [f275cc7]
- Updated dependencies [b230459]
- Updated dependencies [8fa9820]
- Updated dependencies [323db7f]
- Updated dependencies [4f9b2a9]
- Updated dependencies [2a70d94]
- Updated dependencies [18474f1]
- Updated dependencies [c19fad8]
- Updated dependencies [093c17f]
  - @opengeni/config@0.17.1
  - @opengeni/db@2.1.0
  - @opengeni/storage@0.2.102

## 0.6.5

### Patch Changes

- Updated dependencies [5dc88ef]
- Updated dependencies [1c78ed0]
- Updated dependencies [f4afa19]
- Updated dependencies [d581eef]
- Updated dependencies [a7df809]
- Updated dependencies [8583779]
- Updated dependencies [a99ef33]
- Updated dependencies [79ee99b]
- Updated dependencies [368ee6c]
- Updated dependencies [2cb04e0]
- Updated dependencies [f4afa19]
- Updated dependencies [4541ab2]
- Updated dependencies [7bc1cd1]
- Updated dependencies [6d22ab5]
  - @opengeni/db@2.0.0
  - @opengeni/contracts@2.0.0
  - @opengeni/config@0.17.0
  - @opengeni/storage@0.2.101

## 0.6.4

### Patch Changes

- Updated dependencies [a03b86f]
  - @opengeni/db@1.5.0

## 0.6.3

### Patch Changes

- Updated dependencies [0a6c577]
- Updated dependencies [f804057]
- Updated dependencies [6937eaf]
- Updated dependencies [e6c2fee]
- Updated dependencies [b05130a]
- Updated dependencies [418b531]
- Updated dependencies [55e0417]
  - @opengeni/config@0.16.8
  - @opengeni/db@1.4.0
  - @opengeni/storage@0.2.100
  - @opengeni/contracts@1.4.0

## 0.6.2

### Patch Changes

- Updated dependencies [4c2d958]
- Updated dependencies [4c2d958]
- Updated dependencies [4c2d958]
  - @opengeni/contracts@1.3.0
  - @opengeni/db@1.3.0
  - @opengeni/config@0.16.7
  - @opengeni/storage@0.2.99

## 0.6.1

### Patch Changes

- Updated dependencies [a65505d]
  - @opengeni/db@1.2.0

## 0.6.0

### Minor Changes

- c297fc0: Add permission-first Company Brain guidance, Knowledge, proposal, and content-free accepted-turn context inspection surfaces.
- c297fc0: Add permission-first Knowledge search selection facts, pre-window relevance floors, deterministic ranking, search/browse response budgets, exact textual-content deduplication, freshness-aware ordering, revision-fenced cursors, and authorization-rechecked document/chunk traversal links.

### Patch Changes

- Updated dependencies [1aa02d4]
- Updated dependencies [ca75ed9]
- Updated dependencies [c297fc0]
- Updated dependencies [91d5caf]
- Updated dependencies [c297fc0]
- Updated dependencies [c297fc0]
- Updated dependencies [02e21fa]
- Updated dependencies [c297fc0]
- Updated dependencies [987742d]
- Updated dependencies [db758f3]
- Updated dependencies [e9aabaa]
- Updated dependencies [1f860f0]
- Updated dependencies [6a8954f]
- Updated dependencies [c297fc0]
- Updated dependencies [22c0c21]
- Updated dependencies [5cd7b46]
- Updated dependencies [4eb7abd]
- Updated dependencies [89d4ab3]
- Updated dependencies [304462e]
- Updated dependencies [7454580]
- Updated dependencies [16cbd7b]
- Updated dependencies [30ba620]
- Updated dependencies [d168b8f]
- Updated dependencies [6860c5f]
- Updated dependencies [f72563d]
- Updated dependencies [c297fc0]
- Updated dependencies [c297fc0]
- Updated dependencies [6c45ceb]
- Updated dependencies [c297fc0]
- Updated dependencies [ea52ff2]
- Updated dependencies [cac85bc]
  - @opengeni/config@0.16.6
  - @opengeni/contracts@1.2.0
  - @opengeni/db@1.1.0
  - @opengeni/storage@0.2.98

## 0.5.42

### Patch Changes

- Updated dependencies [a551666]
- Updated dependencies [90c0c3e]
- Updated dependencies [9c4e0b8]
- Updated dependencies [e0e0102]
- Updated dependencies [4d1ed07]
- Updated dependencies [ce3b370]
- Updated dependencies [b2af2df]
- Updated dependencies [e9e1016]
- Updated dependencies [d7dfc01]
- Updated dependencies [ec00479]
- Updated dependencies [ffbbf4c]
- Updated dependencies [3843825]
- Updated dependencies [1ab8023]
- Updated dependencies [d34dd9a]
- Updated dependencies [79f57b5]
- Updated dependencies [eeb7cb6]
- Updated dependencies [886682d]
- Updated dependencies [234a5e7]
- Updated dependencies [c3f0598]
- Updated dependencies [d2f172c]
- Updated dependencies [04b1a1f]
- Updated dependencies [c056063]
  - @opengeni/db@1.0.2
  - @opengeni/contracts@1.1.0
  - @opengeni/config@0.16.5
  - @opengeni/storage@0.2.97

## 0.5.41

### Patch Changes

- 448117d: Enforce fresh per-object Google Drive ACL authorization across Knowledge
  retrieval and every file-byte consumer, and project only reauthorized,
  principal-free provider citations.
- Updated dependencies [448117d]
  - @opengeni/contracts@1.0.1
  - @opengeni/db@1.0.1
  - @opengeni/config@0.16.4
  - @opengeni/storage@0.2.96

## 0.5.40

### Patch Changes

- Updated dependencies [083387e]
- Updated dependencies [11913b7]
  - @opengeni/contracts@1.0.0
  - @opengeni/db@1.0.0
  - @opengeni/config@0.16.3
  - @opengeni/storage@0.2.95

## 0.5.39

### Patch Changes

- Updated dependencies [499c70c]
  - @opengeni/db@0.36.1
  - @opengeni/config@0.16.2
  - @opengeni/storage@0.2.94

## 0.5.38

### Patch Changes

- 478d7fe: Add permission-first agent Knowledge search, exact fetch, and cursor-bounded browsing over authorized Documents.
- Updated dependencies [d86610d]
- Updated dependencies [d86610d]
- Updated dependencies [478d7fe]
- Updated dependencies [d86610d]
- Updated dependencies [478d7fe]
- Updated dependencies [478d7fe]
- Updated dependencies [478d7fe]
  - @opengeni/contracts@0.50.0
  - @opengeni/db@0.36.0
  - @opengeni/config@0.16.1
  - @opengeni/storage@0.2.93

## 0.5.37

### Patch Changes

- Updated dependencies [b0b2bed]
  - @opengeni/config@0.16.0
  - @opengeni/contracts@0.49.0
  - @opengeni/db@0.35.1
  - @opengeni/storage@0.2.92

## 0.5.36

### Patch Changes

- Updated dependencies [8beed26]
- Updated dependencies [8beed26]
- Updated dependencies [8beed26]
- Updated dependencies [8beed26]
  - @opengeni/contracts@0.48.0
  - @opengeni/db@0.35.0
  - @opengeni/config@0.15.1
  - @opengeni/storage@0.2.91

## 0.5.35

### Patch Changes

- Updated dependencies [1e78f58]
- Updated dependencies [1c4ac69]
- Updated dependencies [1e78f58]
- Updated dependencies [746bbbe]
- Updated dependencies [9849e25]
- Updated dependencies [1e78f58]
  - @opengeni/config@0.15.0
  - @opengeni/contracts@0.47.0
  - @opengeni/db@0.34.0
  - @opengeni/storage@0.2.90

## 0.5.34

### Patch Changes

- Updated dependencies [3d74340]
  - @opengeni/contracts@0.46.0
  - @opengeni/db@0.33.0
  - @opengeni/config@0.14.1
  - @opengeni/storage@0.2.89

## 0.5.33

### Patch Changes

- Updated dependencies [d2def0c]
- Updated dependencies [5215c0e]
- Updated dependencies [d15d3e8]
- Updated dependencies [d241d13]
- Updated dependencies [3f81608]
- Updated dependencies [733c22f]
- Updated dependencies [42a1242]
  - @opengeni/config@0.14.0
  - @opengeni/contracts@0.45.0
  - @opengeni/db@0.32.0
  - @opengeni/storage@0.2.88

## 0.5.32

### Patch Changes

- Updated dependencies [b57d61f]
- Updated dependencies [5c5ea4a]
  - @opengeni/contracts@0.44.1
  - @opengeni/db@0.31.1
  - @opengeni/config@0.13.2
  - @opengeni/storage@0.2.87

## 0.5.31

### Patch Changes

- ff7203c: Add a read-only Atlassian Jira and Confluence connector with shared OAuth setup, selected-source live agent search and reads, and optional governed knowledge synchronization.
- Updated dependencies [87e9ae6]
- Updated dependencies [8b6803a]
- Updated dependencies [aeb07f4]
- Updated dependencies [ff7203c]
  - @opengeni/config@0.13.1
  - @opengeni/db@0.31.0
  - @opengeni/contracts@0.44.0
  - @opengeni/storage@0.2.86

## 0.5.30

### Patch Changes

- 5fcad0a: Expose an agent-safe checkpointed listing of newly indexed documents with source and provenance metadata.
- Updated dependencies [b46f4de]
- Updated dependencies [2f4ce5e]
- Updated dependencies [d55a093]
- Updated dependencies [7954468]
- Updated dependencies [dcfe6eb]
- Updated dependencies [ad9123b]
- Updated dependencies [31666e2]
- Updated dependencies [bd5514e]
- Updated dependencies [90eea29]
- Updated dependencies [a858835]
- Updated dependencies [5fcad0a]
  - @opengeni/contracts@0.43.0
  - @opengeni/db@0.30.0
  - @opengeni/config@0.13.0
  - @opengeni/storage@0.2.85

## 0.5.29

### Patch Changes

- Updated dependencies [2cd6dce]
  - @opengeni/contracts@0.42.1
  - @opengeni/db@0.29.1
  - @opengeni/config@0.12.10
  - @opengeni/storage@0.2.84

## 0.5.28

### Patch Changes

- Updated dependencies [7b2d5ff]
- Updated dependencies [d1189ba]
  - @opengeni/contracts@0.42.0
  - @opengeni/db@0.29.0
  - @opengeni/config@0.12.9
  - @opengeni/storage@0.2.83

## 0.5.27

### Patch Changes

- Updated dependencies [ef78ecf]
  - @opengeni/contracts@0.41.4
  - @opengeni/config@0.12.8
  - @opengeni/db@0.28.18
  - @opengeni/storage@0.2.82

## 0.5.26

### Patch Changes

- Updated dependencies [8485ff5]
- Updated dependencies [dfcf698]
- Updated dependencies [1385585]
  - @opengeni/db@0.28.17
  - @opengeni/contracts@0.41.3
  - @opengeni/config@0.12.7
  - @opengeni/storage@0.2.81

## 0.5.25

### Patch Changes

- 7f70d33: Bound long-running service memory, upgrade the OpenAI Agents SDK to 0.14.3, and preserve exact provider, streaming, and durable-resume semantics.
- Updated dependencies [e2edfbc]
- Updated dependencies [7f70d33]
  - @opengeni/config@0.12.6
  - @opengeni/contracts@0.41.2
  - @opengeni/db@0.28.16
  - @opengeni/storage@0.2.80

## 0.5.24

### Patch Changes

- Updated dependencies [5806484]
  - @opengeni/db@0.28.15

## 0.5.23

### Patch Changes

- Updated dependencies [81a51ac]
  - @opengeni/db@0.28.14

## 0.5.22

### Patch Changes

- Updated dependencies [2727236]
- Updated dependencies [c8eb465]
  - @opengeni/config@0.12.5
  - @opengeni/contracts@0.41.1
  - @opengeni/db@0.28.13
  - @opengeni/storage@0.2.79

## 0.5.21

### Patch Changes

- Updated dependencies [bb9a346]
  - @opengeni/config@0.12.4
  - @opengeni/contracts@0.41.0
  - @opengeni/db@0.28.12
  - @opengeni/storage@0.2.78

## 0.5.20

### Patch Changes

- Updated dependencies [dec7ada]
  - @opengeni/config@0.12.3
  - @opengeni/db@0.28.11
  - @opengeni/storage@0.2.77

## 0.5.19

### Patch Changes

- Updated dependencies [7d13f51]
- Updated dependencies [7ac558e]
  - @opengeni/config@0.12.2
  - @opengeni/db@0.28.10
  - @opengeni/storage@0.2.76

## 0.5.18

### Patch Changes

- Updated dependencies [fed43cf]
- Updated dependencies [410835e]
  - @opengeni/contracts@0.40.0
  - @opengeni/storage@0.2.75
  - @opengeni/config@0.12.1
  - @opengeni/db@0.28.9

## 0.5.17

### Patch Changes

- Updated dependencies [f8eb9f9]
- Updated dependencies [200586a]
- Updated dependencies [5dfb93d]
- Updated dependencies [5dfb93d]
  - @opengeni/config@0.12.0
  - @opengeni/contracts@0.39.5
  - @opengeni/db@0.28.8
  - @opengeni/storage@0.2.74

## 0.5.16

### Patch Changes

- Updated dependencies [377180c]
  - @opengeni/db@0.28.7

## 0.5.15

### Patch Changes

- Updated dependencies [70ced80]
  - @opengeni/contracts@0.39.4
  - @opengeni/db@0.28.6
  - @opengeni/config@0.11.5
  - @opengeni/storage@0.2.73

## 0.5.14

### Patch Changes

- @opengeni/config@0.11.4
- @opengeni/db@0.28.5
- @opengeni/storage@0.2.72

## 0.5.13

### Patch Changes

- Updated dependencies [7a84e1b]
- Updated dependencies [5d8bb99]
- Updated dependencies [238fb7e]
- Updated dependencies [af24281]
- Updated dependencies [34c5cdb]
  - @opengeni/db@0.28.4
  - @opengeni/contracts@0.39.3
  - @opengeni/config@0.11.3
  - @opengeni/storage@0.2.71

## 0.5.12

### Patch Changes

- Updated dependencies [7dbd057]
- Updated dependencies [30a0b9a]
- Updated dependencies [23de73b]
- Updated dependencies [1503151]
- Updated dependencies [a296081]
  - @opengeni/contracts@0.39.2
  - @opengeni/db@0.28.3
  - @opengeni/config@0.11.2
  - @opengeni/storage@0.2.70

## 0.5.11

### Patch Changes

- Updated dependencies [110d255]
- Updated dependencies [ce823ce]
  - @opengeni/db@0.28.2
  - @opengeni/contracts@0.39.1
  - @opengeni/config@0.11.1
  - @opengeni/storage@0.2.69

## 0.5.10

### Patch Changes

- Updated dependencies [55f6ad0]
  - @opengeni/db@0.28.1

## 0.5.9

### Patch Changes

- Updated dependencies [49c7f9c]
- Updated dependencies [5b6d36e]
- Updated dependencies [6eb0b23]
- Updated dependencies [5b6d36e]
  - @opengeni/db@0.28.0
  - @opengeni/config@0.11.0
  - @opengeni/contracts@0.39.0
  - @opengeni/storage@0.2.68

## 0.5.8

### Patch Changes

- Updated dependencies [cbf165a]
  - @opengeni/db@0.27.12

## 0.5.7

### Patch Changes

- Updated dependencies [8135dbb]
- Updated dependencies [17643a5]
  - @opengeni/config@0.10.14
  - @opengeni/db@0.27.11
  - @opengeni/storage@0.2.67

## 0.5.6

### Patch Changes

- Updated dependencies [69bc207]
- Updated dependencies [144fd9e]
- Updated dependencies [c0f8e40]
  - @opengeni/db@0.27.10
  - @opengeni/contracts@0.38.3
  - @opengeni/config@0.10.13
  - @opengeni/storage@0.2.66

## 0.5.5

### Patch Changes

- Updated dependencies [4502474]
  - @opengeni/contracts@0.38.2
  - @opengeni/db@0.27.9
  - @opengeni/config@0.10.12
  - @opengeni/storage@0.2.65

## 0.5.4

### Patch Changes

- Updated dependencies [dfa3aef]
  - @opengeni/db@0.27.8

## 0.5.3

### Patch Changes

- Updated dependencies [c29fd4c]
  - @opengeni/db@0.27.7

## 0.5.2

### Patch Changes

- @opengeni/db@0.27.6

## 0.5.1

### Patch Changes

- Updated dependencies [c9d8b69]
  - @opengeni/contracts@0.38.1
  - @opengeni/db@0.27.5
  - @opengeni/config@0.10.11
  - @opengeni/storage@0.2.64

## 0.5.0

### Minor Changes

- bef5920: Add subject-scoped Workspace State preference and document-authority inventory
  metadata plus a canonical, explicitly sanitized export API and SDK method.

### Patch Changes

- Updated dependencies [b6e39fc]
- Updated dependencies [bef5920]
  - @opengeni/db@0.27.4
  - @opengeni/config@0.10.10
  - @opengeni/contracts@0.38.0
  - @opengeni/storage@0.2.63

## 0.4.1

### Patch Changes

- d5df927: Keep legacy personal document checks anchored to their originating workspace and fail closed for incomplete, non-canonical, overlong, or unknown authority tuples.
  - @opengeni/db@0.27.3

## 0.4.0

### Minor Changes

- fd13ba9: Add one immutable organization, workspace, or personal document destination contract for connector configuration, and make Google Drive persist and consume that authority independently from optional collections.

### Patch Changes

- Updated dependencies [fd13ba9]
  - @opengeni/contracts@0.37.0
  - @opengeni/config@0.10.9
  - @opengeni/db@0.27.2
  - @opengeni/storage@0.2.62

## 0.3.4

### Patch Changes

- Updated dependencies [abe0de6]
  - @opengeni/config@0.10.8
  - @opengeni/contracts@0.36.1
  - @opengeni/db@0.27.1
  - @opengeni/storage@0.2.61

## 0.3.3

### Patch Changes

- Updated dependencies [00f7d3b]
  - @opengeni/contracts@0.36.0
  - @opengeni/db@0.27.0
  - @opengeni/config@0.10.7
  - @opengeni/storage@0.2.60

## 0.3.2

### Patch Changes

- Updated dependencies [b121e7c]
  - @opengeni/contracts@0.35.0
  - @opengeni/db@0.26.0
  - @opengeni/config@0.10.6
  - @opengeni/storage@0.2.59

## 0.3.1

### Patch Changes

- Updated dependencies [b83af7a]
  - @opengeni/contracts@0.34.0
  - @opengeni/db@0.25.0
  - @opengeni/config@0.10.5
  - @opengeni/storage@0.2.58

## 0.3.0

### Minor Changes

- d1f0c3d: Add immutable organization, workspace, and initiating-user personal authority to Documents and chunks; filter retrieval by exact account and authority before ranking; require exact account-admin authority for organization publication; and preserve authority through a drained API, worker, and indexing-workflow cutover.
- 1d0f2ae: Expose one effective document retrieval contract across REST, SDK, and MCP that binds the immutable initiating subject outside caller input, filters organization/workspace/personal authority before ranking, and preserves source plus authorization provenance in typed results.

### Patch Changes

- Updated dependencies [d1f0c3d]
- Updated dependencies [1d0f2ae]
- Updated dependencies [088d7cb]
- Updated dependencies [74bd3a5]
- Updated dependencies [3e4842d]
  - @opengeni/contracts@0.33.0
  - @opengeni/db@0.24.0
  - @opengeni/config@0.10.4
  - @opengeni/storage@0.2.57

## 0.2.72

### Patch Changes

- Updated dependencies [13b961e]
- Updated dependencies [ecc4288]
- Updated dependencies [e03397d]
- Updated dependencies [4f15920]
- Updated dependencies [acfcf38]
- Updated dependencies [3baaebd]
  - @opengeni/contracts@0.32.0
  - @opengeni/db@0.23.0
  - @opengeni/config@0.10.3
  - @opengeni/storage@0.2.56

## 0.2.71

### Patch Changes

- Updated dependencies [e62495f]
- Updated dependencies [b4982fa]
- Updated dependencies [b4982fa]
  - @opengeni/contracts@0.31.2
  - @opengeni/config@0.10.2
  - @opengeni/db@0.22.3
  - @opengeni/storage@0.2.55

## 0.2.70

### Patch Changes

- Updated dependencies [9c4d73d]
  - @opengeni/config@0.10.1
  - @opengeni/contracts@0.31.1
  - @opengeni/db@0.22.2
  - @opengeni/storage@0.2.54

## 0.2.69

### Patch Changes

- Updated dependencies [8b3e46f]
  - @opengeni/config@0.10.0
  - @opengeni/contracts@0.31.0
  - @opengeni/db@0.22.1
  - @opengeni/storage@0.2.53

## 0.2.68

### Patch Changes

- 4fcb6af: Add a bounded, resumable Google Drive inventory and deterministic export planner with
  tenant- and permission-bound versioned checkpoints.
- Updated dependencies [e07eb52]
  - @opengeni/db@0.22.0

## 0.2.67

### Patch Changes

- 6500589: Automatically restore and list each workspace's Default document collection so uploads no longer require creating a base first, while preserving existing base-specific APIs and optional collection organization.

## 0.2.66

### Patch Changes

- Updated dependencies [2321119]
  - @opengeni/contracts@0.30.0
  - @opengeni/db@0.21.0
  - @opengeni/config@0.9.3
  - @opengeni/storage@0.2.52

## 0.2.65

### Patch Changes

- Updated dependencies [dd71248]
- Updated dependencies [03ed7eb]
  - @opengeni/contracts@0.29.0
  - @opengeni/db@0.20.0
  - @opengeni/config@0.9.2
  - @opengeni/storage@0.2.51

## 0.2.64

### Patch Changes

- Updated dependencies [1a2d41f]
  - @opengeni/db@0.19.0

## 0.2.63

### Patch Changes

- Updated dependencies [659b3ff]
  - @opengeni/contracts@0.28.1
  - @opengeni/db@0.18.1
  - @opengeni/config@0.9.1
  - @opengeni/storage@0.2.50

## 0.2.62

### Patch Changes

- Updated dependencies [d4d8960]
- Updated dependencies [ec0bc02]
- Updated dependencies [5a4c559]
  - @opengeni/contracts@0.28.0
  - @opengeni/db@0.18.0
  - @opengeni/config@0.9.0
  - @opengeni/storage@0.2.49

## 0.2.61

### Patch Changes

- Updated dependencies [8243ffe]
  - @opengeni/config@0.8.1
  - @opengeni/db@0.17.1
  - @opengeni/storage@0.2.48

## 0.2.60

### Patch Changes

- Updated dependencies [dcc35c5]
- Updated dependencies [1ec9912]
  - @opengeni/config@0.8.0
  - @opengeni/contracts@0.27.0
  - @opengeni/db@0.17.0
  - @opengeni/storage@0.2.47

## 0.2.59

### Patch Changes

- Updated dependencies [c52acc0]
  - @opengeni/config@0.7.22
  - @opengeni/contracts@0.26.1
  - @opengeni/db@0.16.2
  - @opengeni/storage@0.2.46

## 0.2.58

### Patch Changes

- Updated dependencies [02fb98c]
  - @opengeni/db@0.16.1

## 0.2.57

### Patch Changes

- Updated dependencies [b5175a8]
- Updated dependencies [f413e6c]
  - @opengeni/db@0.16.0
  - @opengeni/contracts@0.26.0
  - @opengeni/config@0.7.21
  - @opengeni/storage@0.2.45

## 0.2.56

### Patch Changes

- Updated dependencies [0199108]
- Updated dependencies [42428a2]
- Updated dependencies [7b65614]
- Updated dependencies [b2e975f]
- Updated dependencies [9f3b931]
  - @opengeni/contracts@0.25.0
  - @opengeni/db@0.15.6
  - @opengeni/config@0.7.20
  - @opengeni/storage@0.2.44

## 0.2.55

### Patch Changes

- Updated dependencies [710b081]
- Updated dependencies [b7df541]
  - @opengeni/contracts@0.24.3
  - @opengeni/config@0.7.19
  - @opengeni/db@0.15.5
  - @opengeni/storage@0.2.43

## 0.2.54

### Patch Changes

- Updated dependencies [84fb671]
- Updated dependencies [96eb64b]
  - @opengeni/db@0.15.4
  - @opengeni/config@0.7.18
  - @opengeni/contracts@0.24.2
  - @opengeni/storage@0.2.42

## 0.2.53

### Patch Changes

- Updated dependencies [510eae3]
  - @opengeni/db@0.15.3

## 0.2.52

### Patch Changes

- ddff8db: Add the read-only Workspace State inventory with bounded, authorization-scoped
  Documents aggregates and a deterministic metadata-only Memory projection. The
  projection explicitly labels legacy `knowledge_memories` preference-kind counts
  as non-authoritative observations while preserving the structured preference
  registry as the sole active preference authority.
- Updated dependencies [ddff8db]
- Updated dependencies [0a9a6eb]
  - @opengeni/contracts@0.24.1
  - @opengeni/db@0.15.2
  - @opengeni/config@0.7.17
  - @opengeni/storage@0.2.41

## 0.2.51

### Patch Changes

- Updated dependencies [6d167f4]
  - @opengeni/db@0.15.1
  - @opengeni/config@0.7.16
  - @opengeni/storage@0.2.40

## 0.2.50

### Patch Changes

- Updated dependencies [a19971e]
- Updated dependencies [1f6f13f]
  - @opengeni/config@0.7.15
  - @opengeni/contracts@0.24.0
  - @opengeni/db@0.15.0
  - @opengeni/storage@0.2.39

## 0.2.49

### Patch Changes

- Updated dependencies [848287f]
  - @opengeni/db@0.14.7

## 0.2.48

### Patch Changes

- Updated dependencies [2aca964]
  - @opengeni/db@0.14.6

## 0.2.47

### Patch Changes

- Updated dependencies [ad0bdc3]
  - @opengeni/contracts@0.23.1
  - @opengeni/db@0.14.5
  - @opengeni/config@0.7.14
  - @opengeni/storage@0.2.38

## 0.2.46

### Patch Changes

- Updated dependencies [ea38a4c]
  - @opengeni/db@0.14.4

## 0.2.45

### Patch Changes

- Updated dependencies [33dc88f]
- Updated dependencies [36451c6]
  - @opengeni/contracts@0.23.0
  - @opengeni/config@0.7.13
  - @opengeni/db@0.14.3
  - @opengeni/storage@0.2.37

## 0.2.44

### Patch Changes

- Updated dependencies [1c4018e]
  - @opengeni/config@0.7.12
  - @opengeni/contracts@0.22.1
  - @opengeni/db@0.14.2
  - @opengeni/storage@0.2.36

## 0.2.43

### Patch Changes

- Updated dependencies [6908a7a]
  - @opengeni/db@0.14.1

## 0.2.42

### Patch Changes

- Updated dependencies [29ad09b]
- Updated dependencies [b2e23f3]
- Updated dependencies [dfc3235]
  - @opengeni/contracts@0.22.0
  - @opengeni/db@0.14.0
  - @opengeni/config@0.7.11
  - @opengeni/storage@0.2.35

## 0.2.41

### Patch Changes

- 519d93c: Add validated inline per-session skills and discover skills directly from already-materialized repository resources.
- Updated dependencies [519d93c]
  - @opengeni/contracts@0.21.0
  - @opengeni/config@0.7.10
  - @opengeni/db@0.13.4
  - @opengeni/storage@0.2.34

## 0.2.40

### Patch Changes

- Updated dependencies [110bb77]
  - @opengeni/config@0.7.9
  - @opengeni/contracts@0.20.2
  - @opengeni/db@0.13.3
  - @opengeni/storage@0.2.33

## 0.2.39

### Patch Changes

- Updated dependencies [8b8545e]
  - @opengeni/db@0.13.2

## 0.2.38

### Patch Changes

- Updated dependencies [ffd246c]
  - @opengeni/contracts@0.20.1
  - @opengeni/config@0.7.8
  - @opengeni/db@0.13.1
  - @opengeni/storage@0.2.32

## 0.2.37

### Patch Changes

- Updated dependencies [06a5801]
- Updated dependencies [9326255]
- Updated dependencies [5511c24]
  - @opengeni/contracts@0.20.0
  - @opengeni/db@0.13.0
  - @opengeni/config@0.7.7
  - @opengeni/storage@0.2.31

## 0.2.36

### Patch Changes

- Updated dependencies [9a8f793]
- Updated dependencies [c135339]
  - @opengeni/contracts@0.19.4
  - @opengeni/db@0.12.6
  - @opengeni/config@0.7.6
  - @opengeni/storage@0.2.30

## 0.2.35

### Patch Changes

- Updated dependencies [a0f2442]
  - @opengeni/contracts@0.19.3
  - @opengeni/config@0.7.5
  - @opengeni/db@0.12.5
  - @opengeni/storage@0.2.29

## 0.2.34

### Patch Changes

- Updated dependencies [85cb323]
  - @opengeni/config@0.7.4
  - @opengeni/contracts@0.19.2
  - @opengeni/db@0.12.4
  - @opengeni/storage@0.2.28

## 0.2.33

### Patch Changes

- Updated dependencies [1386679]
- Updated dependencies [b7290a3]
- Updated dependencies [dcde939]
- Updated dependencies [5685f32]
- Updated dependencies [de20184]
  - @opengeni/db@0.12.3
  - @opengeni/config@0.7.3
  - @opengeni/contracts@0.19.1
  - @opengeni/storage@0.2.27

## 0.2.32

### Patch Changes

- Updated dependencies [7c6aa7c]
  - @opengeni/config@0.7.2
  - @opengeni/db@0.12.2
  - @opengeni/storage@0.2.26

## 0.2.31

### Patch Changes

- Updated dependencies [55c6559]
  - @opengeni/config@0.7.1
  - @opengeni/db@0.12.1
  - @opengeni/storage@0.2.25

## 0.2.30

### Patch Changes

- Updated dependencies [c549ed8]
- Updated dependencies [46bac05]
- Updated dependencies [860de22]
- Updated dependencies [5b57a2d]
  - @opengeni/contracts@0.19.0
  - @opengeni/db@0.12.0
  - @opengeni/config@0.7.0
  - @opengeni/storage@0.2.24

## 0.2.29

### Patch Changes

- Updated dependencies [744a93d]
- Updated dependencies [0ed0f01]
- Updated dependencies [b32938f]
  - @opengeni/config@0.6.10
  - @opengeni/contracts@0.18.1
  - @opengeni/db@0.11.0
  - @opengeni/storage@0.2.23

## 0.2.28

### Patch Changes

- Updated dependencies [0d60720]
- Updated dependencies [bdd531c]
  - @opengeni/config@0.6.9
  - @opengeni/contracts@0.18.0
  - @opengeni/db@0.10.7
  - @opengeni/storage@0.2.22

## 0.2.27

### Patch Changes

- Updated dependencies [524599e]
  - @opengeni/config@0.6.8
  - @opengeni/contracts@0.17.3
  - @opengeni/db@0.10.6
  - @opengeni/storage@0.2.21

## 0.2.26

### Patch Changes

- Updated dependencies [229902b]
  - @opengeni/db@0.10.5
  - @opengeni/config@0.6.7
  - @opengeni/storage@0.2.20

## 0.2.25

### Patch Changes

- Updated dependencies [4966649]
- Updated dependencies [cb188f9]
  - @opengeni/contracts@0.17.2
  - @opengeni/db@0.10.4
  - @opengeni/config@0.6.6
  - @opengeni/storage@0.2.19

## 0.2.24

### Patch Changes

- Updated dependencies [495c62c]
  - @opengeni/db@0.10.3

## 0.2.23

### Patch Changes

- Updated dependencies [ff23da5]
  - @opengeni/contracts@0.17.1
  - @opengeni/db@0.10.2
  - @opengeni/storage@0.2.18
  - @opengeni/config@0.6.5

## 0.2.22

### Patch Changes

- Updated dependencies [eed3438]
  - @opengeni/db@0.10.1

## 0.2.21

### Patch Changes

- Updated dependencies [d1dee7a]
  - @opengeni/contracts@0.17.0
  - @opengeni/config@0.6.4
  - @opengeni/db@0.10.0
  - @opengeni/storage@0.2.17

## 0.2.20

### Patch Changes

- Updated dependencies [b9cec61]
- Updated dependencies [c978676]
  - @opengeni/contracts@0.16.0
  - @opengeni/config@0.6.3
  - @opengeni/db@0.9.4
  - @opengeni/storage@0.2.16

## 0.2.19

### Patch Changes

- Updated dependencies [9f84cc9]
  - @opengeni/contracts@0.15.0
  - @opengeni/db@0.9.3
  - @opengeni/config@0.6.2
  - @opengeni/storage@0.2.15

## 0.2.18

### Patch Changes

- Updated dependencies [136227e]
- Updated dependencies [3aee519]
  - @opengeni/contracts@0.14.0
  - @opengeni/config@0.6.1
  - @opengeni/db@0.9.2
  - @opengeni/storage@0.2.14

## 0.2.17

### Patch Changes

- Updated dependencies [1f0ed18]
- Updated dependencies [00e1cdc]
  - @opengeni/db@0.9.1

## 0.2.16

### Patch Changes

- Updated dependencies [1fcd83d]
- Updated dependencies [32011f1]
- Updated dependencies [3983021]
- Updated dependencies [4401ce7]
- Updated dependencies [c389adc]
- Updated dependencies [1f9305b]
- Updated dependencies [8c66185]
- Updated dependencies [334b63f]
- Updated dependencies [d249403]
- Updated dependencies [a11a7fc]
- Updated dependencies [44ff327]
- Updated dependencies [dda6398]
- Updated dependencies [5529945]
- Updated dependencies [e8ca4f6]
- Updated dependencies [736f4fe]
  - @opengeni/contracts@0.13.0
  - @opengeni/config@0.6.0
  - @opengeni/db@0.9.0
  - @opengeni/storage@0.2.13

## 0.2.15

### Patch Changes

- Updated dependencies [77d65f9]
- Updated dependencies
- Updated dependencies [dbb6232]
- Updated dependencies [3e65c23]
  - @opengeni/db@0.8.0
  - @opengeni/config@0.5.3
  - @opengeni/contracts@0.12.0
  - @opengeni/storage@0.2.12

## 0.2.14

### Patch Changes

- Updated dependencies [28290a0]
  - @opengeni/db@0.7.5

## 0.2.13

### Patch Changes

- Updated dependencies [14ce2e3]
- Updated dependencies [053c5df]
- Updated dependencies [ec0697a]
  - @opengeni/config@0.5.2
  - @opengeni/db@0.7.4
  - @opengeni/contracts@0.11.0
  - @opengeni/storage@0.2.11

## 0.2.12

### Patch Changes

- Updated dependencies [b9dbb63]
  - @opengeni/db@0.7.3

## 0.2.11

### Patch Changes

- @opengeni/config@0.5.1
- @opengeni/db@0.7.2
- @opengeni/storage@0.2.10

## 0.2.10

### Patch Changes

- Updated dependencies [ea52b39]
  - @opengeni/db@0.7.1

## 0.2.9

### Patch Changes

- 0805620: Make active-sandbox pointer swaps establishment-safe. A swap or create-time seed to a target no turn can establish (a non-group Modal sibling, or an unknown backend kind) is now rejected before the epoch-fenced pointer commit with a typed rejection `code`, leaving the pointer and epoch untouched. At turn start a persisted pointer whose target is structurally unestablishable (a deleted sandbox row, a Modal sibling, or an enrollment-less selfhosted row) is reset to the session home under the epoch fence and announced with a new `session.route.reconciled` event, honoring a concurrent higher-epoch swap rather than clobbering it. A null pointer resolves to the session home backend, and the routing proxy's per-op cache is keyed on the full `(activeEpoch, activeSandboxId)` tuple so a clear-to-null re-lands the next op on home rather than a stale swapped-to session. Adds the optional `SwapActiveSandboxResponse.code` discriminant and the `session.route.reconciled` session event type to the public contracts and SDK wire types.
- b804fd4: Add provider-neutral git credential contracts and runtime sandbox token-file seeding for GitHub, GitLab, and Azure DevOps. Sandboxes now provision `gh`, `glab`, and `az` wrappers that read current token files at invocation time without storing token values in manifests.
- Updated dependencies [332ac15]
- Updated dependencies [ad4502a]
- Updated dependencies [ec508d4]
- Updated dependencies [477b2bb]
- Updated dependencies [04d7595]
- Updated dependencies [0805620]
- Updated dependencies [faf1487]
- Updated dependencies [13d0889]
- Updated dependencies [b125213]
- Updated dependencies [b804fd4]
- Updated dependencies [4a25bfc]
- Updated dependencies [4a25bfc]
- Updated dependencies [3148404]
- Updated dependencies [a0cb58f]
- Updated dependencies [e4d3569]
- Updated dependencies [810542f]
- Updated dependencies [5942493]
- Updated dependencies [726cf2c]
- Updated dependencies [a5f58f9]
- Updated dependencies [9d4283d]
  - @opengeni/db@0.7.0
  - @opengeni/config@0.5.0
  - @opengeni/contracts@0.10.0
  - @opengeni/storage@0.2.9

## 0.2.8

### Patch Changes

- Updated dependencies [1e7a243]
  - @opengeni/config@0.4.0
  - @opengeni/db@0.6.1
  - @opengeni/storage@0.2.8

## 0.2.7

### Patch Changes

- 602db89: Add Toolspace programmatic tool access for sandboxes.

  The new `toolspace:call` permission is an explicit, session-bound delegated grant for sandbox code. When `OPENGENI_TOOLSPACE_ENABLED=true`, worker turns mint a narrow `ogd_` token to a sandbox token file and expose `OPENGENI_TOOLSPACE_URL`; the first-party MCP route uses that token to compose the session's safe first-party, capability-backed, and per-session MCP tools, with approval-required tools denied as MCP `isError` results.

- Updated dependencies [602db89]
  - @opengeni/contracts@0.9.0
  - @opengeni/config@0.3.0
  - @opengeni/db@0.6.0
  - @opengeni/storage@0.2.7

## 0.2.6

### Patch Changes

- Updated dependencies [7bfe593]
- Updated dependencies [db468cc]
  - @opengeni/contracts@0.8.0
  - @opengeni/db@0.5.0
  - @opengeni/config@0.2.6
  - @opengeni/storage@0.2.6

## 0.2.5

### Patch Changes

- Updated dependencies [5ca067f]
  - @opengeni/contracts@0.7.0
  - @opengeni/config@0.2.5
  - @opengeni/db@0.4.1
  - @opengeni/storage@0.2.5

## 0.2.4

### Patch Changes

- Updated dependencies [dbe3a19]
- Updated dependencies [e513236]
  - @opengeni/config@0.2.4
  - @opengeni/contracts@0.6.0
  - @opengeni/db@0.4.0
  - @opengeni/storage@0.2.4

## 0.2.3

### Patch Changes

- Updated dependencies [15deca0]
  - @opengeni/contracts@0.5.0
  - @opengeni/db@0.3.0
  - @opengeni/config@0.2.3
  - @opengeni/storage@0.2.3

## 0.2.2

### Patch Changes

- 5962dd0: Republish the closure so published manifests reference `@opengeni/contracts@^0.4.0`. The previous `^0.3.0` ranges exclude 0.4.0 under 0.x caret semantics, causing consumers to nest a stale contracts copy that lacks the current export surface.
- Updated dependencies [5962dd0]
  - @opengeni/config@0.2.2
  - @opengeni/db@0.2.2
  - @opengeni/storage@0.2.2

## 0.2.1

### Patch Changes

- Updated dependencies [548e307]
  - @opengeni/contracts@0.4.0
  - @opengeni/config@0.2.1
  - @opengeni/db@0.2.1
  - @opengeni/storage@0.2.1

## 0.2.0

### Minor Changes

- 2170732: Publish the full Stage C `@opengeni/*` runtime closure to npm so external hosts can consume OpenGeni from published packages instead of vendored workspace tarballs.

  The release pipeline now builds every publishable package, rewrites every published `workspace:*` dependency to a concrete semver range, rewrites source entry points to dist entry points for every publishable package, and leaves only leaf-only non-runtime packages ignored.

### Patch Changes

- Updated dependencies [2170732]
  - @opengeni/config@0.2.0
  - @opengeni/db@0.2.0
  - @opengeni/storage@0.2.0
