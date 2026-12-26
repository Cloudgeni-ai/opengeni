import { describe, expect, test } from "bun:test";
import {
  organizationAccessPresetPermissions,
  type AccessContext,
  type AccessGrant,
  type Permission,
} from "@opengeni/contracts";
import type { AccessGrantAuthorization } from "../src/access";
import {
  authorizationContexts,
  type DelegatedHumanAuthorization,
} from "../src/access/access-context";
import {
  delegatedHumanContexts,
  inChatPersonProofs,
  workspaceExternalPersonProofs,
} from "../src/access/delegated-human";
import { sessionAccessDefaultPerson } from "../src/session-access-default";
import { withSiteSessionOrigin } from "../src/site-session-origin";

const workspaceId = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const accountId = "33333333-3333-4333-8333-333333333333";
const person = "user:maja";
const everything = organizationAccessPresetPermissions("full");

function request(
  options: {
    grant?: Partial<AccessGrant>;
    authorization?: object;
    agent?: Partial<DelegatedHumanAuthorization>;
    proofs?: WeakSet<DelegatedHumanAuthorization>;
  } = {},
): string | null {
  const grant = {
    accountId,
    workspaceId,
    subjectId: person,
    permissions: everything,
    principalKind: "human_session",
    ...options.grant,
  } as AccessGrant;
  const authorization = {
    grant,
    contextIntegrity: true,
    canonicalManagedHumanSession: false,
    canonicalLocalHumanSession: false,
    ...options.authorization,
  } as unknown as AccessGrantAuthorization;
  if (options.agent) {
    const agent: DelegatedHumanAuthorization = {
      organizationId: accountId,
      subjectId: person,
      permissions: everything,
      workspaceScope: { kind: "all" },
      ...options.agent,
    };
    const context = {} as AccessContext;
    authorizationContexts.set(authorization, context);
    delegatedHumanContexts.set(context, agent);
    options.proofs?.add(agent);
  }
  return sessionAccessDefaultPerson(grant, authorization);
}

const signedIn = { canonicalManagedHumanSession: true };

describe("whose choice for new sessions a request carries", () => {
  test("the person's own, signed in", () => {
    expect(request({ authorization: signedIn })).toBe(person);
  });

  test("never a page's code, inline or published, whoever looks at it", () => {
    for (const origin of [
      { siteId: null, title: "", frame: "inline" as const, frameId: "frame" },
      { siteId: other, title: "Planner", versionId: "v1" },
    ])
      withSiteSessionOrigin(origin, () => {
        expect(request({ authorization: signedIn })).toBeNull();
        expect(request({ agent: {} })).toBeNull();
        expect(request({ agent: {}, proofs: inChatPersonProofs })).toBeNull();
      });
  });

  test("never a session's own token, a service, an API key or a mismatched grant", () => {
    for (const grant of [
      { principalKind: "api_key" },
      { principalKind: undefined },
      { metadata: { sessionId: "chat" } },
      { metadata: { turnId: "turn" } },
      { metadata: { attemptId: "attempt" } },
      { serviceInitiator: { kind: "schedule" } },
    ])
      expect(request({ grant: grant as never, authorization: signedIn })).toBeNull();
    expect(request({ authorization: { ...signedIn, contextIntegrity: false } })).toBeNull();
    expect(
      request({
        authorization: { ...signedIn, grant: { subjectId: "user:other", workspaceId } },
      }),
    ).toBeNull();
  });

  test("an agent of theirs carries it only with everything they can do here", () => {
    const here = { workspaceScope: { kind: "selected" as const, workspaceIds: [workspaceId] } };
    const without = (...removed: Permission[]) =>
      everything.filter((permission) => !removed.includes(permission));
    expect(request({ agent: {} })).toBe(person);
    expect(request({ agent: here })).toBe(person);
    expect(
      request({ agent: { workspaceScope: { kind: "selected", workspaceIds: [other] } } }),
    ).toBeNull();
    expect(request({ agent: { permissions: ["sessions:create", "sessions:read"] } })).toBeNull();
    expect(
      request({ agent: { ...here, permissions: without("workspace:admin", "members:manage") } }),
    ).toBeNull();
  });

  test("a change they allowed in their chat carries it; an embed's person never does", () => {
    const less = { permissions: ["sessions:create"] as Permission[] };
    expect(request({ agent: less, proofs: inChatPersonProofs })).toBe(person);
    expect(request({ agent: {}, proofs: workspaceExternalPersonProofs })).toBeNull();
  });
});
