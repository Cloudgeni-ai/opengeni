import {
  findSessionRemovedRepositoryResource,
  githubRepositoryReferencesInText,
  type AccessGrant,
  type GitHubRepositoryReference,
  type RepositoryResourceRef,
  type ResourceRef,
  type SessionRemovedRepository,
} from "@opengeni/contracts";
import type { Observability } from "@opengeni/observability";
import { outsideAgentReach } from "../access";

/** At most this many repositories a message names are attached by it. */
export const MESSAGE_NAMED_REPOSITORY_LIMIT = 5;

/**
 * At most this many names are taken from a message: bare `owner/name` words
 * such as `and/or` or `src/app.ts` are candidates too. The resolver keeps
 * only owners the workspace has (no GitHub call) before it bounds the lookup,
 * so a pasted file list does not crowd out a real repository after it.
 */
const MESSAGE_NAMED_REPOSITORY_CANDIDATE_LIMIT = 200;

/** How long a message waits to find the repositories it names before it is sent without them. */
export const MESSAGE_NAMED_REPOSITORY_TIMEOUT_MS = 5_000;

export type MessageNamedRepositoryRequest = {
  grant: AccessGrant;
  workspaceId: string;
  /** Candidates from the message text, in order. */
  references: GitHubRepositoryReference[];
  /** What the chat already has plus what the message attaches itself. */
  attached: readonly ResourceRef[];
  /** Aborted when the message stops waiting (MESSAGE_NAMED_REPOSITORY_TIMEOUT_MS). */
  signal?: AbortSignal;
};

/**
 * Turns repository names from a message into the repositories to attach: each
 * one the workspace GitHub App offers the sender now, as the repository picker
 * would attach it. Your GitHub repositories are not looked up: attaching one
 * needs the person's acknowledgement in the picker. A name nothing covers, or
 * one that can't be told apart, attaches nothing.
 */
export type MessageNamedRepositoryResolver = (
  request: MessageNamedRepositoryRequest,
) => Promise<RepositoryResourceRef[]>;

/**
 * The repositories a person's message names that it attaches to the chat for
 * its turn, as if picked in the composer: naming one is the person asking for
 * it, so there is no approval. Only the person's own messages do this,
 * including through Slack, Teams or an embedding product acting for a linked
 * person, who could pick the same repositories themselves. One an agent,
 * schedule, event trigger, service, API key, outside agent (connected over the
 * organization MCP server) or worker-delegated token sends attaches nothing
 * this way, whatever its text names; nor does text the person didn't write
 * (Slack passes no resolver for a reaction or message shortcut on someone
 * else's message). A repository removed from the chat earlier is
 * not attached again by being named ("I removed acme/api, leave it"): the
 * picker or the agent's attach approval does that. Best effort: a failure or a
 * slow GitHub sends the message without them.
 */
/**
 * A person's own signed-in session, not a program acting for them: the same
 * rule as a hosted human session's grant (hostedHumanSessionPrincipalKind),
 * and not an outside agent's.
 */
function sentByPerson(grant: AccessGrant): boolean {
  return (
    grant.principalKind === "human_session" &&
    !grant.serviceInitiator &&
    !grant.serviceInitiatorContext &&
    grant.metadata?.delegated !== true &&
    outsideAgentReach(grant) === null
  );
}

export async function messageNamedRepositoryResources(
  deps: {
    messageRepositories?: MessageNamedRepositoryResolver | null | undefined;
    observability?: Pick<Observability, "warn"> | undefined;
  },
  input: {
    grant: AccessGrant;
    workspaceId: string;
    text: string | null | undefined;
    attached: readonly ResourceRef[];
    /** Repositories removed from the chat and not attached again since. */
    removed?: readonly SessionRemovedRepository[] | undefined;
  },
): Promise<RepositoryResourceRef[]> {
  const resolve = deps.messageRepositories;
  if (!resolve || !input.text || !sentByPerson(input.grant)) return [];
  const references = githubRepositoryReferencesInText(
    input.text,
    MESSAGE_NAMED_REPOSITORY_CANDIDATE_LIMIT,
  );
  if (references.length === 0) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = new AbortController();
  try {
    const resolved = await Promise.race([
      resolve({
        grant: input.grant,
        workspaceId: input.workspaceId,
        references,
        attached: input.attached,
        signal: abort.signal,
      }),
      new Promise<RepositoryResourceRef[]>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout([]), MESSAGE_NAMED_REPOSITORY_TIMEOUT_MS);
      }),
    ]);
    const removed = input.removed ?? [];
    return resolved
      .filter((resource) => !findSessionRemovedRepositoryResource(removed, resource))
      .slice(0, MESSAGE_NAMED_REPOSITORY_LIMIT);
  } catch (error) {
    deps.observability?.warn?.("Repositories named in a message could not be resolved", {
      workspaceId: input.workspaceId,
      errorClass: error instanceof Error ? error.name : "unknown",
    });
    return [];
  } finally {
    if (timer) clearTimeout(timer);
    abort.abort();
  }
}
