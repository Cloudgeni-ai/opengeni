import { expect, test } from "bun:test";
import type { AccessGrant } from "@opengeni/contracts";
import type { AccessGrantAuthorization } from "@opengeni/core";
import { testSettings } from "@opengeni/testing/settings";
import {
  type AccessContext,
  authorizationContexts,
} from "../../../packages/core/src/access/access-context";
import { delegatedHumanContexts } from "../../../packages/core/src/access/delegated-human";
import {
  decidesAsSignedInPerson,
  speaksAsSignedInPerson,
} from "../src/routes/sessions/signed-in-person";

const grant = {
  accountId: "org-1",
  workspaceId: "ws-1",
  subjectId: "user:member",
  principalKind: "human_session",
  permissions: ["sessions:read", "sessions:control"],
} as AccessGrant;

/** A request that resolved to this person: signed in, with an embed's token, or with their key. */
function sentWith(how: "the app" | "an embed's token" | "a personal key") {
  const context = {} as AccessContext;
  const authorization = {
    grant,
    accountGrant: null,
    authenticatedSubjectId: grant.subjectId,
    contextIntegrity: true,
    canonicalManagedHumanSession: how === "the app",
    canonicalLocalHumanSession: false,
  } as AccessGrantAuthorization;
  authorizationContexts.set(authorization, context);
  if (how === "a personal key") {
    delegatedHumanContexts.set(context, {
      organizationId: "org-1",
      subjectId: grant.subjectId,
      permissions: [],
      workspaceScope: { kind: "all" },
    });
  }
  return authorization;
}

for (const enabled of [false, true]) {
  test(`whose words a decision holds, with delegated sign-in changes ${enabled ? "on" : "off"}`, () => {
    const settings = testSettings({ delegatedSignInAppActionChangesEnabled: enabled });
    const asked = (how: Parameters<typeof sentWith>[0]) => [
      decidesAsSignedInPerson(settings, grant, sentWith(how)),
      speaksAsSignedInPerson(settings, grant, sentWith(how)),
    ];
    expect(asked("the app")).toEqual([true, true]);
    expect(asked("an embed's token")).toEqual([enabled, enabled]);
    // The key may decide where the deployment allows it. Its words are a program's.
    expect(asked("a personal key")).toEqual([enabled, false]);
    expect(speaksAsSignedInPerson(settings, grant, null)).toBe(false);
  });
}
