import {
  bundledSkillSelectionForAgentConfig,
  resolveAgentToolFamilies,
  type Session,
} from "@opengeni/contracts";
import {
  getExternalLinkTurnSnapshot,
  getWorkspaceVideoGenerationPolicy,
  listSkillDescriptors,
  listTurnCodemodeApprovals,
  listTurnGitHubGatewayApprovals,
  readSessionAgentPrompt,
  readSessionOrgAgentVersion,
  readSessionPromptEpochs,
  sessionCompactionRequestTrigger,
  sessionHasToolRouterHistory,
  sessionTurnHasFinalReplyNudge,
  type Database,
  type PrivateSubjectId,
} from "@opengeni/db";
import { finalReplyNudge } from "./final-reply";
import { EarlyRead } from "./early-reads";
import { PERSONAL_SKILL_MARKDOWN_MAX_BYTES } from "./tool-environment/policy";

type TurnStartScope = {
  db: Database;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
};

/**
 * The reads of turn preparation that need only the claimed turn. The attempt
 * starts them together; each step takes its answer where it used to read (see
 * EarlyRead for what that keeps the same).
 *
 * Not here, because an earlier answer would mean something else: whether an
 * external link is still live, credentials, admission, pending Steers and
 * additions, and everything that depends on the conversation's history.
 */
export function startTurnStartReads(
  input: Omit<TurnStartScope, "sessionId"> & {
    session: Pick<Session, "id" | "agent" | "bundledSkillIds">;
    executionGeneration: number;
    attemptId: string;
    /** `promptEpochModelKey` of the turn's execution policy. */
    modelKey: string;
    /** Whose personal Skills the Skill index lists. */
    privateSubject: PrivateSubjectId | null;
  },
) {
  const { db, accountId, workspaceId } = input;
  const sessionId = input.session.id;
  const scope = { accountId, workspaceId, sessionId };
  const fencedTurn = {
    ...scope,
    turn: {
      turnId: input.turnId,
      expectedExecutionGeneration: input.executionGeneration,
      expectedAttemptId: input.attemptId,
    },
  };
  const reads = {
    /** The organization agent version this chat runs, null for every other chat. */
    orgAgentVersion: new EarlyRead(() => readSessionOrgAgentVersion(db, fencedTurn)),
    agentPrompt: new EarlyRead(() => readSessionAgentPrompt(db, fencedTurn)),
    /**
     * The prompt epoch of the current live history on the turn's model, and the
     * newest one. Until this attempt's first request only its Skill versions
     * can change, where the turn's context snapshots are written; nothing after
     * them reads those from here.
     */
    promptEpochs: new EarlyRead(() =>
      readSessionPromptEpochs(db, { ...scope, modelKey: input.modelKey }),
    ),
    toolRouterHistory: new EarlyRead(() => sessionHasToolRouterHistory(db, scope)),
    skillDescriptors: new EarlyRead(() =>
      listSkillDescriptors(
        db,
        {
          accountId,
          workspaceId,
          ...(input.privateSubject ? { subjectId: input.privateSubject } : {}),
        },
        { personalSkillMarkdownMaxBytes: PERSONAL_SKILL_MARKDOWN_MAX_BYTES },
      ),
    ),
    videoGenerationPolicy: new EarlyRead(() => getWorkspaceVideoGenerationPolicy(db, workspaceId)),
    /** Frozen when the turn was created. Whether the link is still live is read where it counts. */
    externalLink: new EarlyRead(() =>
      getExternalLinkTurnSnapshot(db, { accountId, workspaceId }, input.turnId),
    ),
    /** Read again before the request itself, so a later request to compact is not missed. */
    compactionRequest: new EarlyRead(() =>
      sessionCompactionRequestTrigger(db, workspaceId, sessionId),
    ),
  };
  reads.orgAgentVersion.start();
  reads.agentPrompt.start();
  reads.promptEpochs.start();
  reads.externalLink.start();
  reads.compactionRequest.start();
  // The rest are started only for the chats whose preparation takes them.
  if (input.session.agent) reads.toolRouterHistory.start();
  if (resolveAgentToolFamilies(input.session.agent).skills !== false) {
    reads.skillDescriptors.start();
    if (sessionOffersVideoSkill(input.session)) reads.videoGenerationPolicy.start();
  }
  return reads;
}

export type TurnStartReads = ReturnType<typeof startTurnStartReads>;

/** Whether the chat's bundled Skills include video generation. */
export function sessionOffersVideoSkill(
  session: Pick<Session, "agent" | "bundledSkillIds">,
): boolean {
  const ids = bundledSkillSelectionForAgentConfig(session.bundledSkillIds, session.agent);
  return ids === undefined || ids.includes("builtin:video-generation");
}

/**
 * What an earlier attempt of the turn left behind, read beside the agent's
 * construction. A decision made after that is adopted from its own row, as one
 * made after these reads always was.
 */
export function startStoredWorkReads(input: TurnStartScope) {
  const { db, accountId, workspaceId, sessionId, turnId } = input;
  const turn = { accountId, workspaceId, sessionId, turnId };
  return {
    codemodeApprovals: new EarlyRead(() => listTurnCodemodeApprovals(db, turn)).start(),
    gatewayApprovals: new EarlyRead(() => listTurnGitHubGatewayApprovals(db, turn)).start(),
    /** Only an attempt of this turn writes the nudge, and none runs beside this one. */
    finalReplyNudged: new EarlyRead(() =>
      sessionTurnHasFinalReplyNudge(
        db,
        workspaceId,
        sessionId,
        turnId,
        finalReplyNudge(turnId).content[0]!.text,
      ),
    ).start(),
  };
}

export type StoredWorkReads = ReturnType<typeof startStoredWorkReads>;
