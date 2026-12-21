import {
  resolveSessionFirstPartyMcpTools,
  resolveTurnExecutionPolicyV1,
  type Settings,
} from "@opengeni/config";
import {
  mergeToolRefs,
  readTurnExecutionPolicyV1,
  type SessionGoal,
  type ToolRef,
} from "@opengeni/contracts";
import {
  enqueueSessionWorkflowWakeIfRunnable,
  getSessionGoal,
  isSessionDefinitivelyDeleted,
  getSessionTurn,
  materializeGoalContinuation,
  readSessionBillingOrigin,
  requireSession,
  requireWorkspace,
} from "@opengeni/db";
import type {
  ControlActivityServices,
  MaybeContinueGoalInput,
  MaybeContinueGoalResult,
} from "./types";
import {
  modelFundingForAdmission,
  goalRunBudgetBlocked,
  goalSessionUsageLimitBlocked,
  recordSessionUsageLimitEvent,
  resolveGoalModelAdmission,
} from "@opengeni/core";
export { goalContinuationModelDecision, goalRunBudgetBlocked } from "@opengeni/core";
import { turnCredentialRestriction } from "./agent-turn/credential-restriction";

export function createGoalActivities(services: () => Promise<ControlActivityServices>) {
  const steps = goalSteps(services);
  return {
    enqueueGoalRetryWake: steps.enqueueGoalRetryWake,
    // The activity result keeps its recorded shape: `action` only.
    maybeContinueGoal: async (input: MaybeContinueGoalInput): Promise<MaybeContinueGoalResult> => ({
      action: (await steps.continueGoal(input)).action,
    }),
  };
}

/** The workflow's goal step (`maybeContinueGoal`) run from a turn's end
 * (`createTurnEndGoalContinuation`), with a deferred continuation's pacing
 * deadline. Not an activity. */
export function createTurnEndGoalStep(services: () => Promise<ControlActivityServices>) {
  return goalSteps(services).continueGoal;
}

function goalSteps(services: () => Promise<ControlActivityServices>) {
  async function enqueueGoalRetryWake(input: MaybeContinueGoalInput): Promise<void> {
    const { db } = await services();
    await enqueueSessionWorkflowWakeIfRunnable(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      temporalWorkflowId: input.workflowId,
      reason: "goal_retry",
      // A permanently invalid goal must not become a tight workflow loop. One
      // durable retry after a short delay preserves liveness without scanning.
      notBefore: new Date(Date.now() + 30_000),
    });
  }

  async function maybeContinueGoal(
    input: MaybeContinueGoalInput,
  ): Promise<MaybeContinueGoalResult & { notBefore?: Date }> {
    const service = await services();
    const { db, bus } = service;
    const catalogSourceSettings = service.catalogSourceSettings ?? service.settings;
    // Cheap pre-read: the common goal-less session skips the budget queries.
    const existingGoal = await getSessionGoal(db, input.workspaceId, input.sessionId);
    if (!existingGoal || existingGoal.status !== "active") {
      return { action: "none" };
    }
    // Loaded before the budget check so the codex-billed predicate and the
    // synthesized turn use the SAME effective policy. An explicit per-turn
    // model can differ from the persisted session default; follow-up goal work
    // follows effective defaults: a started turn or a newer explicit settings
    // boundary. Admission-rejected turns cannot poison that projection.
    // Kept below the goal-less fast path so a non-goal session still skips the
    // reads entirely.
    const session = await requireSession(db, input.workspaceId, input.sessionId);
    // Terminal sessions retain their goal for human recovery, but cannot
    // continue. Do not validate an obsolete model before the locked guard gets
    // the chance to reject that work; otherwise a deterministic error retries.
    if (session.status === "failed" || session.status === "cancelled") {
      return { action: "none" };
    }
    const workspace = await requireWorkspace(db, input.workspaceId);
    const modelDecision = await resolveGoalModelAdmission(db, catalogSourceSettings, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      model: session.model,
      codexCompactionMode: session.codexCompactionMode,
      latencyMode: session.latencyMode,
    });
    const settings = modelDecision.settings;
    const continuationModel = modelDecision.model;
    const continuationReasoningEffort = session.reasoningEffort;
    const continuationLatencyMode = session.latencyMode;
    const modelPolicyBlocked = modelDecision.blocked;
    const turnExecutionPolicy = modelPolicyBlocked
      ? undefined
      : resolveTurnExecutionPolicyV1(settings, {
          modelId: continuationModel,
          requestedModelId: null,
          modelSource: "continuation",
          reasoningEffort: continuationReasoningEffort,
          reasoningSource: "continuation",
          latencyMode: continuationLatencyMode,
          latencyModeSource: "continuation",
        });
    const continuationPolicy: NonNullable<
      Parameters<typeof materializeGoalContinuation>[1]["policy"]
    > = {
      model: continuationModel,
      reasoningEffort: continuationReasoningEffort,
      latencyMode: continuationLatencyMode,
      ...(turnExecutionPolicy ? { turnExecutionPolicy } : {}),
      tools: withFirstPartyTools(settings, session.tools),
      sandboxBackend: session.sandboxBackend,
    };
    const decision = await materializeGoalContinuation(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      workflowId: input.workflowId,
      defaultMaxAutoContinuations: settings.goalMaxAutoContinuations ?? null,
      // Pacing between consecutive no-input continuations (never a cap). The
      // materializer re-arms a delayed outbox wake and returns `deferred`.
      idleBackoff: {
        scheduleMs: settings.goalIdleBackoffMs,
        maxMs: settings.goalIdleBackoffMaxMs,
      },
      // A model-policy block takes precedence: it is deterministic (a budget
      // pause can clear on its own; a policy pause needs a model/policy change)
      // and rides the same visible-pause channel.
      admission: async (tx, causalTurn) => {
        // The materializer selects this exact causal row under its session/goal
        // locks and freezes policy only after admission returns. Never infer
        // credential authority from the generated continuation's payload.
        const sourceTurn = causalTurn
          ? await getSessionTurn(tx, input.workspaceId, causalTurn.id)
          : null;
        if (causalTurn && (!sourceTurn || sourceTurn.sessionId !== input.sessionId)) {
          throw new Error("Goal continuation source turn is unavailable");
        }
        const sourcePolicy = readTurnExecutionPolicyV1(sourceTurn?.metadata);
        if (turnExecutionPolicy) {
          const credentialRestriction = turnCredentialRestriction(
            sourcePolicy.kind === "valid" ? sourcePolicy.policy : turnExecutionPolicy,
            session.metadata,
          );
          continuationPolicy.turnExecutionPolicy = credentialRestriction
            ? { ...turnExecutionPolicy, credentialRestriction }
            : turnExecutionPolicy;
        }
        // a reached task usage limit pauses the goal with its own
        // reason before any funding gate; a read failure aborts materialization.
        const usageLimitBlocked = modelPolicyBlocked
          ? null
          : await goalSessionUsageLimitBlocked(tx, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
            });
        if (usageLimitBlocked) {
          recordSessionUsageLimitEvent(service.observability, "goal", "reached");
        }
        const budgetBlocked = modelPolicyBlocked
          ? null
          : (usageLimitBlocked ??
            (await goalRunBudgetBlocked(
              { ...service, settings, db: tx },
              {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                model: continuationModel,
                initiatingHumanSubjectId: causalTurn?.initiatingHumanSubjectId ?? null,
                // The continuation inherits the chat's origin: fund it the same way.
                billingOrigin: () =>
                  readSessionBillingOrigin(tx, {
                    accountId: input.accountId,
                    workspaceId: input.workspaceId,
                    sessionId: input.sessionId,
                  }),
              },
            )));
        const pausedReason = modelPolicyBlocked
          ? modelDecision.pausedReason
          : budgetBlocked?.pausedReason;
        return {
          budgetBlocked: modelPolicyBlocked ?? budgetBlocked?.message ?? null,
          ...(pausedReason ? { budgetPausedReason: pausedReason } : {}),
        };
      },
      policy: continuationPolicy,
      // Long-wait guidance is only given when `wait_for_input` is actually in this
      // session's effective first-party selection (the same source the worker
      // signs into the delegated token and the API uses to register tools), so
      // a pre-existing narrowed selection is never told to call a missing tool.
      prompt: (goal, autoContinuation, cap) => {
        const effectiveFirstPartyTools = resolveSessionFirstPartyMcpTools(
          settings,
          session,
          workspace.settings,
        );
        return goalContinuationPrompt(goal, autoContinuation, cap, {
          inputWaitAvailable: effectiveFirstPartyTools.includes("wait_for_input"),
          humanInputRespondAvailable: effectiveFirstPartyTools.includes(
            "session_human_input_respond",
          ),
        });
      },
    });
    if (decision.events.length > 0) {
      await bus.publish(input.workspaceId, input.sessionId, decision.events);
    }
    return decision.action === "deferred"
      ? { action: decision.action, notBefore: decision.notBefore }
      : { action: decision.action };
  }

  async function continueGoalUnlessDeleted(
    input: MaybeContinueGoalInput,
  ): Promise<MaybeContinueGoalResult & { notBefore?: Date }> {
    try {
      return await maybeContinueGoal(input);
    } catch (error) {
      const { db } = await services();
      if (
        await isSessionDefinitivelyDeleted(db, input.workspaceId, input.sessionId, input.accountId)
      )
        return { action: "none" };
      throw error;
    }
  }

  return { enqueueGoalRetryWake, continueGoal: continueGoalUnlessDeleted };
}

export function goalContinuationFundedWithoutCredits(
  settings: Settings,
  model: string,
  codexBilled: boolean,
): boolean {
  return modelFundingForAdmission(settings, model, codexBilled).fundedWithoutCredits;
}

export function goalContinuationPrompt(
  _goal: SessionGoal,
  _autoContinuation: number,
  _cap: number | null,
  options: { inputWaitAvailable?: boolean; humanInputRespondAvailable?: boolean } = {},
): string {
  const waitingGuidance = options.inputWaitAvailable
    ? [
        "Waiting on child sessions, background commands, or external events:",
        "- When further progress depends on work already in flight, do not sleep, loop, or poll session or command state repeatedly.",
        "- If progress depends on work already in flight and the wait is long or uncertain, call opengeni__wait_for_input with a concrete reason and timeoutSeconds, then end your turn immediately. A preliminary status check is not required. Relevant session input or the safety deadline will start a new turn, and this goal stays active.",
        "- No short execution wait is required first. Choose the safety deadline for the dependency or a meaningful monitoring cadence; an out-of-turn wait may span hours or days within the tool's limits. Do not schedule model wakeups merely to repeat reassurance. Honor explicit user/task/Skill check or update cadences within existing authority.",
        "- If the immediately preceding user-facing update already reported this same unchanged wait, do not restate it or produce another equivalent final answer. Call opengeni__wait_for_input and end the turn. Report only material new state or a newly discovered blocker, unless an explicit user/task/Skill update cadence calls for an update.",
        "- If you are blocked on a human decision, use opengeni__goal_pause under the blocked audit below instead.",
        "",
      ]
    : [];
  const childNoticeGuidance = [
    "Child lifecycle notices:",
    "- A `child_requires_action` update means a worker you spawned is blocked on a question or a tool approval and will not progress until it is answered. " +
      (options.humanInputRespondAvailable
        ? "If you know the answer to its question from your task context, answer it with opengeni__session_human_input_respond before the person has to (pass the worker's sessionId, the requestId and question ids from the notice, and a response); the first answer wins, and an alreadyAnswered result means someone else answered first. When the question asks for agent work you can do, such as starting a reviewer or worker, do that work and then answer. Leave questions only a person can answer (decisions, preferences, credentials, approvals) to the person, and never answer a question meant for the person on their behalf; a question marked humanOnly can only be answered by the person. "
        : "") +
      "Tool approvals can only be decided by a human. If you cannot resolve the blocker yourself, report the exact blocker (worker session id, the question); if it prevents further goal progress, pause under the blocked audit instead of retrying the worker or treating a human decision as an in-flight wait.",
    "- `child_requires_action_resolved`, `child_paused`, `child_waiting_capacity`, and `child_progress` updates are informational: a resolved notice means the worker is moving again; a paused worker needs a human or you to resume it; a capacity wait resumes by itself; a progress note needs no action.",
    "",
  ];
  return [
    "Automatic goal continuation (generated input, not a new user request or grant of authority). Resume established work toward the full applied objective and verify its requested end state.",
    "",
    "Goal recovery:",
    "- Use the current applied goal frozen for this turn, including its success criteria, root constraints, and report requirements, as the authoritative objective. Pending proposals and older goal revisions do not replace it; change it only through the authorized goal-mutation controls, without widening authority.",
    "- Treat this continuation as re-entry into the full objective, not as a request to perform one step and stop.",
    "- Resume from established work and relevant evidence rather than restarting discovery or a full reconciliation on every turn. Perform full reconciliation or a comprehensive audit when the goal, user, or applicable Skill calls for it, when uncertainty or recovery warrants it, or when required by risk or a gate.",
    "- Do not rely on previous assistant claims of progress or completion; use them only to locate authoritative evidence.",
    "- If authoritative evidence already proves the full objective, call opengeni__goal_complete instead of manufacturing more work.",
    "- Before repeating a state-setting action, verify whether its desired state already holds, using relevant evidence that remains valid or a fresh check when needed. If it does, do not repeat it; continue the overall goal.",
    "",
    "Continuation behavior:",
    "- This goal persists across turns. A runtime boundary can end one turn without shrinking the objective; the next continuation resumes the same full objective.",
    "- Keep working until the requested end state is true and verified. Do not end the turn merely because one useful action completed, and do not redefine success around a smaller or easier task.",
    "- An incomplete-status report is not a substitute for continuing the work. If the remaining problem can be investigated or addressed within your current authority, continue that work in this turn rather than returning another equivalent status-only final.",
    "- Distinguish unfinished work from a blocker that actually requires human input or external change; use the existing waiting and blocked audits only when their conditions hold.",
    "- Temporary rough edges are acceptable while the work is moving in the right direction. Completion still requires the requested end state to be true and verified.",
    "",
    "Work from evidence:",
    "Use authoritative workspace and external evidence, including prior tool results that remain relevant and valid. Reuse evidence only for the requirement, scope, version, and state it actually establishes; recheck changed, stale, uncertain, or insufficient evidence. Conversation summaries and assistant claims are pointers, not proof. Do not infer progress or evidence validity merely from this continuation. Improve, replace, or remove existing work as needed within authority to satisfy the actual objective.",
    "",
    "Progress visibility:",
    "If a planning tool is available and the next work is meaningfully multi-step, use it to show a concise plan tied to the real objective. Keep the plan current as steps complete or the next best action changes. Skip planning overhead for trivial one-step progress, and do not treat a plan update as a substitute for doing the work.",
    "",
    "Fidelity:",
    "- Optimize each turn for movement toward the requested end state, not for the smallest stable-looking subset or easiest passing change.",
    "- Do not substitute a narrower, safer, smaller, merely compatible, or easier-to-test solution because it is more likely to pass current tests.",
    "- Treat alignment as movement toward the requested end state. An edit is aligned only if it makes the requested final state more true; useful-looking behavior that preserves a different end state is misaligned.",
    "",
    "Completion audit:",
    "Before deciding that the goal is achieved, treat completion as unproven and verify it against the actual current state. This full completion audit is required even when ordinary continuation did not need full reconciliation; reuse still-valid authoritative evidence, but refresh it when the requirement or gate requires a fresh check:",
    "- Derive concrete requirements from the objective and any referenced files, plans, specifications, issues, or user instructions.",
    "- Preserve the applied objective's scope; do not redefine success around the work that already exists.",
    "- For every explicit requirement, named artifact, command, test, gate, invariant, and deliverable, identify and inspect the authoritative evidence that would prove it.",
    "- Match verification scope to requirement scope. Treat uncertain, indirect, incomplete, or missing evidence as not achieved and continue working.",
    "- The audit must prove completion, not merely fail to find obvious remaining work.",
    "- For document report deliverables (a document the user asked for, or a report too long for chat), follow the Documents Skill: create the durable native document first, inspect its relevant final head after the last edit, and provide the returned artifact reference. Declare report requirements through the available goal tools before authoring and satisfy every persisted report requirement with verified artifact delivery evidence before completion. Sandbox paths and raw file IDs do not prove report delivery. If artifact tooling or access is unavailable, keep that deliverable incomplete and state the blocker; never invent proof or silently substitute a local report. Ordinary chat answers, short progress updates, source-code links, requested Word, Excel, PDF or PowerPoint files, and explicitly requested local-file work remain outside this report contract.",
    "",
    "Do not rely on intent, partial progress, memory of earlier work, or a plausible final answer as proof of completion. Call opengeni__goal_complete with concrete evidence only when the full objective is actually achieved and no required work remains.",
    "Goal evidence is a short proof for the ledger, not the deliverable. Put the requested user-facing answer, or a concise summary and retained artifact link, in goal_complete's reply: it is shown exactly as written and ends this turn, so call goal_complete on its own once you have seen your last results. Without a reply, finish this same turn with the requested user-facing answer after goal_complete succeeds. Goal completion stops future automatic continuations. Never compress a report into evidence or omit the final reply.",
    "Goal progress notes are short human-readable milestone statuses, not raw transcripts or continuation instructions. Keep normal spaces and summarize detail instead of squeezing words into a ledger field. The text and successCriteria fields each allow 8192 UTF-8 bytes, progressNote allows 8192 UTF-8 bytes, rationale allows 2048 UTF-8 bytes, and evidence allows 8192 characters.",
    "",
    ...waitingGuidance,
    ...childNoticeGuidance,
    "Blocked audit:",
    "- Base persistence on evidence, not a fixed number of turns or retries. Investigate recoverable failures and try plausible safe alternatives within current authority when they could materially advance the goal; do not exhaust every imaginable alternative or repeat an unchanged failure without a reason to expect progress.",
    "- A definitive missing permission, required human decision, or external prerequisite with no actionable authorized path can justify pausing immediately. State the concrete blocker, relevant evidence or attempted alternatives, and what must change to resume. Tool approvals remain human-only.",
    "- A task that seems infeasible, missing data or a result you cannot verify is not by itself a reason to pause: try the plausible in-scope alternatives, and if you still pause, name the ones you tried in the rationale.",
    "- If progress depends on work already in flight or a meaningful timed recheck, use the available waiting mechanism rather than pausing the goal; continue any independent authorized work first.",
    "- Do not pause merely because the work is hard, slow, uncertain, incomplete, or would benefit from clarification.",
    "- When no meaningful authorized progress remains and the blocker requires human input or an external change that cannot be handled by an available wait or monitoring mechanism, call opengeni__goal_pause with the concrete blocker instead of repeatedly reporting it while leaving the goal active.",
    "",
    "Do not call opengeni__goal_complete or opengeni__goal_pause unless the corresponding audit above is satisfied.",
  ].join("\n");
}

/**
 * Ensures a session/turn carries the first-party "opengeni" MCP server, which
 * hosts set_session_title, the goal tools, and the permission-gated
 * orchestration/environment/github tools. Attached to EVERY session/turn (not
 * just goal-bearing ones); built-in tool refs are not auto-added to empty tool
 * lists anywhere else in the pipeline. No-op when the server is not configured.
 */
export function withFirstPartyTools(settings: Settings, tools: ToolRef[]): ToolRef[] {
  if (!settings.mcpServers.some((server) => server.id === "opengeni")) {
    return tools;
  }
  return mergeToolRefs(tools, [{ kind: "mcp", id: "opengeni" }]);
}
