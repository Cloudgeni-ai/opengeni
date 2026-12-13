import type { Settings } from "@opengeni/config";
import {
  agentCloudIdentitiesFrom,
  sessionSlackAgent,
  type AgentCloudIdentities,
  type Session,
} from "@opengeni/contracts";
import { getSessionAgentChain, type Database } from "@opengeni/db";
import { workspaceAwsRoleResolver } from "./aws-role-run-credentials";
import {
  workspaceCloudIdentityResolvers,
  type CloudIdentityResolverDeps,
  type CloudIdentityResolverEntry,
} from "./cloud-identity-run-credentials";
import type { CloudIdentityResolver } from "./cloud-identity-resolver";

/** One cloud identity a session's commands receive. */
export type SessionCloudIdentityResolver = {
  cloud: "aws" | "azure" | "gcp";
  /** Notices name this domain. */
  providerDomain: string;
  /** Plain name of the material, for notices. */
  label: string;
  /**
   * The identity binding its last issued files come from (Azure, GCP), which
   * background renewal stays on; null for AWS.
   */
  binding: () => string | null;
  resolver: CloudIdentityResolver;
};

/**
 * The cloud identities a session's agent chose: those of the nearest agent
 * (its own, else the nearest chat above it with one, so workers use their
 * parent's choice). A cloud that agent leaves at the workspace default gets
 * the default, never a choice further up. Empty for a chat with no agent above
 * it, which uses the workspace defaults without reading anything. `session`,
 * when given, skips the read for such chats.
 */
export async function sessionCloudIdentityChoices(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    session?: Pick<Session, "id" | "agentId" | "rootSessionId" | "metadata"> | undefined;
  },
): Promise<AgentCloudIdentities> {
  const session = input.session;
  if (
    session &&
    !session.agentId &&
    session.rootSessionId === session.id &&
    sessionSlackAgent(session.metadata) === null
  ) {
    return {};
  }
  const agents = await getSessionAgentChain(db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
  });
  const nearest = agents[0];
  return nearest ? agentCloudIdentitiesFrom(nearest.cloudIdentities) : {};
}

/**
 * The session's cloud identities (AWS role, Azure and GCP identity) as
 * run-credential resolvers: one per cloud at most, its agent's choice or the
 * workspace default. A turn's resolution and the renewal for its background
 * commands after the turn both come from here. `bound`, for that renewal,
 * names the Azure and GCP bindings the turn handed over: only those renew
 * (none for a cloud whose identity is gone or paused), and no AWS role. With
 * `followSelection` (a later turn of the session has started), only while
 * they are still the session's selection: a later turn that chose another
 * identity of the cloud, paused or not, withdraws them. A renewal whose
 * identities or choices can't be read throws, so it never mistakes that for
 * removal.
 */
export async function sessionCloudIdentityResolvers(
  db: Database,
  settings: Settings,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    session?: Pick<Session, "id" | "agentId" | "rootSessionId" | "metadata"> | undefined;
  },
  /** Azure and GCP exchange seams. */
  deps: CloudIdentityResolverDeps = {},
  bound?: { azure?: string | undefined; gcp?: string | undefined; followSelection?: boolean },
): Promise<SessionCloudIdentityResolver[]> {
  const scope = { accountId: input.accountId, workspaceId: input.workspaceId };
  if (bound) {
    const { followSelection, ...bindings } = bound;
    // Unreadable choices throw here: the caller keeps the files and retries.
    const selected = followSelection
      ? await sessionCloudIdentityChoices(db, input).catch(() =>
          sessionCloudIdentityChoices(db, input),
        )
      : undefined;
    const found = await workspaceCloudIdentityResolvers(db, settings, scope, deps, bindings, {
      exact: true,
      ...(selected ? { selected } : {}),
    });
    return found.map(cloudIdentityEntry);
  }
  // Read twice before giving up; unreadable choices mean no cloud identities
  // this turn, never the defaults, which the agent may have chosen against.
  let choices: AgentCloudIdentities;
  try {
    choices = await sessionCloudIdentityChoices(db, input).catch(() =>
      sessionCloudIdentityChoices(db, input),
    );
  } catch {
    return [];
  }
  const groups = await Promise.all([
    workspaceAwsRoleResolver(db, settings, scope, { identityId: choices.aws ?? null }).then((aws) =>
      aws
        ? [
            {
              cloud: "aws" as const,
              providerDomain: "aws.amazon.com",
              label: "AWS role keys",
              binding: () => null,
              resolver: aws,
            },
          ]
        : [],
    ),
    workspaceCloudIdentityResolvers(db, settings, scope, deps, choices).then((found) =>
      found.map(cloudIdentityEntry),
    ),
  ]);
  return groups.flat();
}

function cloudIdentityEntry(found: CloudIdentityResolverEntry): SessionCloudIdentityResolver {
  return {
    cloud: found.cloud,
    providerDomain: found.cloud === "azure" ? "azure.microsoft.com" : "cloud.google.com",
    label: found.cloud === "azure" ? "Azure identity token" : "GCP identity token",
    binding: found.binding,
    resolver: found.resolver,
  };
}
