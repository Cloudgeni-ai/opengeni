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
  workspaceCloudIdentitySelection,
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
 * (none for a cloud whose identity is gone), and no AWS role. A renewal whose
 * identities can't be read throws, so it never mistakes that for removal.
 */
export async function sessionCloudIdentityResolvers(
  db: Database,
  settings: Settings,
  input: SessionCloudIdentityInput,
  /** Azure and GCP exchange seams. */
  deps: CloudIdentityResolverDeps = {},
  bound?: { azure?: string | undefined; gcp?: string | undefined },
): Promise<SessionCloudIdentityResolver[]> {
  if (bound) {
    const scope = { accountId: input.accountId, workspaceId: input.workspaceId };
    const found = await workspaceCloudIdentityResolvers(db, settings, scope, deps, bound, {
      exact: true,
    });
    return found.map(cloudIdentityEntry);
  }
  return (await sessionCloudIdentitySelection(db, settings, input, deps)).resolvers;
}

type SessionCloudIdentityInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  session?: Pick<Session, "id" | "agentId" | "rootSessionId" | "metadata"> | undefined;
};

/**
 * A turn's cloud identities ({@link sessionCloudIdentityResolvers}), and
 * whether the turn should withdraw Azure and GCP files an earlier turn left
 * for its background commands (`withdrawsEarlier`): the session's selection
 * was read and gives no usable Azure or GCP identity in a workspace that has
 * one, for instance an identity of the cloud that is paused. A turn that has
 * one writes its own files, which replace earlier ones; an unreadable
 * selection withdraws nothing.
 */
export async function sessionCloudIdentitySelection(
  db: Database,
  settings: Settings,
  input: SessionCloudIdentityInput,
  deps: CloudIdentityResolverDeps = {},
): Promise<{ resolvers: SessionCloudIdentityResolver[]; withdrawsEarlier: boolean }> {
  const scope = { accountId: input.accountId, workspaceId: input.workspaceId };
  // Read twice before giving up; unreadable choices mean no cloud identities
  // this turn, never the defaults, which the agent may have chosen against.
  let choices: AgentCloudIdentities;
  try {
    choices = await sessionCloudIdentityChoices(db, input).catch(() =>
      sessionCloudIdentityChoices(db, input),
    );
  } catch {
    return { resolvers: [], withdrawsEarlier: false };
  }
  const [aws, clouds] = await Promise.all([
    workspaceAwsRoleResolver(db, settings, scope, { identityId: choices.aws ?? null }).then(
      (role) =>
        role
          ? [
              {
                cloud: "aws" as const,
                providerDomain: "aws.amazon.com",
                label: "AWS role keys",
                binding: () => null,
                resolver: role,
              },
            ]
          : [],
    ),
    workspaceCloudIdentitySelection(db, settings, scope, deps, choices),
  ]);
  return {
    resolvers: [...aws, ...clouds.resolvers.map(cloudIdentityEntry)],
    withdrawsEarlier: clouds.configured && clouds.resolvers.length === 0,
  };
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
