# opengeni

## 6.61.1

### Patch Changes

- @opengeni/contracts@6.61.1

## 6.61.0

### Patch Changes

- Updated dependencies [b6c33b5]
- Updated dependencies [c979328]
- Updated dependencies [e78588c]
- Updated dependencies [2b3ea24]
- Updated dependencies [6058c5a]
- Updated dependencies [e0a076c]
  - @opengeni/contracts@6.61.0

## 6.60.0

### Patch Changes

- Updated dependencies [cb0301b]
- Updated dependencies [fce46ac]
- Updated dependencies [2d6cc67]
- Updated dependencies [7686dd4]
  - @opengeni/contracts@6.60.0

## 6.59.1

### Patch Changes

- @opengeni/contracts@6.59.1

## 6.59.0

### Patch Changes

- Updated dependencies [95fbc4a]
  - @opengeni/contracts@6.59.0

## 6.58.0

### Patch Changes

- Updated dependencies [fb22da1]
- Updated dependencies [41fcff4]
- Updated dependencies [412fd9f]
  - @opengeni/contracts@6.58.0

## 6.57.0

### Minor Changes

- ce08417: Self-hosters can schedule a minimum number of Firecracker hosts, drain idle groups to zero and wait for capacity on create or wake. Compute-control supports dedicated Azure Uniform scale sets and AWS Auto Scaling groups alongside Google managed instance groups. Fixed installations need no changes.
- d4f4399: **Breaking, action required for self-hosted deployments that use OpenSandbox.** The OpenSandbox sandbox backend was removed. Opengeni now runs agent sandboxes on Opengeni compute (its own Firecracker microVMs), on Connected Machines, or on the other existing backends. The OpenSandbox code, the chart's OpenSandbox inventory RBAC and alert rules, the OpenSandbox stack wrapper and operator scripts, the observability `--opensandbox` overlay, the Azure Terraform sandbox node pool and the `OPENGENI_OPENSANDBOX_*` settings are gone. Deployments that don't set `OPENGENI_SANDBOX_BACKEND=opensandbox` need no action.

  Switch before you upgrade:

  1. Set `OPENGENI_SANDBOX_BACKEND` wherever you set it today (Helm `config.OPENGENI_SANDBOX_BACKEND`, your runtime Secret, or an `extraEnv` entry) to `compute` for Opengeni compute, whose hosts need `/dev/kvm` (bare metal, or a cloud VM with nested virtualization). Where KVM isn't available, set `selfhosted` and connect machines under Settings → Workspace → Machines. See [Sandboxes](https://github.com/Cloudgeni-ai/opengeni/blob/main/docs/self-hosting.md#sandboxes).
  2. Until you switch, nothing changes: `helm upgrade` stops with this message and the running release keeps working. The same happens for the observability chart with `opengeni.opensandbox.enabled`, a Terraform plan with `sandbox_node_pool.enabled = true`, and a deployment plan contract with `sandbox.backend: opensandbox`. A deployment configured by environment variable refuses to start with the same message.
     - `helm upgrade` reads Secrets you didn't create with the chart (`secret.existingSecret`, a separate migration Secret, or one an `extraEnv` entry references) from the cluster. A render without cluster access (`helm template`, Argo CD) can't see them. There a pre-upgrade hook checks the backend each enabled API, worker and catalog import Job will get, through the same references, and stops before anything changes: the migration Job, or a small `<release>-sandbox-backend-check` Job when the migration Job doesn't run before the upgrade (for example a worker-only release, or migrations disabled or moved to a post-upgrade hook). So you can switch by changing only the Secret: the render doesn't refuse a stale `config` value that a Secret it can't read may override, and the hook reads the live Secret.
     - Set `OPENGENI_SANDBOX_BACKEND` in an `extraEnv` entry as a literal or with `valueFrom` from a ConfigMap or Secret key. A value built with Kubernetes `$(NAME)` expansion or read from a pod field (`fieldRef`, `resourceFieldRef`) can't be checked before the pods start, so the upgrade stops and asks you to change it.
  3. Existing chats keep their history.
     - On `compute`, a chat continues on its next turn from its last saved `/workspace`. Files outside `/workspace` and running processes are not kept. To keep the latest changes, let active chats go idle before you upgrade.
     - On `selfhosted`, a chat runs only after someone picks a Connected Machine for it. It then works in that machine's own folder, not the saved OpenSandbox `/workspace`, so copy over any files it still needs.

  After the upgrade, remove the leftover OpenSandbox components. The Opengeni upgrade itself removes the chart's `<release>-opensandbox-inventory` Role and RoleBinding. Nothing renews the sandboxes this install left on OpenSandbox any more, so OpenSandbox deletes them by itself within 24 hours; you don't need to delete them.

  OpenSandbox itself (its controller and server, CRDs, namespaces and cluster RBAC) belongs to the whole cluster. Remove it only if you run it and nothing else uses it: every Opengeni install and any other app that used this OpenSandbox has switched to another backend or been stopped. An idle install has no sandboxes, so an empty sandbox list alone doesn't prove that. At least 24 hours after the upgrade, run both commands:

  ```bash
  kubectl get deploy,statefulset,daemonset,cronjob -A -o json \
    | jq -r '.items[] | select(.metadata.namespace != "opensandbox-system" and (tostring | test("opensandbox"; "i"))) | "\(.metadata.namespace)/\(.metadata.name)"'
  kubectl get batchsandboxes.sandbox.opensandbox.io,pools.sandbox.opensandbox.io,sandboxsnapshots.sandbox.opensandbox.io -A
  ```

  The first lists workloads outside OpenSandbox's own namespace that still mention it, for example an install with `OPENGENI_SANDBOX_BACKEND=opensandbox` or `OPENGENI_OPENSANDBOX_*` settings in its environment. Settings kept only in a Secret don't show up there, so also check the other installs you know of. If either command prints anything, or you aren't sure who else uses OpenSandbox, leave it in place. Otherwise uninstall it and remove what it leaves behind:

  ```bash
  helm uninstall opensandbox -n opensandbox-system   # if you installed it with kubectl apply, delete those objects instead
  kubectl delete namespace opensandbox opensandbox-system
  kubectl delete crd batchsandboxes.sandbox.opensandbox.io pools.sandbox.opensandbox.io sandboxsnapshots.sandbox.opensandbox.io
  kubectl get clusterrole,clusterrolebinding -o name | grep -i opensandbox   # delete any that remain
  ```

  Deleting the namespaces removes the `opensandbox-api-key` and `opensandbox-secure-access` Secrets, the secure-access ConfigMap and the controller metrics Service. Finally:

  - remove the `OPENGENI_OPENSANDBOX_*` keys from your runtime Secret;
  - drop `--opensandbox` and `values.opensandbox.yaml` from your observability install;
  - set `sandbox_node_pool.enabled = false` in the Azure Terraform. The next apply stops managing the pool but doesn't delete it, because another release on the cluster may still run sandboxes there. Once nothing uses it, delete it in Azure: `az aks nodepool delete --resource-group <resource-group> --cluster-name <cluster> --name <pool>` (the pool is named `sandbox` unless you set `sandbox_node_pool.name`).

### Patch Changes

- d934740: `opengeni agents deploy` and `agents export` now name the permission the API says is missing, and the step that needed it, instead of always asking for `agents:manage`. A `--dry-run` with a key that has `agents:manage` but not `agents:read` now says `agents:read` is needed for the diff against the published version. A refusal that names no permission shows the server's own message, kept to one line without control characters; a key that isn't the organization's (such as a workspace key) is told to use an organization API key. The help text and docs list `agents:read` for the dry-run diff and export.
- Updated dependencies [7c35d1a]
- Updated dependencies [90509d5]
- Updated dependencies [1586a89]
- Updated dependencies [ee2dcc8]
- Updated dependencies [f7f24ea]
- Updated dependencies [f7081ae]
- Updated dependencies [8c84655]
- Updated dependencies [06e2474]
- Updated dependencies [944b52e]
- Updated dependencies [f61efe5]
- Updated dependencies [78fa43e]
- Updated dependencies [e8e5cdf]
- Updated dependencies [368d2e9]
- Updated dependencies [308f03b]
- Updated dependencies [1f3dab6]
- Updated dependencies [65b1206]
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

## 6.56.1

### Patch Changes

- @opengeni/contracts@6.56.1

## 6.56.0

### Patch Changes

- @opengeni/contracts@6.56.0

## 6.55.1

### Patch Changes

- Updated dependencies [4303499]
- Updated dependencies [f9b4ca2]
  - @opengeni/contracts@6.55.1

## 6.55.0

### Patch Changes

- Updated dependencies [daead38]
  - @opengeni/contracts@6.55.0

## 6.54.0

### Patch Changes

- Updated dependencies [e93f90b]
- Updated dependencies [e329042]
- Updated dependencies [db7b80e]
  - @opengeni/contracts@6.54.0

## 6.53.1

### Patch Changes

- @opengeni/contracts@6.53.1

## 6.53.0

### Patch Changes

- Updated dependencies [202ba39]
- Updated dependencies [a1bc39f]
- Updated dependencies [2b9baf6]
- Updated dependencies [48de3a3]
  - @opengeni/contracts@6.53.0

## 6.52.0

### Patch Changes

- Updated dependencies [79ae8ba]
- Updated dependencies [2eb6fba]
- Updated dependencies [8a9ab2a]
- Updated dependencies [626b967]
  - @opengeni/contracts@6.52.0

## 6.51.1

### Patch Changes

- @opengeni/contracts@6.51.1

## 6.51.0

### Patch Changes

- Updated dependencies [68d6d49]
  - @opengeni/contracts@6.51.0

## 6.50.0

### Patch Changes

- Updated dependencies [44f6a85]
- Updated dependencies [b5cf9bd]
- Updated dependencies [c94d160]
- Updated dependencies [dc3542d]
  - @opengeni/contracts@6.50.0

## 6.49.0

### Patch Changes

- Updated dependencies [b628998]
- Updated dependencies [2e865cf]
- Updated dependencies [566b2c2]
- Updated dependencies [f809da2]
- Updated dependencies [9b64628]
- Updated dependencies [290c776]
  - @opengeni/contracts@6.49.0

## 6.48.0

### Patch Changes

- Updated dependencies [0c0b9a0]
- Updated dependencies [5c2a4cc]
- Updated dependencies [424ac05]
- Updated dependencies [c5a00a6]
- Updated dependencies [de9c5ad]
- Updated dependencies [35cec06]
- Updated dependencies [e04f06b]
- Updated dependencies [2d4bdd5]
- Updated dependencies [b0080ef]
- Updated dependencies [92930e6]
- Updated dependencies [66a28db]
- Updated dependencies [5d37061]
- Updated dependencies [17e669e]
- Updated dependencies [845d1f0]
- Updated dependencies [57b4c48]
- Updated dependencies [3bff237]
- Updated dependencies [7a982a4]
- Updated dependencies [b5244bb]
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

## 6.47.0

### Patch Changes

- Updated dependencies [bb9580e]
  - @opengeni/contracts@6.47.0

## 6.46.1

### Patch Changes

- Updated dependencies [a33cfa9]
  - @opengeni/contracts@6.46.1

## 6.46.0

### Patch Changes

- Updated dependencies [6e8b232]
- Updated dependencies [9b610ba]
- Updated dependencies [3b5a4e9]
- Updated dependencies [6bd83aa]
- Updated dependencies [d3122ae]
- Updated dependencies [163a701]
- Updated dependencies [03f8484]
- Updated dependencies [1ebd49e]
- Updated dependencies [ab466be]
- Updated dependencies [12bfd00]
- Updated dependencies [641c896]
- Updated dependencies [92a123a]
- Updated dependencies [133c183]
- Updated dependencies [92118df]
- Updated dependencies [61ee612]
- Updated dependencies [fe60567]
- Updated dependencies [140d90c]
- Updated dependencies [8d971d0]
- Updated dependencies [1cb7489]
- Updated dependencies [d6727ef]
- Updated dependencies [8ba3032]
- Updated dependencies [11788d3]
- Updated dependencies [e18c080]
- Updated dependencies [9b610ba]
  - @opengeni/contracts@6.46.0

## 6.45.1

### Patch Changes

- Updated dependencies [56810e5]
  - @opengeni/contracts@6.45.1

## 6.45.0

### Patch Changes

- Updated dependencies [f62bc67]
  - @opengeni/contracts@6.45.0

## 6.44.0

### Patch Changes

- Updated dependencies [639ec54]
- Updated dependencies [eb6c41f]
- Updated dependencies [c0355db]
- Updated dependencies [b2df3ed]
- Updated dependencies [72cb5cf]
- Updated dependencies [da4e39d]
- Updated dependencies [0a255a8]
- Updated dependencies [8d995e6]
- Updated dependencies [8cefd06]
- Updated dependencies [09f96c5]
- Updated dependencies [e2ede0b]
  - @opengeni/contracts@6.44.0

## 6.43.0

### Patch Changes

- Updated dependencies [bc56bf0]
- Updated dependencies [240a57e]
- Updated dependencies [2d054b6]
- Updated dependencies [6111731]
- Updated dependencies [b9a1fd6]
- Updated dependencies [78df5ae]
- Updated dependencies [1450728]
- Updated dependencies [214dec3]
- Updated dependencies [047fd2a]
  - @opengeni/contracts@6.43.0

## 6.42.1

### Patch Changes

- @opengeni/contracts@6.42.1

## 6.42.0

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

## 6.41.0

### Patch Changes

- Updated dependencies [bbbeecf]
- Updated dependencies [dd6dd0b]
  - @opengeni/contracts@6.41.0

## 6.40.0

### Patch Changes

- Updated dependencies [8a8579a]
- Updated dependencies [2a4f625]
- Updated dependencies [2a4f625]
  - @opengeni/contracts@6.40.0

## 6.39.0

### Patch Changes

- Updated dependencies [e4598af]
- Updated dependencies [e4598af]
- Updated dependencies [9012657]
- Updated dependencies [fb71d94]
- Updated dependencies [b8a49e1]
  - @opengeni/contracts@6.39.0

## 6.38.0

### Patch Changes

- Updated dependencies [f1289fa]
- Updated dependencies [f9b646c]
- Updated dependencies [5b2cd0d]
- Updated dependencies [b193d0c]
- Updated dependencies [bfe5398]
- Updated dependencies [b902e4e]
  - @opengeni/contracts@6.38.0

## 6.37.3

### Patch Changes

- Updated dependencies [556abe5]
  - @opengeni/contracts@6.37.3

## 6.37.2

### Patch Changes

- Updated dependencies [c78d62c]
  - @opengeni/contracts@6.37.2

## 6.37.1

### Patch Changes

- @opengeni/contracts@6.37.1

## 6.37.0

### Patch Changes

- Updated dependencies [c778f4a]
- Updated dependencies [9eee30c]
- Updated dependencies [a2ad192]
- Updated dependencies [36f5f96]
- Updated dependencies [cf218c3]
- Updated dependencies [9f7efdb]
- Updated dependencies [a0b9135]
  - @opengeni/contracts@6.37.0

## 6.36.0

### Patch Changes

- 837e58f: `opengeni connect --client all` sets up only the coding agents installed on this computer, like running it without `--client`, and lists the others as skipped. Naming a client (`--client codex`) still sets it up when it isn't detected; to set up every client regardless, name them all (`--client claude,codex,cursor,vscode`). Mixing `all` with names is rejected.
- 53320fa: `opengeni connect` lists the new Opengeni MCP tools for sharing what an agent built: `app_save` (create an app, save a version or roll back), `app_publish` (who can open it) and `file_save` (share a file and get its link).
- f2c07c2: The ready-made Triage agent suggests a Slack trigger (a new message in a channel), and Triage and Bug fixer start with what they can reach and hand off by name instead of asking for setup first. `scheduled_tasks_create` takes `agentConfig.agentName` (an agent's name or id), and the apps Skill tells agents to start work on new app records with an automation on app change events, not page code. Adding a GitHub event source without a GitHub connection offers Connect GitHub. The coding-agent setup guide shows how to add the Opengeni MCP server by hand when the `opengeni` npm package isn't available.
- Updated dependencies [f2c07c2]
- Updated dependencies [8ace4d4]
- Updated dependencies [27832fd]
- Updated dependencies [23e52db]
- Updated dependencies [27832fd]
- Updated dependencies [59235cb]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [4e1a07f]
- Updated dependencies [55539f1]
- Updated dependencies [66fc51d]
- Updated dependencies [db606a9]
- Updated dependencies [27832fd]
- Updated dependencies [f2c07c2]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [188cef1]
- Updated dependencies [267e190]
- Updated dependencies [b7b28cf]
- Updated dependencies [684587a]
  - @opengeni/contracts@6.36.0

## 6.35.0

### Minor Changes

- fa938cd: `npx opengeni connect` adds the Opengeni MCP server and a short `opengeni` skill to Claude Code, Codex, Cursor and VS Code with Copilot. The organization MCP server lists named tools for connected agents (`delegate`, `wait_for`, session, app, tool, Skill and Knowledge tools). `updateOrganizationMcpConnection` accepts `appDataAccess` and `defaultWorkspaceId`, and `access` is now optional.

### Patch Changes

- Updated dependencies [5fe41ba]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [fa938cd]
- Updated dependencies [74f4771]
- Updated dependencies [8bf1ec2]
  - @opengeni/contracts@6.35.0

## 6.34.0

### Patch Changes

- Updated dependencies [9a84b63]
- Updated dependencies [e292b4a]
  - @opengeni/contracts@6.34.0

## 6.33.0

### Patch Changes

- Updated dependencies [03d58fd]
- Updated dependencies [3091618]
- Updated dependencies [0d394ec]
- Updated dependencies [a204fd7]
  - @opengeni/contracts@6.33.0

## 6.32.0

### Minor Changes

- afb7be7: Console agents follow-ups. `CreateSessionRequest.agent` is widened to an agent configuration object, an organization agent key or id (string), or `{ ref, ... }`: code that reads it must narrow it first (`sessionAgentFieldNamesOrgAgent`). `asUser` `displayName`/`email` need a server with this release; older servers ignore them. `agents:manage` and `tool_credentials:write` are held only by full organization keys or keys that list them, never by `workspace:admin` alone (including the Developer setup preset). Organization compute reaches the Console test workspace only with `allowManagedWorkspaces` (now optional in `OrganizationComputeReach`, read as false). Agent sessions report `costMicros`. Storing a tool login for a workspace the product doesn't manage answers 422. Console audit event actions and workspace sources accept values unknown to the reader. CLI: a missing instructions `.md` file is an error, and `agents deploy --dry-run` prints the diff against the published version.
- afb7be7: Console reads whether organization agents are on from `GET /v1/organizations/:id/console/access` (`orgAgentsEnabled`), so an organization without them makes no failing agent requests. `Session.orgAgent` carries the agent's `name`, and the chat header shows it. Console test chats no longer count toward an agent's chats, usage and cost, or appear in the Console Sessions list. CLI: `agents deploy --dry-run` reports `would create vN` or `unchanged vN`.
- afb7be7: Marking or unmarking a product-managed workspace now needs an account-level context (migration 1512): Console, a workspace an organization API key creates and the Console test workspace still do it, but runtime code acting inside a workspace can't, since the mark decides organization machine and Sandbox Environment reach, organization agents and stored end-user logins. In the reach dialog, a machine's "All workspaces" and "All product-managed workspaces" options say they include the Console test workspace, where Editors run test chats. `WorkspaceReachFields` takes an optional `allDescription`.
- afb7be7: Organization agent Runs on is checked where a chat finally lands: a Personal (Only me) machine is refused whether the request names it, a default would pick it or a worker would join its parent's box on it, a person's own default machine is not used for organization agent chats, and a machine the caller can't read is refused as unavailable. A version now keeps the id of the machine or Sandbox Environment its `runsOn` named when it was saved (migration 1512 adds `agent_revisions.runs_on_target`), so renaming one, or adding another with the same name, no longer moves or breaks the agent; the written name stays for display and YAML. The reach dialog's "All product-managed workspaces" option says that every end customer's chats share the machine. Clients that predate `allowManagedWorkspaces` keep it unchanged when they narrow a machine's or environment's workspaces, so turn it off in Console or with a current SDK.
- afb7be7: Console agents can say where their chats run with `runsOn`: no computer (`none`), each chat in its own cloud sandbox, optionally from an organization Sandbox Environment (`sandbox`), or one organization machine shared by every chat (`machine`). Omitted keeps today's placement. Saving or deploying refuses machines and environments that are not the organization's (Personal machines included), chat creation checks that the machine or environment is available in the chat's workspace, and a request's own `sandboxBackend`, `targetSandboxId` or `rigId` still wins within the usual checks and is recorded as the `runsOn` override; a Personal machine is never used for an organization agent chat. Organization machines and Sandbox Environments get an "All product-managed workspaces" reach option (`allowManagedWorkspaces`) that covers every workspace the organization's product manages, including ones created later. Console's agent editor has a "Runs on" setting and the reach picker the new option; `GET /v1/organizations/:organizationId/agents/compute` and the SDK's `listOrganizationAgentCompute` list the choices. The agent file JSON Schema includes `runsOn`.

### Patch Changes

- afb7be7: `opengeni agents export <key>` reads the agent by key, so it works against the real API. `opengeni agents deploy` recognises an agent managed in Console (the API's `details.code`), prints the clear message, and its `--json` output reports `code: "agent_managed_in_console"` and the HTTP `status` for each failed agent.

  End-user `displayName` and `email` are lenient: `null` or a non-string value is ignored instead of rejecting the request, and the latest value sent wins on every API replica.

  In the SDK, `CreateSessionRequest.agent` is now `AgentConfigRequest | OrgAgentRef | OrgAgentSessionRequest`. TypeScript that reads inline fields such as `req.agent.capabilities` must narrow first; the new `isOrgAgentRef(agent)` guard does that.

- afb7be7: Console agents as code: `opengeni agents deploy <dir>` deploys `agents/<key>.yaml` files to an organization (`--dry-run`, `--publish`, `--move-running-chats`, `--json`) and `opengeni agents export <key>` writes one back; the package ships the agent file JSON Schema (`schemas/agent.schema.json`). The SDK adds `@opengeni/sdk/organization-agents` (`organizationAgents()`, `defineAgent()`, end-user tool logins), accepts an organization agent in session create (`agent: "<key>"` or `{ ref, ... }`, `agentOverrides`) and reads `Session.orgAgent`. The session proxy drops an organization agent sent by the browser; name it in `createSession`.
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

## 6.31.1

## 6.31.0

### Patch Changes

- 3866b75: New `opengeni` command-line package. `opengeni --version` and `opengeni --help` work; `opengeni agents deploy` is reserved and, in this version, says it is not available yet and exits with code 2.
