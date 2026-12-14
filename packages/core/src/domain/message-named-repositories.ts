import {
  githubRepositoryReferencesInText,
  type AccessGrant,
  type GitHubRepositoryReference,
  type RepositoryResourceRef,
  type ResourceRef,
} from "@opengeni/contracts";
import type { Observability } from "@opengeni/observability";

/** At most this many repositories a message names are attached by it. */
export const MESSAGE_NAMED_REPOSITORY_LIMIT = 5;

/**
 * At most this many names are looked up: bare `owner/name` words such as
 * `and/or` are candidates too, and must not crowd out a real one.
 */
const MESSAGE_NAMED_REPOSITORY_CANDIDATE_LIMIT = 20;

/** How long a message waits to find the repositories it names before it is sent without them. */
export const MESSAGE_NAMED_REPOSITORY_TIMEOUT_MS = 5_000;

export type MessageNamedRepositoryRequest = {
  grant: AccessGrant;
  workspaceId: string;
  /** Candidates from the message text, in order. */
  references: GitHubRepositoryReference[];
  /** What the chat already has plus what the message attaches itself. */
  attached: readonly ResourceRef[];
};

/**
 * Turns repository names from a message into the repositories to attach: each
 * one the workspace GitHub App (or the sender's own Your GitHub selection)
 * offers the sender now, as the repository picker would attach it. A name
 * nothing covers, or one that can't be told apart, attaches nothing.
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
 * schedule, event trigger, service or API key sends attaches nothing this
 * way, whatever its text names. Best effort: a failure or a slow GitHub sends
 * the message without them.
 */
/** A person's own signed-in session, not a program acting for them. */
function sentByPerson(grant: AccessGrant): boolean {
  return (
    grant.principalKind === "human_session" &&
    !grant.serviceInitiator &&
    !grant.serviceInitiatorContext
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
  try {
    const resolved = await Promise.race([
      resolve({
        grant: input.grant,
        workspaceId: input.workspaceId,
        references,
        attached: input.attached,
      }),
      new Promise<RepositoryResourceRef[]>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout([]), MESSAGE_NAMED_REPOSITORY_TIMEOUT_MS);
      }),
    ]);
    return resolved.slice(0, MESSAGE_NAMED_REPOSITORY_LIMIT);
  } catch (error) {
    deps.observability?.warn?.("Repositories named in a message could not be resolved", {
      workspaceId: input.workspaceId,
      errorClass: error instanceof Error ? error.name : "unknown",
    });
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}
