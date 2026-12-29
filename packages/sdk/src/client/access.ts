import type {
  AccessContext,
  IssueUserResourceGrantRequest,
  ListManagedOrganizationMembershipsResponse,
  ListUserResourceAuthoritiesOptions,
  ListUserResourceAuthoritiesResponse,
  OwnResourceReachKind,
  OwnResourceReachResponse,
  OwnResourcesResponse,
  RevokeUserResourceGrantResponse,
  SetOwnResourceReachRequest,
  SetOwnResourceReachResponse,
  UserResourceGrantMutationResponse,
} from "../types";
import { ApiTransport } from "./transport";

/** Access context, organization memberships and grants on the person's own resources. @internal */
export class AccessApi extends ApiTransport {
  /**
   * The caller's subject, grants, defaults, and optional direct API-key authority.
   * `credential.effectiveWorkspacePermissions` expands workspace admin only for
   * legacy keys; explicit policies retain exactly their selected grants. Full
   * organization keys can provision shared workspaces, external members, and
   * `asUser` sessions; user requests additionally need live membership.
   * Organization-key scope excludes Personal workspaces. Neither key kind bypasses
   * session visibility or the explicit `secrets:read` permission requirement. Credential
   * metadata is omitted for `asUser`/external actors, humans, delegated tokens,
   * other caller contexts, and older servers.
   */
  async getAccessContext(): Promise<AccessContext> {
    return await this.requestJson<AccessContext>("GET", "/v1/access/me");
  }

  /** Active organization memberships proven by the current managed-human session. */
  async listOrganizationMemberships(): Promise<ListManagedOrganizationMembershipsResponse> {
    return await this.requestJson<ListManagedOrganizationMembershipsResponse>(
      "GET",
      "/v1/organization-memberships",
    );
  }

  /** Bounded owner-only personal-resource authority page for one exact resource kind. */
  async listUserResourceAuthorities(
    workspaceId: string,
    options: ListUserResourceAuthoritiesOptions,
  ): Promise<ListUserResourceAuthoritiesResponse> {
    const query = new URLSearchParams({
      scope: "user",
      resourceKind: options.resourceKind,
    });
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    return await this.requestJson<ListUserResourceAuthoritiesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/user-resource-authorities?${query.toString()}`,
    );
  }

  /**
   * Issue an exact-session or standing personal-resource grant. A person's
   * own subscription is turned on for their own turns in a workspace with a
   * standing `subscription_connection` grant there.
   */
  async issueUserResourceGrant(
    workspaceId: string,
    authorityId: string,
    request: IssueUserResourceGrantRequest,
  ): Promise<UserResourceGrantMutationResponse> {
    return await this.requestJson<UserResourceGrantMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/user-resource-authorities/${authorityId}/grants`,
      request,
    );
  }

  /** Revoke an owner grant through the exact workspace it targets. */
  async revokeUserResourceGrant(
    workspaceId: string,
    grantId: string,
  ): Promise<RevokeUserResourceGrantResponse> {
    return await this.requestJson<RevokeUserResourceGrantResponse>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/user-resource-authorities/grants/${grantId}?scope=user`,
    );
  }

  /**
   * "Where it works" for your own login, plan or machine: each workspace you
   * belong to in its organization, and whether it works there for your own
   * messages. Ask from any workspace where you can see it.
   */
  async getOwnResourceReach(
    workspaceId: string,
    resource: { resourceKind: OwnResourceReachKind; resourceId: string },
  ): Promise<OwnResourceReachResponse> {
    const query = new URLSearchParams({
      resourceKind: resource.resourceKind,
      resourceId: resource.resourceId,
    });
    return await this.requestJson<OwnResourceReachResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/own-resources/reach?${query.toString()}`,
    );
  }

  /** Turn your own login, plan or machine on or off for your own messages in one workspace. */
  async setOwnResourceReach(
    workspaceId: string,
    request: SetOwnResourceReachRequest,
  ): Promise<SetOwnResourceReachResponse> {
    return await this.requestJson<SetOwnResourceReachResponse>(
      "PUT",
      `/v1/workspaces/${workspaceId}/own-resources/reach`,
      request,
    );
  }

  /**
   * "My things": every one of your own logins, model plans and machines in
   * this workspace's organization, each with where it works.
   */
  async listOwnResources(workspaceId: string): Promise<OwnResourcesResponse> {
    return await this.requestJson<OwnResourcesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/own-resources`,
    );
  }
}
