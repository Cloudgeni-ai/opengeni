import type { UserResourceDelegation } from "./connections";

export type UserResourceKind =
  | "connection"
  | "document"
  | "variable_set"
  | "rig"
  | "connected_machine"
  | "subscription_connection";

export type UserResourceGrantAction =
  | "connection.use"
  | "document.read"
  | "variable_set.use"
  | "rig.use"
  | "connected_machine.use"
  | "subscription_connection.use";

export type UserResourceAuthorityGrant = {
  grantId: string;
  targetWorkspaceId: string;
  targetSessionId: string | null;
  action: UserResourceGrantAction;
  mode: "once" | "session" | "always";
  context: "user_private" | "workspace_shared";
  authorityEpoch: number | null;
  generation: number;
  status: "active" | "consumed" | "revoked" | "expired";
  expiresAt: string | null;
  delegation: UserResourceDelegation;
};

export type UserResourceAuthoritySummary = {
  authorityId: string;
  resourceKind: UserResourceKind;
  resourceId: string;
  originWorkspaceId: string | null;
  generation: number;
  status: "active" | "retained" | "revoked";
  grants: UserResourceAuthorityGrant[];
};

export type ListUserResourceAuthoritiesOptions = {
  resourceKind: Exclude<UserResourceKind, "connection">;
  cursor?: string | undefined;
  limit?: number | undefined;
};

export type ListUserResourceAuthoritiesResponse = {
  scope: "user";
  authorities: UserResourceAuthoritySummary[];
  nextCursor: string | null;
};

export type IssueUserResourceGrantRequest =
  | {
      scope: "user";
      resourceKind: Exclude<UserResourceKind, "connection">;
      mode: "session";
      context: "user_private" | "workspace_shared";
      sessionId: string;
      expectedAuthorityEpoch: number;
      workspaceSharedAcknowledged?: boolean | undefined;
    }
  | {
      scope: "user";
      /** `connection` turns your own login on for your messages in this
       * workspace (its `authorityId` from `listOwnConnectionAccounts`). */
      resourceKind: UserResourceKind;
      mode: "always";
      context: "user_private" | "workspace_shared";
      sessionId?: null | undefined;
      expectedAuthorityEpoch?: null | undefined;
      workspaceSharedAcknowledged?: boolean | undefined;
    };

export type UserResourceGrantMutationResponse = {
  scope: "user";
  grant: UserResourceAuthorityGrant;
};

export type RevokeUserResourceGrantResponse = {
  scope: "user";
  grant: {
    grantId: string;
    generation: number;
    status: "revoked";
    revokedAt: string;
  };
};

/** Your own things that you turn on workspace by workspace. */
export type OwnResourceReachKind = "connection" | "subscription_connection" | "connected_machine";

/** One of your workspaces in "Where it works" for your own login, plan or machine. */
export type OwnResourceReachWorkspace = {
  workspaceId: string;
  name: string;
  /** Your Personal workspace. */
  personal: boolean;
  /** The workspace this was asked from. */
  current: boolean;
  /** It works here for your own messages. Nobody else's messages ever use it. */
  on: boolean;
  /** Always on here: logins and plans in your Personal workspace. */
  alwaysOn: boolean;
  /** You may turn it on or off here. */
  canChange: boolean;
  /**
   * A connector's login whose connector this shared workspace hasn't turned
   * on: nothing here uses it yet, even when it is on. Turning it on here
   * turns the connector on too, for each person's own account, where you
   * may. Absent otherwise.
   */
  connectorOff?: boolean;
  /**
   * For a machine that is on here, when this list is read for that one
   * machine: your chats here that stop using it if you turn it off, and how
   * many of them have work running on it now. Absent when it couldn't be
   * counted, and from older servers.
   */
  chatsUsingIt?: { count: number; working: number };
};

export type OwnResourceReachResponse = {
  resourceKind: OwnResourceReachKind;
  resourceId: string;
  /** Your Personal workspace first, then by name. */
  workspaces: OwnResourceReachWorkspace[];
};

export type SetOwnResourceReachRequest = {
  resourceKind: OwnResourceReachKind;
  resourceId: string;
  on: boolean;
};

export type SetOwnResourceReachResponse = { workspace: OwnResourceReachWorkspace };

/** One of your own logins, model plans or machines, with where it works. */
export type OwnResource = {
  resourceKind: OwnResourceReachKind;
  resourceId: string;
  /** A login's or plan's account (its email when known), or a machine's name. */
  name: string;
  /** Login: the service it signs in to. Plan: the provider (`codex`, `claude`, `xai`). Machine: null. */
  provider: string | null;
  /** Plan only: the plan the provider reports, when known. */
  plan: string | null;
  /** Your Personal workspace first, then by name. */
  workspaces: OwnResourceReachWorkspace[];
};

export type OwnResourcesResponse = {
  /** Logins, then plans, then machines, each by name. */
  resources: OwnResource[];
};
