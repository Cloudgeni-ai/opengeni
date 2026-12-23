# Opengeni Docs Map

This map defines who each doc tier serves and where volatile facts belong.

## Audiences

| Audience | Reads | Notes |
| --- | --- | --- |
| Integrator | `docs/product-integration.md`, `packages/sdk/README.md`, `packages/react/README.md`, `docs/embedding-workbench.md`, `examples/chat-quickstart` | Products consuming a standalone Opengeni deployment; start with the default `SessionConversation` embed behind `createSessionProxyHandler`; the `@opengeni/sdk/chat` facade and chat quickstart are a text-only fallback for existing chat UIs; `docs/embedding.md` is only for advanced in-process hosts. |
| Maintainer | `CONTRIBUTING.md`, `docs/local-development.md`, `docs/architecture.md`, topic docs | Contributors changing code, packages, workflows, or release mechanics. |
| Repo agent | `AGENTS.md`, `.agents/skills/opengeni/SKILL.md`, this map | Coding agents working in this repository. |
| Integration agent | `.agents/skills/opengeni-client/SKILL.md` and its references | Customer-side coding agents choosing and implementing a product integration shape. |
| Product agent | Curated opt-in Skills in `packages/runtime/src/curated_skill_library` plus native tool-bound Skills in `packages/runtime/src/bundled_artifact_skills`, `packages/runtime/src/bundled_site_skills`, and `packages/runtime/src/bundled_video_skills` | Versioned product content; not covered by this freshness system. |
| Operator | `docs/deployment.md`, deployment contracts and chart docs | People deploying and operating Opengeni. |
| Record | `docs/design/**` | Public-safe point-in-time architecture and product-design records; never raw operator evidence. |
| Product user / evaluator | `docs-site/` (published at docs.opengeni.ai) | Public product docs built with Mintlify from `main`; concept and workflow level, linking to the canonical homes below for volatile details. |

## Canonical Homes

| Topic | Current canonical home | Known restatement locations |
| --- | --- | --- |
| Signup CAPTCHA, promotional funding holds, and automatic free-credit abuse detection | `docs/signup-abuse-protection.md` | Deployment and billing docs link here for policy, evidence, and activation. |
| Architecture & package layout | `docs/architecture.md` | `README.md`, `AGENTS.md`, package READMEs should link or summarize lightly. |
| Rules for changing each area (what must not break, and why) | `docs/rules/`, one short file per area, indexed in `AGENTS.md` | Topic docs explain how an area works and link to its rules; `AGENTS.md` keeps only the rules that apply to every change. |
| Where code goes, homes for shared helpers, and the code structure guard | `docs/code-structure.md` | `AGENTS.md` and `docs/architecture.md` link here; `scripts/check-code-structure.ts` is authoritative for the limits. |
| Local development stack, manual startup, `.env` configuration, and web-app walkthrough | `docs/local-development.md` | `README.md` keeps only the one-command quick start; `CONTRIBUTING.md`, `docs-site/run-locally.mdx`, and `docs/deployment.md` § Local Development Stack (launcher internals) link here. |
| HTTP route families | `docs/http-api.md` | `README.md`, `packages/sdk/README.md`, and topic docs link instead of re-listing routes; typed method details stay in `packages/sdk/README.md`. |
| Roadmap | `docs/roadmap.md` | `README.md` links; issues carry discussion. |
| Standalone product integration, organization keys/workspaces, and external Skill ownership | `docs/product-integration.md` | `README.md`, package READMEs, the Northstar example, and both integration Skills link here; `packages/sdk/README.md` owns typed method details, while `docs/embedding-workbench.md` owns the optional workbench. |
| Developer plugin packaging and installation | `docs/developer-plugin.md` | The shared `plugins/opengeni` package uses contained generated canonical guides; `README.md` and the public developer-plugin guide link here. |
| Advanced in-process embedding & ports | `docs/embedding.md` | `README.md` and `CONTRIBUTING.md` should not present it as the default customer path. |
| Workspace credential provider, webhooks, MCP call identity, and default sandbox image | `docs/workspace-integrations.md` | `docs/product-integration.md`, `docs/credentials.md`, `docs/embedding.md`, and `packages/sdk/README.md` should link instead of restating the protocol or signature scheme. |
| Per-task (root session) API-equivalent usage limits, refusal, rollout | `docs/session-usage-limits.md` | `docs/usage-allowances.md` (separate workspace/member ceilings), architecture §3.13, the SDK reference and the public guide link here; contracts and settlement code remain authoritative. |
| Workspace/member usage allowances, plan recipes, top-ups, and usage meters | `docs/usage-allowances.md` | `docs/product-integration.md`, architecture, the integration-agent Skill, and public product guides link here; SDK types/contracts and deployed debit/reset behavior remain authoritative. |
| Organization subscription plan catalog, period credit accounting and human seats | `docs/subscription-plans.md` | Architecture and agent guidance link here; contracts and database entry points remain authoritative. |
| Stripe subscription mutation retries and duplicate-payment refunds | `docs/billing-subscription-operations.md` | Durable request targets, two-phase receipts and migration activation. |
| Audited internal credit grants and host-credit monitoring | `docs/internal-credit-operations.md` | Reuses the private ops manual-credit operator; account verification, bounded runway, receipts and monitoring. |
| Shared connection UI and conversation setup | `docs/connection-presentation.md` | Console and SDK discovery, OAuth details, personal consent, and shared controls. |
| Run lifecycle | `docs/run-lifecycle.md` | `docs/rules/`, `.agents/skills/opengeni/SKILL.md`, architecture summaries should link. |
| Codex subscription rotation | `docs/codex-subscription-rotation.md` | `docs/run-lifecycle.md`, `docs/architecture.md`, and operator notes should link instead of restating allocator/failure semantics. |
| SuperGrok/xAI subscription authority and rotation | `docs/supergrok-subscription.md` | `docs/run-lifecycle.md`, `docs/architecture.md`, provider/operator docs, SDK/React docs, and UI copy should link instead of restating authority or capacity semantics. |
| Provider-neutral subscription account contract (target behaviour, requirement IDs, decision log) | `docs/subscription-accounts.md` | Provider subscription docs describe current behaviour and link here for the shared target; `docs/subscription-accounts-inventory.md` holds the entry-point inventory and Codex audit. |
| Per-session MCP servers | `docs/session-mcp-servers.md` | `docs/architecture.md`, SDK/client examples should link instead of restating credential semantics. |
| Connected machines | `docs/connected-machines.md` | `README.md`, `docs/rules/`, client docs and skills should link. |
| Excel add-in: manifest, pane, sign-in, live workbook relay and `excel_run` | `docs/excel-addin.md` | `docs/architecture.md` and `docs/mcp-surfaces.md` should link. |
| Deployment | `docs/deployment.md` | `README.md`, `docs/rules/`, Helm/Terraform notes should link. |
| Self-host requirements: what an operator provides, resource requests, outbound and inbound connections, off-by-default features, what leaves the deployment | `docs-site/guides/self-host-requirements.mdx` | `docs-site/guides/self-host.mdx` and `docs/deployment.md` link here. A change that adds a default-on network call or a fixed external host updates this page. |
| Running on AKS: where sandboxes run (no in-cluster sandboxes), what each HPA covers, pilot sizing, throughput limits | `docs/aks.md` and `deploy/helm/opengeni/values.aks-pilot.example.yaml` | `docs/deployment.md`, `docs/self-hosting.md`, the chart README and `docs-site/guides/self-host-requirements.mdx` link here instead of restating the options or the sizing. |
| Launch monitoring and alert first actions | `docs/launch-monitoring.md` | Deployment-specific dashboard, alert-channel and verified rollout links stay in the private ops delivery record. |
| Organization tenancy authority, activation, and rollback boundary | `docs/organization-tenancy.md` | `docs/deployment.md` owns the operator cutover procedure; `docs/architecture.md`, `docs/rules/`, and chart/config comments should link instead of restating the boundary, the preconditions, or the pre-activation opt-out switch. |
| Opengeni Console: managed workspaces, session review levels, review audit log, and Console cost | `docs/opengeni-console.md` | `docs/product-integration.md`, `docs/architecture.md`, `docs/http-api.md` and the integration Skills link here instead of restating who may review which sessions. |
| Organization recovery custody, immutable workspace ownership, and rollout | `docs/organization-recovery.md` | `docs/organization-tenancy.md` owns the broader tenancy model; deployment, API, SDK, and UI notes should link instead of weakening the quorum, actor-fence, notification, or unsupported-operation boundaries. |
| Session storage: content-addressed session content, legacy compaction, disk reclamation, and the idle-session archive | `docs/session-storage-lifecycle.md` | `docs/architecture.md`, deployment notes, and table comments should link instead of restating the encoding, the compaction proof, or archive semantics. |
| FORCE-RLS migration backfills | `docs/force-rls-migration-backfills.md` | `docs/rules/`, `docs/deployment.md`, and migration comments should link instead of restating the owner-only `NO FORCE` window, the guard, or the classification inventory. |
| Release/publishing | `CONTRIBUTING.md` § Release / Publishing, plus workflow files as executable truth | `README.md`, package READMEs, architecture release notes should link. |
| Pull-request delivery across moving `main` | `docs/rules/delivery.md` § Pull requests while `main` moves; hotfix freeze-head admission in `.github/workflows/source-admission.yml` and `scripts/check-source-admission.mjs`; promote/hotfix loop in `CONTRIBUTING.md` § Release / Publishing | `.agents/skills/opengeni/SKILL.md`, the PR template, and `docs/deployment.md` must preserve the same immutable-candidate distinction. Ordinary PRs into `main` do not run source admission. |
| Client/SDK method reference | `packages/sdk/README.md` | `docs/product-integration.md`, `README.md`, `packages/react/README.md`, and customer integration skills should link rather than duplicating volatile signatures. |
| Typed decision models and deployment backends | `docs/decision-models.md` | Shared predicate/choice/score category, configuration, usage and verified provider boundaries. |
| `code_search` tool and session-frozen offering | `docs/code-search.md` | Architecture, deployment notes, and the `@opengeni/jev` README should link instead of restating the switches or the sandbox command contract. |
| Agent web search (hosted vs provider), search providers, and their settings and billing | `docs/web-search.md` | Architecture, model-provider, and deployment notes should link instead of restating the provider list, modes, or prices. |
| Composer voice input | `docs/transcription.md` | Architecture, SDK/React docs, and host-app guides should link instead of restating provider selection or microphone lifecycle rules. |
| Stateless single model calls (OpenAI-compatible Chat Completions) and title-model routing | `docs/chat-completions.md` | `docs/model-providers.md`, `docs/http-api.md`, and architecture should link instead of restating supported parameters, billing, or subscription admission. |
| Stateless typed decisions | `docs/model-inference.md` | Shared deployment model configuration, SDK methods, usage receipts and residency. |
| Stateless embeddings (OpenAI-compatible) on organization embedding models | `docs/embeddings.md` | Request caps, error mapping, embedding custom models, funding and usage. |
| Workbench embedding & production acceptance | `docs/embedding-workbench.md`, `docs/workbench-acceptance.md` | Host-app guides should link instead of weakening or restating the live evidence contract. |
| Agent behavior eval (real model, manual/nightly) | `scripts/agent-behavior-eval/README.md` | Scenario scoring, variants, and the prompt/agent-configuration release gate; not a CI lane. |
| Credential taxonomy | `docs/credentials.md` | `docs/embedding.md`, `docs/capabilities.md`, route comments should link instead of re-listing token types. |
| External vaults and password-manager connections | `docs/external-vaults.md` | Provider capabilities, remote host isolation, pending setup, freshness and the boundary with renewable run credentials; `docs/secrets.md` remains the native model and reference grammar. |
| GitHub App workspace binding | `docs/github-app.md` | `README.md`, `docs/architecture.md`, API/MCP/UI copy should summarize without weakening the authority matrix. |
| Personal GitHub identity, repository authority, local setup, and propagation | `docs/personal-github.md` | `docs/github-app.md`, `docs/deployment.md`, API/runtime/UI copy should link instead of restating token custody or grant semantics. |
| Google Drive connection and removed native source sync | `docs/google-drive.md` | Capabilities UI, connector code, and deployment guides should link instead of restating OAuth scope, explicit enablement, retirement behavior, or ACL/citation boundaries. |
| Scheduled task access drift, owner refresh, and failed-access notices | `docs/scheduled-task-access.md` | Schedules UI copy, `docs/agent-session-authority.md`, and `docs/rules/` should link instead of restating the refresh authority or the notice semantics. |
| Opengeni Slack bot connection | `docs/slack-bot.md` | Capabilities/scheduled-task UI and architecture should link instead of restating manifest or routing rules. |
| Social connectors (X / Reddit) | `docs/social-connectors.md` | `docs/architecture.md`, capability UI copy and marketing guidance should link instead of restating OAuth endpoints, scopes, or token-handling rules. |
| Fiken connector (accounting) | `docs/fiken.md` | Capabilities UI copy and architecture should link instead of restating token verification, company scoping, or the single-concurrent-request rule. |
| First-party local MCP bridges | `docs/design/first-party-mcp-bridges.md` | Provider bridge adapters, catalog/runtime registration, and follow-ups must preserve its authority, destination, and mutation-replay contract. |
| Sandbox Environments (versioned sandbox machine definitions) | `docs/rigs.md` | `docs/architecture.md`, `docs/capabilities.md` should link instead of restating verification/promotion rules. |
| Secrets: vaults, `{{secret:…}}` references, delivery surfaces, ask-card secrets, agent secret tools, 1Password and host providers, and the Variable Set migration | `docs/secrets.md` | `docs/architecture.md`, `docs/embedding.md`, `docs/human-input.md`, `docs/connected-machines.md`, the `secrets` skill and UI copy should link instead of restating the grammar, lookup order, reach or delivery rules. |
| Event-triggered automations | `docs/design/automations-and-events.md` | Provider adapters should link here rather than creating a second event/run/session engine or weakening ingress/action-credential separation. |
| Decision cards: the person's one stack, how an answer reaches the chat, the shared order and who sees a card | `docs/decision-cards.md` | `docs/human-input.md` and `docs/architecture.md` link here instead of restating the states or the order rules. |
| Session status (Working, Waiting on, Done, Failed), Linked items with live status, and merge report-back wakes | `docs/session-status-and-links.md` | `docs/human-input.md`, `docs/design/automations-and-events.md` and `docs/embedding-workbench.md` link here instead of restating the waiting rules or wake conditions. |
| Bots: chat name, description and avatar, and bot templates | `docs/bots.md` | API/SDK/MCP comments and UI copy should link instead of restating that bot profile fields are display-only, the template sharing format, or who may manage a template. |
| Agents (Slack agents and bot templates merged): tables, backfill, legacy sync and the expand/contract plan | `docs/agents.md` | `docs/bots.md`, `docs/slack-bot.md` and migration comments should link instead of restating the sync rules or RLS policies. |
| Nested-agent depth policy | `docs/nested-agent-depth.md` | `docs/architecture.md`, API/session comments, and release notes should link instead of restating admission and denial semantics. |
| Agent session authority | `docs/agent-session-authority.md` | `docs/architecture.md`, `docs/rules/`, and nested-depth notes should link instead of restating peer-session access. |
| Advisory work discovery and durable work claims | `docs/work-discovery.md` | MCP, SDK, topology UI, deployment, authority, lifecycle, and observability docs should link here instead of weakening permission-first filtering, non-exclusive claims, advisory-only presentation, or rollout controls. |
| Workspace instruction policies | `docs/workspace-instruction-policies.md` | `docs/architecture.md`, API/SDK comments, and future runtime/UI work should link instead of weakening activation, audit, or legacy-fallback semantics. |
| Organization identity (retired) | `docs/company-profile.md` | Retired: never in prompts; data and deprecated API kept. The account-scoped identity/mission authority, compatibility revisions, activation/rollback, exact-attempt snapshots, organization-knowledge boundary, and mandatory prompt precedence. |
| Knowledge and Agent learning | `docs/knowledge.md` | Canonical entries, file preparation, published/pending retrieval, personal ownership, source schedules, and adjacent Knowledge/Instructions/Skills settings. `docs/workspace-learning-policy.md` describes the historical cutover. |
| Workspace State inventory and bounded administration | `docs/workspace-state.md` | `docs/architecture.md`, the Workspace State API/SDK/UI, and point-in-time reconciliation records should link here for bounds, authorization, canonical-authority mutations, and authority fences. |
| Structured preference registry | `docs/preference-registry.md` | `docs/architecture.md`, API/MCP/SDK comments, and future runtime/UI work should link instead of weakening proposal-only imports, initiator binding, snapshot retrieval, or scope authorization. |
| Retired Memory foundation | `docs/hierarchical-memory.md` | Historical migration and audit context only. New agent authoring and retrieval use `docs/knowledge.md`. |
| Scoped knowledge provenance | `docs/scoped-knowledge.md` | Source/document bridges, future connectors, claim retrieval, and policy/preference materialization should link here instead of weakening fixed authority, ACL intersection, tombstone, legacy non-widening, or proposal-only invariants. |
| MCP surface selection | `docs/mcp-surfaces.md` | `docs/architecture.md`, `docs/capabilities.md`, `docs/session-mcp-servers.md` should link. |
| Gmail tools and original file delivery | `docs/gmail.md` | `docs/capabilities.md` owns connection setup; runtime owns provider operations and worker owns transactional filesystem delivery. |
| Google Calendar tools, time zones and setup | `docs/google-calendar.md` | `docs/capabilities.md` summarizes the connection; runtime owns provider operations and time-zone handling. |
| Tool permissions, durable approval and portable review | `docs/tool-approvals.md` | `docs/mcp-surfaces.md`, `docs/run-lifecycle.md`, SDK, React and Codemode READMEs link or summarize their boundaries. |
| First-party MCP response contracts | `docs/mcp-response-contracts.md` | Mutation handlers, consumer migration notes, and release notes should link instead of restating the receipt schema and tool classification. |
| Codemode programmatic tool access | `docs/mcp-surfaces.md`, `docs/architecture.md`; record design in `docs/design/codemode.md` | Runtime/API/worker comments should link instead of restating security invariants. |
| Public API compatibility policy, public surface, deprecation, and enforcement | `docs/design/api-compatibility-policy.md` (accepted ADR, append-only exception log; the one design record that is current policy) | `docs/architecture.md` §3.10 summarizes; `packages/sdk/README.md`, `AGENTS.md`, the PR template, and release notes link instead of restating the rules. |
| Typecheck/lint/format toolchain | `docs/toolchain.md` | `CONTRIBUTING.md` links; other docs should not restate tool choice or version. |
| Model providers and OpenAI-compatible inference routes | `docs/model-providers.md` (start at § Configuring inference) | `docs/local-development.md` § Configuration and `.env.example` should link instead of restating `OPENGENI_MODEL_PROVIDERS_JSON`. |
| Azure OpenAI and Azure AI Foundry on a self-hosted install: which route, managed identity, compatible-endpoint options | `docs/azure-foundry.md` | `docs/model-providers.md` stays the reference for each route and links here for the Azure walkthrough. |
| Model route residency and EU-only inference | `docs/eu-only-inference.md` | `docs/model-providers.md` and provider docs should link instead of restating residency rules. |
| Claude on Amazon Bedrock (AWS identity, EKS, attribution) | `docs/amazon-bedrock.md` | `docs/model-providers.md`, `docs/deployment.md` and `.env.example` should link instead of restating Bedrock settings. |
| Amazon Transcribe speech-to-text (batch, live transcript, AWS identity) | `docs/amazon-transcribe.md` | `docs/recordings.md`, `docs/transcription.md` and `.env.example` should link instead of restating its settings. |
| What agents say about privacy, retention, training and where a model runs | `docs/privacy-facts.md` | The provider table lives in code (`provider-data-policy.ts`); docs link instead of restating provider terms. |
| Model catalog pricing audit | `docs/model-providers.md` § Price audit (`bun run check:model-pricing`) | Debit authority stays in `packages/config` `defaultModelPricing`; llm-prices is a canary only. |
| Provider-aware image generation | `docs/image-generation.md` | Runtime, worker, artifact, SDK, and React summaries should link instead of restating provider and recovery semantics. |
| App webhooks (other services writing app data) and notifications from apps (`site.notify`) | `docs/app-webhooks.md` | `docs/site-data.md`, `docs/site-runtime-api.md` and the bundled app-building Skill link instead of restating limits or checks. |
| App server code (code that runs as the app: shared connections, vault secrets, server-side writes) | `docs/app-server-code.md` | The bundled app-building Skill, `docs/site-runtime-api.md` and the gateway README link instead of restating limits or authority. |
| Self-hosted app runtime (Site SQL, live hints and app server code on workerd from the Helm chart) | `docs/self-hosted-app-runtime.md` | `docs/deployment.md`, `docs/app-server-code.md`, `docs/site-data.md`, `docs/published-sites.md` and the gateway README link instead of restating its isolation model or sizing. |
| Workspace and session artifact library | `docs/artifact-library.md` | Unified discovery and retained-file presentation; existing Site and editable-artifact authorities remain separate content models. |
| Public documentation site (docs.opengeni.ai) | `docs-site/` (`docs.json` + MDX; Mintlify deploys it from `main` with subdirectory `/docs-site`) | Site pages link to the canonical homes in this table instead of restating commands, env vars, or SDK signatures. |

## Rules

1. Volatile facts such as paths, package names, commands, and env vars live in the canonical home; other docs link instead of restating.
2. `docs/design/**` is a public record tier. Add the point-in-time banner and `<!-- docs-refs: record -->` marker; do not "freshen" those docs. Raw run logs, screenshots/video, reviewer transcripts, private issue links, production identifiers/metrics, personal paths, and credentials belong in private artifact storage, never this repository.
3. Current-tier freshness is enforced in CI by `scripts/check-docs-refs.ts`.

Microsoft Teams pilot setup, packaging, verification and Store submission:
[release readiness](microsoft-teams-release-readiness.md).
