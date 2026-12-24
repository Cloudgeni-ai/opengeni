import type { Settings } from "@opengeni/config";
import {
  gitCredentialBindingIdForRepository,
  gitRemoteIdentity,
  type ConnectionCredentialsPort,
  type ResourceRef,
} from "@opengeni/contracts";
import {
  getSessionResourcesForAuthority,
  getSessionRootId,
  getSessionTurnForAttempt,
  type Database,
  type SessionTurnForExecution,
} from "@opengeni/db";
import {
  connectedMachinePersonalGitBrokerOrigin,
  createPersonalGitExecEnvironment,
  personalGitHubSetupUrl,
  personalRepositoryUrisForMachine,
} from "./connected-machine-personal-git";
import {
  buildPersonalGitHubGitCredentials,
  personalGitHubGatewayProxyPass,
} from "./personal-github-git-credentials";
import {
  gitCredentialAuthorityForTurn,
  mintPersonalGitHubRunGitCredentials,
} from "./run-git-credentials";

export type AttemptPersonalGitEnvironmentInput = {
  db: Database;
  settings: Settings;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  /** The exact agent attempt the command runs for. */
  attemptId: string;
  /** Defaults to the deployment's own personal GitHub Git broker consumer. */
  personalGitHubCredentials?: ConnectionCredentialsPort["gitCredentials"] | null;
  onError?: (error: unknown) => void;
};

/**
 * The chat's Your GitHub repositories one exact attempt may use as the person:
 * those its turn accepted that are still attached to the chat, each under the
 * same binding the turn accepted it with.
 */
export function acceptedPersonalRepositoriesForAttempt(
  turn: Pick<SessionTurnForExecution, "personalConnectionDelegations">,
  liveResources: readonly ResourceRef[] | null | undefined,
): ResourceRef[] {
  const accepted = new Map<string, string>();
  for (const delegation of turn.personalConnectionDelegations ?? []) {
    const selection = delegation.personalGitHubRepositorySelection;
    if (!selection) continue;
    for (const repository of selection.repositories) {
      accepted.set(
        gitRemoteIdentity(repository.canonicalUrl, "github"),
        selection.credentialBindingId,
      );
    }
  }
  if (accepted.size === 0) return [];
  return (liveResources ?? []).filter(
    (resource) =>
      resource.kind === "repository" &&
      resource.connectionType === "github_personal" &&
      accepted.get(gitRemoteIdentity(resource.uri, "github")) ===
        gitCredentialBindingIdForRepository(resource, "github"),
  );
}

/**
 * The per-command Your GitHub environment one exact agent attempt's command
 * gets on a Connected Machine outside its turn's own sandbox route (`run_on`):
 * the same pass, Git rules and gh gateway request an agent-turn command gets
 * there, minted for that attempt's accepted repositories that are still
 * attached to the chat, and never more. The minter rechecks the attempt, the
 * connection and the accepted repository set itself.
 *
 * Undefined when the attempt has no Your GitHub repositories (the command
 * then runs exactly as before). Every Your GitHub repository the attempt
 * accepted or the chat has is routed: one detached since, or that the turn has
 * no access to, stops with the reason, as on the turn's own machine, instead
 * of reaching GitHub as the machine. Throws when the
 * attempt is no longer live in a chat with Your GitHub repositories, so the
 * caller refuses the command.
 */
export async function personalGitExecEnvironmentForAttempt(
  input: AttemptPersonalGitEnvironmentInput,
): Promise<Readonly<Record<string, string>> | undefined> {
  const turn = await getSessionTurnForAttempt(
    input.db,
    input.workspaceId,
    input.sessionId,
    input.attemptId,
  );
  if (!turn) {
    const sessionResources = await getSessionResourcesForAuthority(
      input.db,
      input.workspaceId,
      input.sessionId,
    );
    const personal = (sessionResources ?? []).some(
      (resource) => resource.kind === "repository" && resource.connectionType === "github_personal",
    );
    if (!personal) return undefined;
    throw new Error("the calling attempt is no longer live");
  }
  const acceptedUris = (turn.personalConnectionDelegations ?? []).flatMap(
    (delegation) =>
      delegation.personalGitHubRepositorySelection?.repositories.map(
        (repository) => repository.canonicalUrl,
      ) ?? [],
  );
  if (acceptedUris.length === 0) return undefined;
  const liveResources =
    (await getSessionResourcesForAuthority(input.db, input.workspaceId, input.sessionId)) ?? [];
  const resources = acceptedPersonalRepositoriesForAttempt(turn, liveResources);
  const attachedUris = personalRepositoryUrisForMachine(liveResources);
  const attached = new Set(attachedUris.map((uri) => gitRemoteIdentity(uri, "github")));
  const repositoryUris = [
    ...attachedUris,
    ...acceptedUris.filter((uri) => !attached.has(gitRemoteIdentity(uri, "github"))),
  ];
  const brokerOrigin = connectedMachinePersonalGitBrokerOrigin(input.settings);
  const provider = createPersonalGitExecEnvironment({
    mint: async () => {
      const rootSessionId = await getSessionRootId(input.db, input.workspaceId, input.sessionId);
      if (!rootSessionId) {
        throw new Error("personal GitHub Git credential authority is no longer current");
      }
      const personalGitHubCredentials =
        input.personalGitHubCredentials === undefined
          ? buildPersonalGitHubGitCredentials(input.db, input.settings)
          : input.personalGitHubCredentials;
      return await mintPersonalGitHubRunGitCredentials(input.settings, resources, {
        scope: { accountId: input.accountId, workspaceId: input.workspaceId },
        authority: gitCredentialAuthorityForTurn({
          sessionId: input.sessionId,
          rootSessionId,
          attemptId: input.attemptId,
          turn,
        }),
        personalGitHubCredentials: personalGitHubCredentials ?? undefined,
        ...(brokerOrigin ? { personalGitBrokerOrigin: brokerOrigin } : {}),
      });
    },
    repositoryUris,
    brokerOrigin,
    setupUrl: personalGitHubSetupUrl(input.settings, input.workspaceId),
    githubGateway: true,
    gatewayProxyPass: personalGitHubGatewayProxyPass(input.settings),
    ...(input.onError ? { onError: input.onError } : {}),
  });
  return await provider();
}
