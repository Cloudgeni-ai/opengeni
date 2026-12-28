import { repositoryMembershipKey, resourceMountPath, type ResourceRef } from "@opengeni/contracts";
import {
  addTurnAttachedRepository,
  replaceAgentGitCredentials,
  runAgentRepositoryClone,
  turnAttachedRepositoryStatus,
  type GitCredentialTokenWriterSession,
  type SandboxLifecycleHookContext,
  type ToolResultFollowUp,
  type TurnToolCancellationFence,
} from "@opengeni/runtime";
import type { Agent } from "@openai/agents";
import type { MintedRunGitCredentials } from "../environment";
import type { ResumedTurnSandbox } from "../../sandbox-resume/services";
import type { WorkspaceMutationOptions } from "./sandbox-runtime";
import { REPOSITORY_ATTACH_TOOL_NAME } from "./repository-attach-approval";

type RepositoryResource = Extract<ResourceRef, { kind: "repository" }>;

/** What the API's `github_repository_attach` returns (session-repository-attach.ts). */
type AttachOutcome = {
  status: "attached" | "already_attached";
  repository: string;
  ref: string;
  mountPath: string;
  message: string;
};

/** Model-visible names the attach tool runs under. */
const ATTACH_TOOL_NAMES = new Set([
  REPOSITORY_ATTACH_TOOL_NAME,
  `opengeni__${REPOSITORY_ATTACH_TOOL_NAME}`,
]);

function parseOutcome(text: string): AttachOutcome | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.status !== "attached" && record.status !== "already_attached") return null;
  if (
    typeof record.repository !== "string" ||
    typeof record.ref !== "string" ||
    typeof record.mountPath !== "string" ||
    typeof record.message !== "string"
  ) {
    return null;
  }
  return record as AttachOutcome;
}

/**
 * The attach result's JSON text, and a way to put a changed one back in the
 * same shape: a plain string, one MCP text item, or a one-item list of them.
 */
function resultText(output: unknown): { text: string; replace: (text: string) => unknown } | null {
  if (typeof output === "string") return { text: output, replace: (text) => text };
  const item = Array.isArray(output) && output.length === 1 ? output[0] : output;
  if (
    item &&
    typeof item === "object" &&
    (item as { type?: unknown }).type === "text" &&
    typeof (item as { text?: unknown }).text === "string"
  ) {
    const replace = (text: string) => {
      const next = { ...(item as object), text };
      return Array.isArray(output) ? [next] : next;
    };
    return { text: (item as { text: string }).text, replace };
  }
  return null;
}

export type SameTurnRepositoryAttachDeps = {
  sessionId: string;
  /** The chat's repositories now (live membership), or null when unreadable. */
  liveResources: () => Promise<ResourceRef[] | null>;
  /** The turn's agent, set once it is built. */
  agent: () => Agent<any, any> | null;
  /** The turn's live box, or null while a lazy turn has not started one. */
  sandbox: () => ResumedTurnSandbox | null;
  /**
   * A lazy box another call already started, settling once its setup ran
   * (null when it failed); null when none is starting. That setup may have
   * read the turn's repositories before this attach added one.
   */
  startingSandbox?: () => Promise<ResumedTurnSandbox | null> | null;
  /** The session platform setup writes through on that box. */
  setupSession: (sandbox: ResumedTurnSandbox) => unknown;
  sandboxEnvironment: Record<string, string>;
  commandFence: () => TurnToolCancellationFence | null;
  mintGitCredentials: (
    resource: RepositoryResource,
  ) => Promise<MintedRunGitCredentials | undefined>;
  /** Stops the running renewal, once its writes have landed. */
  stopGitCredentialRenewal: () => Promise<void>;
  /** `refreshNow` writes the credentials at once, for a clone that may not have. */
  attachGitCredentialRenewal: (
    session: GitCredentialTokenWriterSession,
    credentials: MintedRunGitCredentials | undefined,
    sandbox?: ResumedTurnSandbox,
    options?: { refreshNow?: boolean },
  ) => Promise<void>;
  runWorkspaceMutationForSandbox: <T>(
    sandbox: ResumedTurnSandbox,
    operation: string,
    mutation: () => Promise<T>,
    observePhase?: undefined,
    options?: WorkspaceMutationOptions,
  ) => Promise<T>;
  publish: NonNullable<SandboxLifecycleHookContext["onRuntimeEvent"]>;
  warn: (message: string, fields: Record<string, string>) => void;
};

/**
 * Make a repository a person approved attaching (`github_repository_attach`)
 * usable in the same turn: mint Git credentials that cover it, clone it into
 * the live sandbox with the chat's credential helper, and keep renewing
 * them. A lazy turn that has no box yet clones it when the box starts. The
 * attach result then says so; when this can't be done it keeps the API's
 * "from the next turn" text, which stays true (the API attached it).
 *
 * The turn changes only once credentials covering the repository exist: mint,
 * then add it to the turn, install those credentials, clone and renew. A mint
 * that fails or returns nothing changes nothing, so a later attach of the
 * same repository can still do all of it. A clone that fails after that says
 * so; the next turn clones it. A lazy box another call started before then
 * may have been set up without it, so the follow-up waits for that setup and
 * clones into the box.
 *
 * Only the tool result changes: the instructions and tools stay as they are.
 *
 * The SDK runs approved calls in parallel, so two attaches approved together
 * take turns: each reads live membership, mints, installs and clones after
 * the other finished, and the later mint (covering both) is the one kept.
 */
export function createSameTurnRepositoryAttach(
  deps: SameTurnRepositoryAttachDeps,
): ToolResultFollowUp {
  let tail: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work, work);
    tail = run.catch(() => undefined);
    return run;
  };
  return async ({ toolName, output }) => {
    if (!ATTACH_TOOL_NAMES.has(toolName)) return output;
    const result = resultText(output);
    const outcome = result ? parseOutcome(result.text) : null;
    const agent = deps.agent();
    if (!result || !outcome || !agent) return output;
    const withMessage = (message: string) =>
      result.replace(JSON.stringify({ ...JSON.parse(result.text), message }));
    const attached =
      outcome.status === "attached"
        ? `Attached ${outcome.repository} (branch ${outcome.ref})`
        : `${outcome.repository} is already attached to this chat (branch ${outcome.ref})`;
    const notCloned = () =>
      withMessage(
        `${attached}, but it could not be cloned at ${outcome.mountPath} in this turn (the folder is in the way or the repository is unreachable). The next turn tries again.`,
      );
    return await inTurn(async () => {
      let added = false;
      try {
        const key = repositoryMembershipKey(`https://github.com/${outcome.repository}.git`);
        const live = await deps.liveResources();
        const resource = live?.find(
          (candidate): candidate is RepositoryResource =>
            candidate.kind === "repository" &&
            key !== null &&
            repositoryMembershipKey(candidate.uri) === key,
        );
        if (!resource) return output;
        // A Connected Machine keeps its own Git setup; the platform never clones there.
        if (deps.sandbox()?.established.backendId === "selfhosted") return output;
        if (turnAttachedRepositoryStatus(agent, resource) !== "absent") return output;
        const credentials = await deps.mintGitCredentials(resource);
        if (!credentials) return output;
        if (addTurnAttachedRepository(agent, resource) !== "added") return output;
        added = true;
        replaceAgentGitCredentials(agent, credentials);
        // From here every new setup clones it with these credentials. A box
        // whose setup started earlier may lack both, so wait for that setup
        // and clone into the box (the clone skips what is already there).
        const starting = deps.startingSandbox?.() ?? null;
        const started = starting ? await starting : null;
        // A box start already under way failed. When the turn remembers that
        // failure it starts no other box, so nothing clones it this turn; a
        // retryable failure is forgotten, and the next use starts a box that
        // clones it (the reply below).
        if (starting && !started && !deps.sandbox() && deps.startingSandbox?.()) return notCloned();
        const sandbox = started ?? deps.sandbox();
        if (sandbox?.established.backendId === "selfhosted") return notCloned();
        if (!sandbox) {
          return withMessage(
            `${attached}. The sandbox clones it at ${outcome.mountPath} when this turn first uses it; Git can use it in this turn.`,
          );
        }
        const session = deps.setupSession(sandbox);
        const fence = deps.commandFence();
        // A renewal write still under way could replace what the clone writes.
        await deps.stopGitCredentialRenewal();
        let cloned = false;
        let skippedMountPaths: readonly string[];
        try {
          ({ skippedMountPaths } = await deps.runWorkspaceMutationForSandbox(
            sandbox,
            "sameTurnRepositoryAttach",
            async () =>
              await runAgentRepositoryClone(agent, session as never, {
                environment: deps.sandboxEnvironment,
                onRuntimeEvent: deps.publish,
                ...(fence ? { commandRunner: fence.runSandboxCommand.bind(fence) } : {}),
              }),
            undefined,
            fence ? { commandFence: fence } : {},
          ));
          cloned = true;
        } finally {
          // The clone's outcome stands whether or not renewal could be set up.
          await deps
            .attachGitCredentialRenewal(
              session as GitCredentialTokenWriterSession,
              credentials,
              sandbox,
              { refreshNow: !cloned },
            )
            .catch((error: unknown) =>
              deps.warn("Git credential renewal for a repository attached mid-turn failed", {
                sessionId: deps.sessionId,
                errorClass: error instanceof Error ? error.name : typeof error,
              }),
            );
        }
        // Only this repository's skip matters; another optional one the
        // clone skipped again is that repository's story.
        if (skippedMountPaths.includes(resourceMountPath(resource))) {
          return notCloned();
        }
        return withMessage(
          `${attached} and cloned at ${outcome.mountPath}; Git can use it in this turn.`,
        );
      } catch (error) {
        deps.warn("A repository attached mid-turn could not be cloned in the same turn", {
          sessionId: deps.sessionId,
          errorClass: error instanceof Error ? error.name : typeof error,
        });
        // Before the turn changed, the API's next-turn text is still exact.
        return added ? notCloned() : output;
      }
    });
  };
}
