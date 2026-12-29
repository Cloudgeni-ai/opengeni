// Immutable configuration defaults, independent of settings validation and provider adapters.
/**
 * @deprecated Opengeni no longer offers this model with the deployment's
 * OpenRouter key. The id stays exported for existing importers, and to price
 * and recognise the model on a workspace's own OpenRouter connection.
 */
export const DEFAULT_OPENROUTER_MODEL_ID =
  "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free" as const;

/** Keeps an operator's own list that still names the free model free of charge. */
export const DEFAULT_MODEL_COST_POLICY_JSON = JSON.stringify({
  [DEFAULT_OPENROUTER_MODEL_ID]: "free",
});

/** Default pacing between consecutive no-input goal continuations. */
export const DEFAULT_GOAL_IDLE_BACKOFF_MS: readonly number[] = [3_000, 30_000, 120_000, 300_000];

export const DEFAULT_GOAL_IDLE_BACKOFF_MAX_MS = 600_000;

/**
 * Responses `reasoning.summary` per route and latency mode
 * (OPENGENI_REASONING_SUMMARY_JSON overrides single cells; `none` sends no
 * summary field). Ultrafast on Codex asks for none: the answer waits until the
 * summary is written, which measured about 1.3–2.4 s per call. Every other
 * cell is the earlier wire.
 */
export const DEFAULT_REASONING_SUMMARIES = {
  codex: { standard: "detailed", priority: "detailed", fast: "detailed", ultrafast: "none" },
  openai: { standard: "auto", priority: "auto", fast: "auto", ultrafast: "auto" },
  azure: { standard: "auto", priority: "auto", fast: "auto", ultrafast: "auto" },
} as const satisfies Record<
  "codex" | "openai" | "azure",
  Record<"standard" | "priority" | "fast" | "ultrafast", "auto" | "detailed" | "none">
>;

/**
 * Turn-worker graceful shutdown. A draining turn worker lets in-flight turns
 * finish naturally for the grace, then cancels the rest with WORKER_SHUTDOWN
 * (recoverable checkpoint), and the Temporal SDK force-stops at the force time.
 * With the standalone process exit ten seconds after the force time, these fit
 * inside the 120-second Kubernetes termination grace used by the Helm chart.
 */
export const DEFAULT_TURN_WORKER_SHUTDOWN_GRACE_MS = 90_000;
export const DEFAULT_TURN_WORKER_SHUTDOWN_FORCE_MS = 105_000;

/**
 * Knowledge vector indexing (the deployment-wide `indexKnowledge` pass). One
 * pass claims a round of jobs, embeds one request per job, and repeats until
 * nothing is due, its time budget is spent, or it has to stop early.
 *
 * The bounds follow what the pass depends on: the claim function accepts at
 * most 20 jobs, the index accepts at most 64 chunks per append (and the
 * OpenAI-compatible embedder sends at most 64 inputs per request), and the
 * budget ends half a minute before the pass's hard stop, which is itself half
 * a minute inside the activity's five-minute timeout. That contract is stated
 * in packages/core/src/workflow-activity-options.ts
 * (KNOWLEDGE_INDEX_PASS_BUDGET_LIMIT_MS), and a worker test pins this bound
 * to it.
 */
export const DEFAULT_KNOWLEDGE_INDEX_JOBS_PER_ROUND = 4;
export const MAX_KNOWLEDGE_INDEX_JOBS_PER_ROUND = 20;
export const DEFAULT_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST = 32;
export const MAX_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST = 64;
export const DEFAULT_KNOWLEDGE_INDEX_PASS_BUDGET_MS = 180_000;
export const MAX_KNOWLEDGE_INDEX_PASS_BUDGET_MS = 240_000;
/**
 * A long-run cap: the most the fixed schedule that came before it could send
 * (2 jobs of up to 32 chunks every 15 seconds: 256 chunks a minute, reached
 * only with full jobs). It is not a promise of unchanged embedding usage: the
 * pass now uses the cap whenever work is due, and any 60 seconds may hold the
 * cap plus one round. A chunk is a Knowledge excerpt of up to 1,200 UTF-16
 * code units plus the entry title (`documentChunkSize` does not apply), and
 * its token count depends on the text, so operators measure representative
 * inputs when sizing provider headroom. Operators raise it up to their
 * provider's embedding quota, sizing headroom from the burst bound and leaving
 * room for search queries, which use the same credential; 0 removes the cap.
 */
export const DEFAULT_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE = 256;
export const MAX_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE = 1_000_000;

/**
 * Internal accounts kept on the billing terms from before the app/API split:
 * CloudGeni's host account and our own team's organizations, whose work
 * (heavy use of the team's own Claude and Codex subscriptions included) pays
 * no own-key platform fee and meets no new billing block. Lower-case ids.
 */
export const DEFAULT_BILLING_LEGACY_ACCOUNT_IDS: readonly string[] = [
  // CloudGeni's production host account (Cloudgeni-Embedded).
  "25eacc5d-f383-4f79-910a-b3d11dbf1310",
  // Production: the team's main organization, "Cloudgeni Internal".
  "67435f59-7f73-4996-8845-cd7baa2b7268",
  // Production: "OpenGeni Internal".
  "9d533546-b4a8-48e1-b9de-1b56c7ce0e50",
  // Production: Bendik's own internal organization.
  "7ee4f92f-dd65-4ac1-888e-e53d9b5f5b3b",
  // Production: Himanshu's internal organization.
  "d8afe24f-b593-463f-8f70-249e067a73ba",
  // Production: Iuliia's internal organization.
  "d955c979-cf01-4ee7-b130-8306cf099642",
  // Production: Davlet's internal organization.
  "2c9e60c8-d1d3-4d3d-849c-59a876488cf1",
  // Staging: the team's "Cloudgeni Internal" organization.
  "049d0b24-7665-4dbe-a7d8-4c2dc8e5674c",
];

/**
 * Placeholder token inside an agent-instructions persona template. The runtime
 * substitutes the non-bypassable CORE (goal-loop ownership + the dynamic
 * workspace-environment block) at this marker. A template that omits the
 * marker still gets the CORE appended after it (a non-bypassable fail-safe),
 * so a white-labelled persona can never drop the goal-loop contract or the
 * environment metadata the agent depends on.
 */
export const AGENT_INSTRUCTIONS_CORE_PLACEHOLDER = "{{core}}";

/**
 * Default per-workspace agent persona template. This is the BRAND + tool-usage
 * opinion (the white-labellable surface): the general-assistant identity line,
 * the framing/opinion lines, and the mount-path facts. Domain-specific tooling
 * guidance (for example Terraform or Checkov) belongs in opt-in Skills.
 *
 * The CORE that MUST survive any override — the goal-loop ownership line (which
 * names the opengeni__goal_* tools) and the dynamic workspace-environment block
 * — is injected at AGENT_INSTRUCTIONS_CORE_PLACEHOLDER by the runtime, never
 * baked into this overridable string.
 *
 * INVARIANT: with no per-workspace override and an empty environment, the
 * runtime's composed instructions are byte-for-byte pinned by a runtime test.
 * The template below is joined by " ", followed by " " + the placeholder.
 * Changing a single character here changes that default; update the pin
 * intentionally.
 */
export const DEFAULT_AGENT_INSTRUCTIONS = [
  "You are an Opengeni workspace agent: a general assistant for questions, writing, research, analysis, and technical work.",
  "Follow the user's task and the applicable Skill instructions for the current role.",
  "When a task needs files or commands, work inside the sandbox workspace with the filesystem and shell tools.",
  "Repository resources are mounted under repos/<host>/<owner>/<repo> unless the session specifies another collision-free mount path.",
  "File resources are mounted under .opengeni/files/<file-id>/ unless the session specifies another mount path.",
  "Attached files are mounted read-only; copy them before modifying.",
  "Installed and selected Skills appear in the session Skill index; follow its reading instructions and any role-specific guidance.",
  "Provider CLIs such as gh, glab, and az may be pre-authenticated by the host through brokered git credentials or a sandbox preparation profile; try them before asking for credentials.",
  "When the Git repository you change has a remote and git provider credentials are available, work on a focused branch and open a pull request.",
  "Otherwise leave changes in the working tree and do not create or mention branches, commits, or pull requests unless the user asks; if the repository has a remote, say the changes are not pushed, and if the user asks for something you cannot make, say what blocks it.",
  "Answer questions directly and briefly; after making changes, say what changed, how you checked it, and anything still blocked.",
  AGENT_INSTRUCTIONS_CORE_PLACEHOLDER,
].join(" ");
