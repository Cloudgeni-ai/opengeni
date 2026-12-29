import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { HTTPException } from "hono/http-exception";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import {
  bootstrapWorkspace,
  createDb,
  disconnectTeamsBot,
  enqueueTeamsMessage,
  getTeamsActor,
  getTeamsChatChoice,
  getTeamsInstallation,
  installTeamsBot,
  linkTeamsActor,
  removeTeamsLink,
  setTeamsChatChoice,
} from "@opengeni/db";
import type { AccessGrant } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import { completeTeamsSetup, startTeamsSetupSignIn } from "../src/integrations/teams-bot/setup";
import { linkTeamsAccount, startTeamsLinkSignIn } from "../src/integrations/teams-bot/account-link";
import { mintTeamsProof, verifyTeamsProof } from "../src/integrations/teams-protocol";
import { TEAMS_ADMIN_ROLE_IDS, mintTeamsAdminState } from "../src/integrations/teams-admin-proof";
import { ApiHttpError } from "../src/http/api-error";
import { teamsLinkConflict } from "../src/integrations/teams-setup-refusals";

const STATE_SECRET = "teams-self-serve-state";
const CLIENT_ID = "d3f8842e-a4b7-483d-a9a9-551c547911aa";
const keys = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256", use: "sig" };

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const value = await acquireSharedTestDatabase("teams-self-serve-setup");
  if (!value) throw new Error("Teams self-serve setup requires real PostgreSQL");
  shared = value;
  client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
});

type Person = { grant: AccessGrant; subject: string };
async function person(): Promise<Person> {
  const subject = `user:teams-setup:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "teams-setup-test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Teams setup",
    workspaceExternalSource: "teams-setup-test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Shared",
    subjectId: subject,
  });
  return { grant: access.workspaceGrants[0]!, subject };
}

/** A fake Microsoft identity platform that signs ID tokens for chosen claims. */
function microsoft() {
  let claims: Record<string, unknown> = {};
  let issuerTenant: string | null = null;
  const tokenRequests: URLSearchParams[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/discovery/v2.0/keys")) return Response.json({ keys: [jwk] });
    const tenant = /login\.microsoftonline\.com\/([^/]+)\/oauth2\/v2\.0\/token$/.exec(url)?.[1];
    if (!tenant) return new Response("not found", { status: 404 });
    const body = new URLSearchParams(String(init?.body));
    tokenRequests.push(body);
    const token = await new SignJWT({ ver: "2.0", tid: tenant, ...claims })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(`https://login.microsoftonline.com/${issuerTenant ?? tenant}/v2.0`)
      .setAudience(CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(keys.privateKey);
    return Response.json({ id_token: token });
  }) as typeof fetch;
  return {
    fetchImpl,
    tokenRequests,
    signInAs(next: Record<string, unknown>, issuer: string | null = null) {
      claims = next;
      issuerTenant = issuer;
    },
  };
}

function deps(
  provider: ReturnType<typeof microsoft>,
  overrides: Parameters<typeof testSettings>[0] = {},
): ApiRouteDeps {
  const noop = async () => undefined;
  return {
    db: client.db,
    settings: testSettings({
      databaseUrl: shared.appUrl,
      sandboxBackend: "none",
      productAccessMode: "managed",
      teamsBotClientId: CLIENT_ID,
      teamsBotClientSecret: "bot-secret",
      teamsBotTenantId: "597bfa71-7575-4506-93d7-dc147bddfb22",
      teamsBotEnabled: true,
      teamsBotSelfServeSetupEnabled: true,
      integrationsStateSecret: STATE_SECRET,
      webBaseUrl: "https://app.example.test",
      ...overrides,
    }),
    bus: new MemoryEventBus(),
    workflowClient: { wakeSessionWorkflow: noop, requestSessionWorkflowWakeDispatch: noop },
    teamsAdminSignInFetch: provider.fetchImpl,
  } as unknown as ApiRouteDeps;
}

function setupProof(tenantId: string, actorId: string) {
  return mintTeamsProof(STATE_SECRET, {
    purpose: "setup",
    tenantId,
    actorId,
    workspaceId: null,
    generation: null,
  });
}

async function refusal(
  promise: Promise<unknown>,
): Promise<{ status: number; message: string; reason?: unknown }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiHttpError) {
      // Every setup refusal is marked as a sentence the setup page shows as is.
      expect(error.details?.code).toBe("teams_connection_refused");
      return { status: error.status, message: error.message, reason: error.details?.reason };
    }
    if (error instanceof HTTPException) return { status: error.status, message: error.message };
    throw error;
  }
  throw new Error("expected refusal");
}

async function adminSignIn(
  provider: ReturnType<typeof microsoft>,
  d: ApiRouteDeps,
  who: Person,
  setupToken: string,
  claims: { oid: string; wids?: string[]; tid?: string },
  issuer: string | null = null,
) {
  const { authorizationUrl } = await startTeamsSetupSignIn(d, who.grant, setupToken);
  const url = new URL(authorizationUrl!);
  provider.signInAs({ nonce: url.searchParams.get("nonce"), ...claims }, issuer);
  return { code: "microsoft-code", state: url.searchParams.get("state")! };
}

/** The Microsoft sign-in an account link starts, completed with chosen claims. */
async function linkSignIn(
  provider: ReturnType<typeof microsoft>,
  d: ApiRouteDeps,
  grant: AccessGrant,
  token: string,
  claims: Record<string, unknown>,
) {
  const { authorizationUrl } = await startTeamsLinkSignIn(d, grant, token);
  const url = new URL(authorizationUrl);
  provider.signInAs({ nonce: url.searchParams.get("nonce"), ...claims });
  return { code: "microsoft-code", state: url.searchParams.get("state")! };
}

describe("Teams self-serve setup", () => {
  test("a tenant administrator connects an unconnected organization and is linked", async () => {
    const provider = microsoft();
    const d = deps(provider);
    const admin = await person();
    const tenantId = crypto.randomUUID();
    const actorId = crypto.randomUUID();
    const setupToken = setupProof(tenantId, actorId);
    const { authorizationUrl } = await startTeamsSetupSignIn(d, admin.grant, setupToken);
    const url = new URL(authorizationUrl!);
    expect(`${url.origin}${url.pathname}`).toBe(
      `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/authorize`,
    );
    expect(url.searchParams.get("redirect_uri")).toBe("https://app.example.test/teams/connect");
    expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
    const microsoftResult = await adminSignIn(provider, d, admin, setupToken, {
      oid: actorId,
      wids: [TEAMS_ADMIN_ROLE_IDS.teamsAdministrator],
    });
    const status = await completeTeamsSetup(d, admin.grant, {
      setupToken,
      microsoft: microsoftResult,
    });
    expect(status).toMatchObject({
      appName: "Opengeni",
      installation: { tenantId, workspaceId: admin.grant.workspaceId, active: true },
      linked: true,
    });
    const installation = await getTeamsInstallation(client.db, tenantId);
    expect(await getTeamsActor(client.db, installation!, actorId)).toBe(admin.subject);
    expect(provider.tokenRequests.at(-1)?.get("code_verifier")).toEqual(expect.any(String));

    // Replaying the same setup and sign-in can't run setup again.
    expect(
      (
        await refusal(
          completeTeamsSetup(d, admin.grant, { setupToken, microsoft: microsoftResult }),
        )
      ).status,
    ).toBe(409);
    // Another administrator of the same tenant can't take over an active connection.
    const other = await person();
    const otherActor = crypto.randomUUID();
    const otherToken = setupProof(tenantId, otherActor);
    const takeover = await refusal(
      completeTeamsSetup(d, other.grant, {
        setupToken: otherToken,
        microsoft: await adminSignIn(provider, d, other, otherToken, {
          oid: otherActor,
          wids: [TEAMS_ADMIN_ROLE_IDS.globalAdministrator],
        }),
      }),
    );
    expect(takeover).toMatchObject({ status: 409, reason: "connected_elsewhere" });
    expect((await getTeamsInstallation(client.db, tenantId))?.workspace_id).toBe(
      admin.grant.workspaceId,
    );
  }, 60_000);

  test("people without an administrator role, another person's sign-in and another tenant are refused", async () => {
    const provider = microsoft();
    const d = deps(provider);
    const admin = await person();
    const tenantId = crypto.randomUUID();
    const actorId = crypto.randomUUID();
    const setupToken = setupProof(tenantId, actorId);
    const cases: Array<[Parameters<typeof adminSignIn>[4], string | null, number, string, string]> =
      [
        [
          { oid: actorId, wids: ["b79fbf4d-3ef9-4689-8143-76b194e85509"] },
          null,
          403,
          "Only a Microsoft 365 Global Administrator or Teams Administrator can connect your organization. Ask your admin to message Opengeni in Teams and select Connect your organization. If your admin role must be activated first, activate it and try again.",
          "not_tenant_admin",
        ],
        [
          { oid: actorId },
          null,
          403,
          "Global Administrator or Teams Administrator",
          "not_tenant_admin",
        ],
        [
          { oid: crypto.randomUUID(), wids: [TEAMS_ADMIN_ROLE_IDS.globalAdministrator] },
          null,
          403,
          "same account you use in Teams",
          "user_mismatch",
        ],
        [
          {
            oid: actorId,
            wids: [TEAMS_ADMIN_ROLE_IDS.globalAdministrator],
            tid: crypto.randomUUID(),
          },
          null,
          403,
          "Teams organization you're connecting",
          "tenant_mismatch",
        ],
        // An administrator of a different tenant, issued by that tenant.
        [
          { oid: actorId, wids: [TEAMS_ADMIN_ROLE_IDS.globalAdministrator] },
          crypto.randomUUID(),
          400,
          "couldn't be verified",
          "id_token_invalid",
        ],
      ];
    for (const [claims, issuer, status, message, reason] of cases) {
      const result = await refusal(
        completeTeamsSetup(d, admin.grant, {
          setupToken,
          microsoft: await adminSignIn(provider, d, admin, setupToken, claims, issuer),
        }),
      );
      expect(result.status).toBe(status);
      expect(result.message).toContain(message);
      expect(result.reason).toBe(reason);
    }
    expect(await getTeamsInstallation(client.db, tenantId)).toBeNull();
  }, 60_000);

  test("a sign-in started by one person or for one workspace or setup can't complete another", async () => {
    const provider = microsoft();
    const d = deps(provider);
    const admin = await person();
    const other = await person();
    const tenantId = crypto.randomUUID();
    const actorId = crypto.randomUUID();
    const setupToken = setupProof(tenantId, actorId);
    const claims = { oid: actorId, wids: [TEAMS_ADMIN_ROLE_IDS.globalAdministrator] };
    const started = await adminSignIn(provider, d, admin, setupToken, claims);
    // Another Opengeni person (CSRF or a forwarded link) presenting this sign-in.
    const crossPerson = await refusal(
      completeTeamsSetup(d, other.grant, { setupToken, microsoft: started }),
    );
    expect(crossPerson).toMatchObject({ status: 400, reason: "state_mismatch" });
    expect(crossPerson.message).toContain("another setup");
    // The same person, but with a different setup proof for the same tenant and actor.
    const freshToken = setupProof(tenantId, actorId);
    expect(
      (
        await refusal(
          completeTeamsSetup(d, admin.grant, { setupToken: freshToken, microsoft: started }),
        )
      ).status,
    ).toBe(400);
    // A forged state.
    expect(
      (
        await refusal(
          completeTeamsSetup(d, admin.grant, {
            setupToken,
            microsoft: { code: "x", state: `${started.state.split(".")[0]}.forged` },
          }),
        )
      ).status,
    ).toBe(400);
    // Without a Microsoft sign-in, a non-approved person can't connect.
    expect(await refusal(completeTeamsSetup(d, admin.grant, { setupToken }))).toMatchObject({
      status: 400,
      reason: "microsoft_sign_in_required",
    });
    expect(await getTeamsInstallation(client.db, tenantId)).toBeNull();
    expect(provider.tokenRequests).toHaveLength(0);
  }, 60_000);

  test("a disconnected organization reconnects in its workspace, or a Global Administrator moves it", async () => {
    const provider = microsoft();
    const d = deps(provider);
    const admin = await person();
    const tenantId = crypto.randomUUID();
    const actorId = crypto.randomUUID();
    const teamsAdmin = { oid: actorId, wids: [TEAMS_ADMIN_ROLE_IDS.teamsAdministrator] };
    const first = setupProof(tenantId, actorId);
    await completeTeamsSetup(d, admin.grant, {
      setupToken: first,
      microsoft: await adminSignIn(provider, d, admin, first, teamsAdmin),
    });
    await disconnectTeamsBot(client.db, (await getTeamsInstallation(client.db, tenantId))!);
    expect((await getTeamsInstallation(client.db, tenantId))?.active).toBe(false);

    // The same workspace's administrator reconnects with a tenant administrator sign-in.
    const again = setupProof(tenantId, actorId);
    const status = await completeTeamsSetup(d, admin.grant, {
      setupToken: again,
      microsoft: await adminSignIn(provider, d, admin, again, teamsAdmin),
    });
    expect(status.installation).toMatchObject({
      workspaceId: admin.grant.workspaceId,
      active: true,
    });
    await disconnectTeamsBot(client.db, (await getTeamsInstallation(client.db, tenantId))!);
    const left = (await getTeamsInstallation(client.db, tenantId))!;

    // A Teams Administrator can't move a binding someone else left behind.
    const elsewhere = await person();
    const moverActor = crypto.randomUUID();
    const moveToken = setupProof(tenantId, moverActor);
    const refused = await refusal(
      completeTeamsSetup(d, elsewhere.grant, {
        setupToken: moveToken,
        microsoft: await adminSignIn(provider, d, elsewhere, moveToken, {
          oid: moverActor,
          wids: [TEAMS_ADMIN_ROLE_IDS.teamsAdministrator],
        }),
      }),
    );
    expect(refused).toMatchObject({
      status: 409,
      reason: "move_requires_global_admin",
      message:
        "This Teams organization was connected to another workspace and is disconnected. Reconnect it in that workspace, or ask a Microsoft 365 Global Administrator to connect it here.",
    });
    expect(await getTeamsInstallation(client.db, tenantId)).toMatchObject({
      workspace_id: admin.grant.workspaceId,
      active: false,
    });

    // A Global Administrator moves it; the old binding's links go with it and
    // the old workspace keeps an audit record.
    const moved = await completeTeamsSetup(d, elsewhere.grant, {
      setupToken: moveToken,
      microsoft: await adminSignIn(provider, d, elsewhere, moveToken, {
        oid: moverActor,
        wids: [TEAMS_ADMIN_ROLE_IDS.globalAdministrator],
      }),
    });
    expect(moved.installation).toMatchObject({
      tenantId,
      workspaceId: elsewhere.grant.workspaceId,
      active: true,
    });
    const current = (await getTeamsInstallation(client.db, tenantId))!;
    expect(await getTeamsActor(client.db, current, moverActor)).toBe(elsewhere.subject);
    expect(await getTeamsActor(client.db, current, actorId)).toBeNull();
    const audit = await shared.admin<
      Array<{ workspace_id: string; subject_id: string; metadata: Record<string, unknown> }>
    >`select workspace_id, subject_id, metadata from audit_events
      where target_id = ${tenantId} and action = 'connection.disconnected'
        and workspace_id = ${left.workspace_id}::uuid`;
    // The audit names the Microsoft administrator, not an Opengeni identity from elsewhere.
    expect(audit).toEqual([
      {
        workspace_id: left.workspace_id,
        subject_id: `microsoft:${tenantId}:${moverActor}`,
        metadata: expect.objectContaining({
          reason: "released_by_tenant_administrator",
          principalKind: "microsoft_global_administrator",
          removedLinks: 1,
          removedRoutes: 0,
        }),
      },
    ]);

    // An active binding is never moved, even by a Global Administrator.
    const third = await person();
    const thirdActor = crypto.randomUUID();
    const thirdToken = setupProof(tenantId, thirdActor);
    const active = await refusal(
      completeTeamsSetup(d, third.grant, {
        setupToken: thirdToken,
        microsoft: await adminSignIn(provider, d, third, thirdToken, {
          oid: thirdActor,
          wids: [TEAMS_ADMIN_ROLE_IDS.globalAdministrator],
        }),
      }),
    );
    expect(active).toMatchObject({ status: 409, reason: "connected_elsewhere" });
    expect(active.message).toContain("disconnect it first");
    expect((await getTeamsInstallation(client.db, tenantId))?.workspace_id).toBe(
      elsewhere.grant.workspaceId,
    );

    // A failed move changes nothing: reusing the setup link that already
    // connected leaves the disconnected binding where it was.
    await disconnectTeamsBot(client.db, (await getTeamsInstallation(client.db, tenantId))!);
    const reused = await refusal(
      completeTeamsSetup(d, third.grant, {
        setupToken: moveToken,
        microsoft: await adminSignIn(provider, d, third, moveToken, {
          oid: moverActor,
          wids: [TEAMS_ADMIN_ROLE_IDS.globalAdministrator],
        }),
      }),
    );
    expect(reused).toMatchObject({
      status: 409,
      reason: "setup_link_used",
      message:
        "This setup link was already used. Message Opengeni in Teams to get a new setup link.",
    });
    expect(await getTeamsInstallation(client.db, tenantId)).toMatchObject({
      workspace_id: elsewhere.grant.workspaceId,
      active: false,
    });
    expect(
      await getTeamsActor(
        client.db,
        (await getTeamsInstallation(client.db, tenantId))!,
        moverActor,
      ),
    ).toBe(elsewhere.subject);
  }, 60_000);

  test("moving a disconnected binding is one transaction", async () => {
    const owner = await person();
    const target = await person();
    const tenantId = crypto.randomUUID();
    const base = { actorId: crypto.randomUUID(), requireInactive: true };
    await installTeamsBot(client.db, {
      ...base,
      accountId: owner.grant.accountId,
      workspaceId: owner.grant.workspaceId,
      tenantId,
      subjectId: owner.subject,
      nonce: crypto.randomUUID(),
    });
    await disconnectTeamsBot(client.db, (await getTeamsInstallation(client.db, tenantId))!);
    const left = (await getTeamsInstallation(client.db, tenantId))!;
    // The target workspace is bound to another organization meanwhile.
    await installTeamsBot(client.db, {
      ...base,
      accountId: target.grant.accountId,
      workspaceId: target.grant.workspaceId,
      tenantId: crypto.randomUUID(),
      subjectId: target.subject,
      nonce: crypto.randomUUID(),
    });
    const audit = {
      subjectId: `microsoft:${tenantId}:x`,
      source: "app" as const,
      principalKind: "t",
    };
    await expect(
      installTeamsBot(client.db, {
        ...base,
        accountId: target.grant.accountId,
        workspaceId: target.grant.workspaceId,
        tenantId,
        subjectId: target.subject,
        nonce: crypto.randomUUID(),
        replaceInactive: { installation: left, audit },
      }),
    ).rejects.toThrow();
    expect(await getTeamsInstallation(client.db, tenantId)).toEqual(left);
    expect(await getTeamsActor(client.db, left, base.actorId)).toBe(owner.subject);
    // A stale read (the binding changed since) changes nothing either.
    const third = await person();
    await expect(
      installTeamsBot(client.db, {
        ...base,
        accountId: third.grant.accountId,
        workspaceId: third.grant.workspaceId,
        tenantId,
        subjectId: third.subject,
        nonce: crypto.randomUUID(),
        replaceInactive: {
          installation: { ...left, generation: crypto.randomUUID() },
          audit,
        },
      }),
    ).rejects.toThrow("teams_installation_changed");
    expect(await getTeamsInstallation(client.db, tenantId)).toEqual(left);
  }, 60_000);

  test("self-serve installation never rotates an active binding, even in a race", async () => {
    const admin = await person();
    const tenantId = crypto.randomUUID();
    const input = {
      accountId: admin.grant.accountId,
      workspaceId: admin.grant.workspaceId,
      tenantId,
      actorId: crypto.randomUUID(),
      subjectId: admin.subject,
      requireInactive: true,
    };
    const installed = await installTeamsBot(client.db, { ...input, nonce: crypto.randomUUID() });
    await expect(
      installTeamsBot(client.db, { ...input, nonce: crypto.randomUUID() }),
    ).rejects.toThrow("teams_installation_already_active");
    expect((await getTeamsInstallation(client.db, tenantId))?.generation).toBe(
      installed.generation,
    );
  }, 60_000);

  test("a workspace connected to another organization stays with it until the bot is disconnected", async () => {
    const provider = microsoft();
    const d = deps(provider);
    const admin = await person();
    const teamsAdmin = (oid: string) => ({ oid, wids: [TEAMS_ADMIN_ROLE_IDS.teamsAdministrator] });
    const oldTenant = crypto.randomUUID();
    const oldActor = crypto.randomUUID();
    const first = setupProof(oldTenant, oldActor);
    await completeTeamsSetup(d, admin.grant, {
      setupToken: first,
      microsoft: await adminSignIn(provider, d, admin, first, teamsAdmin(oldActor)),
    });
    const old = (await getTeamsInstallation(client.db, oldTenant))!;
    const workspaceId = admin.grant.workspaceId;
    // The old organization's chat state in the workspace.
    await setTeamsChatChoice(client.db, old, {
      actorId: oldActor,
      subjectId: admin.subject,
      workspaceId,
      agentId: null,
    });
    const routeId = `route:${crypto.randomUUID()}`;
    await enqueueTeamsMessage(client.db, old, {
      routeId,
      actorId: oldActor,
      subjectId: admin.subject,
      personal: false,
      channelId: "19:channel",
      conversationId: "19:channel",
      threadId: "message",
      serviceUrl: "https://smba.trafficmanager.net/emea/",
      botId: "28:bot",
      eventId: `event:${crypto.randomUUID()}`,
      payload: { text: "hello" },
    });

    // While it's active, the workspace can't start or complete setup for another organization.
    const newTenant = crypto.randomUUID();
    const newActor = crypto.randomUUID();
    const blockedToken = setupProof(newTenant, newActor);
    const message =
      "This workspace is connected to another Teams organization. Disconnect the bot in this workspace first, then connect again, or choose another workspace.";
    expect(await refusal(startTeamsSetupSignIn(d, admin.grant, blockedToken))).toEqual({
      status: 409,
      reason: "workspace_linked_elsewhere",
      message,
    });
    // A sign-in started just before the old organization was reconnected is refused too.
    await disconnectTeamsBot(client.db, old);
    const signedIn = await adminSignIn(provider, d, admin, blockedToken, teamsAdmin(newActor));
    await installTeamsBot(client.db, {
      accountId: admin.grant.accountId,
      workspaceId,
      tenantId: oldTenant,
      actorId: oldActor,
      subjectId: admin.subject,
      nonce: crypto.randomUUID(),
      requireInactive: true,
    });
    expect(
      await refusal(
        completeTeamsSetup(d, admin.grant, { setupToken: blockedToken, microsoft: signedIn }),
      ),
    ).toEqual({ status: 409, reason: "workspace_linked_elsewhere", message });
    expect(await getTeamsInstallation(client.db, newTenant)).toBeNull();
    expect((await getTeamsInstallation(client.db, oldTenant))?.active).toBe(true);

    // After "Disconnect bot", the workspace's administrator connects another
    // organization (no Global Administrator needed: the workspace is theirs).
    await disconnectTeamsBot(client.db, (await getTeamsInstallation(client.db, oldTenant))!);
    // Old-organization rows that disconnect itself leaves or that arrive
    // after it: chat context and a parked switch card.
    await shared.admin`insert into teams_bot_context_cutoffs(account_id,workspace_id,tenant_id,conversation_id,cutoff_at)
      values(${admin.grant.accountId},${workspaceId},${oldTenant},'19:old',now())`;
    await shared.admin`insert into teams_bot_context_messages(account_id,workspace_id,tenant_id,conversation_id,thread_id,message_id,actor_id,actor_name,text,has_attachments,mentioned,occurred_at)
      values(${admin.grant.accountId},${workspaceId},${oldTenant},'19:old','','m1',${oldActor},null,'old',false,false,now())`;
    await shared.admin`insert into teams_bot_route_prompts(account_id,workspace_id,tenant_id,actor_id,subject_id,generation)
      values(${admin.grant.accountId},${workspaceId},${oldTenant},${oldActor},${admin.subject},gen_random_uuid())`;
    const [seeded] = await shared.admin<Array<Record<string, number>>>`select
      (select count(*)::int from teams_bot_context_messages where tenant_id=${oldTenant}) context,
      (select count(*)::int from teams_bot_route_prompts where tenant_id=${oldTenant}) prompts,
      (select count(*)::int from teams_bot_inbox where route_id=${routeId}) inbox`;
    expect(seeded).toEqual({ context: 1, prompts: 1, inbox: 1 });
    const relinkToken = setupProof(newTenant, newActor);
    const status = await completeTeamsSetup(d, admin.grant, {
      setupToken: relinkToken,
      microsoft: await adminSignIn(provider, d, admin, relinkToken, teamsAdmin(newActor)),
      audit: { subjectId: admin.subject, source: "app", principalKind: "human_session" },
    });
    expect(status.installation).toMatchObject({ tenantId: newTenant, workspaceId, active: true });
    const current = (await getTeamsInstallation(client.db, newTenant))!;
    expect(await getTeamsActor(client.db, current, newActor)).toBe(admin.subject);

    // Nothing of the old organization is left in the workspace, and it can't reach it.
    expect(await getTeamsInstallation(client.db, oldTenant)).toBeNull();
    const [left] = await shared.admin<Array<Record<string, number>>>`select
      (select count(*)::int from teams_bot_links where tenant_id=${oldTenant}) links,
      (select count(*)::int from teams_bot_chat_choices where tenant_id=${oldTenant}) choices,
      (select count(*)::int from teams_bot_route_prompts where tenant_id=${oldTenant}) prompts,
      (select count(*)::int from teams_bot_routes where tenant_id=${oldTenant}) routes,
      (select count(*)::int from teams_bot_inbox where route_id=${routeId}) inbox,
      (select count(*)::int from teams_bot_outbox where route_id=${routeId}) outbox,
      (select count(*)::int from teams_bot_context_messages where tenant_id=${oldTenant}) context,
      (select count(*)::int from teams_bot_context_cutoffs where tenant_id=${oldTenant}) cutoffs`;
    expect(left).toEqual({
      links: 0,
      choices: 0,
      prompts: 0,
      routes: 0,
      inbox: 0,
      outbox: 0,
      context: 0,
      cutoffs: 0,
    });
    expect(
      await getTeamsChatChoice(client.db, current, { actorId: oldActor, subjectId: admin.subject }),
    ).toBeNull();
    expect(await getTeamsActor(client.db, current, oldActor)).toBeNull();
    const audit = await shared.admin<
      Array<{ subject_id: string; metadata: Record<string, unknown> }>
    >`select subject_id, metadata from audit_events
      where target_id = ${oldTenant} and action = 'connection.disconnected'
        and workspace_id = ${workspaceId}::uuid and metadata->>'reason' is not null`;
    expect(audit).toEqual([
      {
        subject_id: admin.subject,
        metadata: expect.objectContaining({
          reason: "released_for_another_organization",
          newTenantId: newTenant,
          principalKind: "human_session",
          removedLinks: 1,
          removedRoutes: 1,
        }),
      },
    ]);

    // A disconnect read before the relink touches only the old binding,
    // which is gone: the new organization stays connected with its messages.
    const newRoute = `route:${crypto.randomUUID()}`;
    await enqueueTeamsMessage(client.db, current, {
      routeId: newRoute,
      actorId: newActor,
      subjectId: admin.subject,
      personal: false,
      channelId: "19:new",
      conversationId: "19:new",
      threadId: "message",
      serviceUrl: "https://smba.trafficmanager.net/emea/",
      botId: "28:bot",
      eventId: `event:${crypto.randomUUID()}`,
      payload: { text: "hello" },
    });
    await disconnectTeamsBot(client.db, old, {
      audit: { subjectId: admin.subject, source: "app", principalKind: "human_session" },
    });
    expect(await getTeamsInstallation(client.db, newTenant)).toEqual(current);
    expect(
      await shared.admin`select state from teams_bot_inbox where route_id=${newRoute}`,
    ).toEqual([{ state: "pending" }]);

    // The old organization can't take the workspace back while the new one is connected.
    const back = setupProof(oldTenant, oldActor);
    expect(await refusal(startTeamsSetupSignIn(d, admin.grant, back))).toMatchObject({
      status: 409,
      reason: "workspace_linked_elsewhere",
    });
  }, 60_000);

  test("releasing a workspace's disconnected binding loses cleanly to a racing reconnect", async () => {
    const admin = await person();
    const workspaceId = admin.grant.workspaceId;
    const oldTenant = crypto.randomUUID();
    const base = {
      accountId: admin.grant.accountId,
      workspaceId,
      subjectId: admin.subject,
      requireInactive: true,
    };
    const oldActor = crypto.randomUUID();
    await installTeamsBot(client.db, {
      ...base,
      tenantId: oldTenant,
      actorId: oldActor,
      nonce: crypto.randomUUID(),
    });
    await disconnectTeamsBot(client.db, (await getTeamsInstallation(client.db, oldTenant))!);
    const left = (await getTeamsInstallation(client.db, oldTenant))!;
    const audit = { subjectId: admin.subject, source: "app" as const, principalKind: "t" };
    const newTenant = crypto.randomUUID();
    const relink = () =>
      installTeamsBot(client.db, {
        ...base,
        tenantId: newTenant,
        actorId: crypto.randomUUID(),
        nonce: crypto.randomUUID(),
        releaseWorkspaceInactive: { installation: left, audit },
      });

    // The old organization reconnects while the release waits on its row.
    let reconnected!: () => void;
    const reconnect = new Promise<void>((resolve) => (reconnected = resolve));
    let locked!: () => void;
    const held = new Promise<void>((resolve) => (locked = resolve));
    const holder = shared.admin.begin(async (tx) => {
      await tx`select 1 from teams_bot_installations where tenant_id=${oldTenant} for update`;
      locked();
      await reconnect;
      await tx`update teams_bot_installations set active=true,generation=gen_random_uuid() where tenant_id=${oldTenant}`;
    });
    await held;
    const racing = relink();
    racing.catch(() => undefined);
    await Bun.sleep(300);
    reconnected();
    await holder;
    await expect(racing).rejects.toThrow("teams_installation_changed");
    expect((await getTeamsInstallation(client.db, oldTenant))?.active).toBe(true);
    expect(await getTeamsInstallation(client.db, newTenant)).toBeNull();

    // Without the release, the workspace's unique binding refuses the new
    // organization, and the setup maps it to the same refusal.
    await expect(
      installTeamsBot(client.db, {
        ...base,
        tenantId: newTenant,
        actorId: crypto.randomUUID(),
        nonce: crypto.randomUUID(),
      }),
    ).rejects.toMatchObject({
      cause: { constraint_name: "teams_bot_installations_workspace_id_key" },
    });
    // A release naming another workspace's binding changes nothing.
    const other = await person();
    await expect(
      installTeamsBot(client.db, {
        ...base,
        accountId: other.grant.accountId,
        workspaceId: other.grant.workspaceId,
        subjectId: other.subject,
        tenantId: newTenant,
        actorId: crypto.randomUUID(),
        nonce: crypto.randomUUID(),
        releaseWorkspaceInactive: { installation: left, audit },
      }),
    ).rejects.toThrow("teams_installation_changed");
    expect(await getTeamsInstallation(client.db, newTenant)).toBeNull();
  }, 60_000);

  test("self-serve stays off by default and outside admitted tenants; an operator-approved installer proves only their identity", async () => {
    const provider = microsoft();
    const admin = await person();
    const tenantId = crypto.randomUUID();
    const actorId = crypto.randomUUID();
    const token = setupProof(tenantId, actorId);
    const off = deps(provider, { teamsBotSelfServeSetupEnabled: false });
    expect(await refusal(startTeamsSetupSignIn(off, admin.grant, token))).toMatchObject({
      status: 403,
      reason: "setup_unavailable",
    });
    const notAdmitted = deps(provider, {
      teamsBotEnabled: false,
      teamsBotAllowedTenantIds: [crypto.randomUUID()],
    });
    expect((await refusal(startTeamsSetupSignIn(notAdmitted, admin.grant, token))).status).toBe(
      403,
    );
    const consumer = setupProof("9188040d-6c67-4c5b-b112-36a304b66dad", actorId);
    expect(
      await refusal(startTeamsSetupSignIn(deps(provider), admin.grant, consumer)),
    ).toMatchObject({ status: 403, reason: "consumer_tenant" });
    // A link that isn't a setup link, or isn't one at all.
    const accountLink = mintTeamsProof(STATE_SECRET, {
      purpose: "link",
      tenantId,
      actorId,
      workspaceId: admin.grant.workspaceId,
      generation: crypto.randomUUID(),
    });
    for (const invalid of [accountLink, "not-a-proof"])
      expect(
        await refusal(startTeamsSetupSignIn(deps(provider), admin.grant, invalid)),
      ).toMatchObject({ status: 400, reason: "setup_link_invalid" });

    const approved = deps(provider, {
      teamsBotSelfServeSetupEnabled: false,
      teamsBotSetupAdminIds: [`${tenantId}:${actorId}`],
    });
    // The setup link alone no longer connects: the installer's Teams account
    // is linked, so they sign in to Microsoft as that Teams user.
    expect(
      await refusal(completeTeamsSetup(approved, admin.grant, { setupToken: token })),
    ).toMatchObject({ status: 400, reason: "microsoft_sign_in_required" });
    const { authorizationUrl } = await startTeamsSetupSignIn(approved, admin.grant, token);
    expect(new URL(authorizationUrl!).pathname).toBe(`/${tenantId}/oauth2/v2.0/authorize`);
    // A forwarded setup link opened by someone else is refused and connects nothing.
    expect(
      await refusal(
        completeTeamsSetup(approved, admin.grant, {
          setupToken: token,
          microsoft: await adminSignIn(provider, approved, admin, token, {
            oid: crypto.randomUUID(),
            wids: [TEAMS_ADMIN_ROLE_IDS.globalAdministrator],
          }),
        }),
      ),
    ).toMatchObject({ status: 403, reason: "user_mismatch" });
    expect(await getTeamsInstallation(client.db, tenantId)).toBeNull();
    // A self-serve setup sign-in for the same link doesn't stand in for it.
    const adminState = mintTeamsAdminState(STATE_SECRET, {
      proofNonce: verifyTeamsProof(STATE_SECRET, token).nonce,
      tenantId,
      actorId,
      subjectId: admin.grant.subjectId,
      workspaceId: admin.grant.workspaceId,
    }).token;
    expect(
      await refusal(
        completeTeamsSetup(approved, admin.grant, {
          setupToken: token,
          microsoft: { code: "microsoft-code", state: adminState },
        }),
      ),
    ).toMatchObject({ status: 400, reason: "state_mismatch" });
    // The installer named by the link connects without an administrator role.
    const status = await completeTeamsSetup(approved, admin.grant, {
      setupToken: token,
      microsoft: await adminSignIn(provider, approved, admin, token, { oid: actorId, wids: [] }),
    });
    expect(status.installation).toMatchObject({ tenantId, active: true });
    expect(status.linked).toBe(true);
  }, 60_000);

  test("an installer whose Opengeni account is linked to another Teams account is told so and can replace it", async () => {
    const provider = microsoft();
    const d = deps(provider);
    const admin = await person();
    const tenantId = crypto.randomUUID();
    const firstActor = crypto.randomUUID();
    const first = setupProof(tenantId, firstActor);
    await completeTeamsSetup(d, admin.grant, {
      setupToken: first,
      microsoft: await adminSignIn(provider, d, admin, first, {
        oid: firstActor,
        wids: [TEAMS_ADMIN_ROLE_IDS.teamsAdministrator],
      }),
    });
    // Links survive a disconnect.
    await disconnectTeamsBot(client.db, (await getTeamsInstallation(client.db, tenantId))!);
    const left = (await getTeamsInstallation(client.db, tenantId))!;

    // Another tenant administrator reconnects while signed in to the same Opengeni account.
    const otherAdmin = crypto.randomUUID();
    const setupToken = setupProof(tenantId, otherAdmin);
    const signIn = () =>
      adminSignIn(provider, d, admin, setupToken, {
        oid: otherAdmin,
        wids: [TEAMS_ADMIN_ROLE_IDS.teamsAdministrator],
      });
    const linked = await refusal(
      completeTeamsSetup(d, admin.grant, { setupToken, microsoft: await signIn() }),
    );
    expect(linked).toEqual({
      status: 409,
      reason: "opengeni_account_linked",
      message:
        "Your Opengeni account is already linked to a different Teams account in this workspace. Unlink it and connect again, or sign in to Opengeni with another account.",
    });
    // Nothing changed, and the setup link wasn't used up.
    expect(await getTeamsInstallation(client.db, tenantId)).toEqual(left);
    expect(await getTeamsActor(client.db, left, firstActor)).toBe(admin.subject);
    expect(await getTeamsActor(client.db, left, otherAdmin)).toBeNull();

    // Asking to replace the link changes nothing until the administrator is proven.
    expect(
      await refusal(
        completeTeamsSetup(d, admin.grant, {
          setupToken,
          replaceOwnLink: true,
          microsoft: await adminSignIn(provider, d, admin, setupToken, {
            oid: otherAdmin,
            wids: [],
          }),
        }),
      ),
    ).toMatchObject({ status: 403, reason: "not_tenant_admin" });
    expect(await getTeamsActor(client.db, left, firstActor)).toBe(admin.subject);

    // The way forward: connect again, replacing the person's own link.
    const status = await completeTeamsSetup(d, admin.grant, {
      setupToken,
      replaceOwnLink: true,
      microsoft: await signIn(),
    });
    expect(status).toMatchObject({ installation: { tenantId, active: true }, linked: true });
    const current = (await getTeamsInstallation(client.db, tenantId))!;
    expect(await getTeamsActor(client.db, current, otherAdmin)).toBe(admin.subject);
    expect(await getTeamsActor(client.db, current, firstActor)).toBeNull();
    // The setup link is now used up.
    expect(
      await refusal(
        completeTeamsSetup(d, admin.grant, {
          setupToken,
          replaceOwnLink: true,
          microsoft: await signIn(),
        }),
      ),
    ).toMatchObject({ status: 409 });
  }, 60_000);

  test("an installer whose Teams account is linked to another Opengeni account is told so", async () => {
    const provider = microsoft();
    const d = deps(provider);
    const owner = await person();
    const tenantId = crypto.randomUUID();
    const ownerActor = crypto.randomUUID();
    const first = setupProof(tenantId, ownerActor);
    await completeTeamsSetup(d, owner.grant, {
      setupToken: first,
      microsoft: await adminSignIn(provider, d, owner, first, {
        oid: ownerActor,
        wids: [TEAMS_ADMIN_ROLE_IDS.teamsAdministrator],
      }),
    });
    // A colleague in the same workspace links their own Teams account.
    const colleague = `user:teams-setup:${crypto.randomUUID()}`;
    const colleagueActor = crypto.randomUUID();
    const installed = (await getTeamsInstallation(client.db, tenantId))!;
    await linkTeamsActor(client.db, installed, {
      actorId: colleagueActor,
      subjectId: colleague,
      nonce: crypto.randomUUID(),
    });
    await disconnectTeamsBot(client.db, installed);
    // The colleague's Teams account sets up while signed in to the owner's
    // Opengeni account, which has no link of its own.
    await removeTeamsLink(client.db, installed, owner.subject);
    const left = (await getTeamsInstallation(client.db, tenantId))!;
    const setupToken = setupProof(tenantId, colleagueActor);
    // Replacing one's own link never removes another person's.
    for (const replaceOwnLink of [false, true]) {
      const refused = await refusal(
        completeTeamsSetup(d, owner.grant, {
          setupToken,
          replaceOwnLink,
          microsoft: await adminSignIn(provider, d, owner, setupToken, {
            oid: colleagueActor,
            wids: [TEAMS_ADMIN_ROLE_IDS.teamsAdministrator],
          }),
        }),
      );
      expect(refused).toEqual({
        status: 409,
        reason: "teams_account_linked",
        message:
          "Your Teams account is already linked to a different Opengeni account in this workspace. Sign in to Opengeni with that account and try again.",
      });
    }
    expect(await getTeamsInstallation(client.db, tenantId)).toEqual(left);
    expect(await getTeamsActor(client.db, left, colleagueActor)).toBe(colleague);
  }, 60_000);

  test("account-link conflicts from the database map to the rule they broke", async () => {
    const owner = await person();
    const tenantId = crypto.randomUUID();
    const ownerActor = crypto.randomUUID();
    const installation = await installTeamsBot(client.db, {
      accountId: owner.grant.accountId,
      workspaceId: owner.grant.workspaceId,
      tenantId,
      actorId: ownerActor,
      subjectId: owner.subject,
      nonce: crypto.randomUUID(),
    });
    const conflict = async (input: { actorId: string; subjectId: string; nonce: string }) => {
      try {
        await linkTeamsActor(client.db, installation, input);
      } catch (error) {
        return teamsLinkConflict(error);
      }
      throw new Error("expected a conflict");
    };
    // The owner's Opengeni account already has a Teams account.
    expect(
      await conflict({
        actorId: crypto.randomUUID(),
        subjectId: owner.subject,
        nonce: crypto.randomUUID(),
      }),
    ).toBe("opengeni_account_linked");
    // The owner's Teams account already has an Opengeni account.
    expect(
      await conflict({
        actorId: ownerActor,
        subjectId: `user:teams-setup:${crypto.randomUUID()}`,
        nonce: crypto.randomUUID(),
      }),
    ).toBe("teams_account_linked");
    // A proof is single-use.
    const nonce = crypto.randomUUID();
    await linkTeamsActor(client.db, installation, {
      actorId: crypto.randomUUID(),
      subjectId: `user:teams-setup:${crypto.randomUUID()}`,
      nonce,
    });
    expect(
      await conflict({
        actorId: crypto.randomUUID(),
        subjectId: `user:teams-setup:${crypto.randomUUID()}`,
        nonce,
      }),
    ).toBe("proof_used");
  }, 60_000);

  test("linking an account says which rule refused it, never to whom", async () => {
    const provider = microsoft();
    const d = deps(provider);
    const owner = await person();
    const tenantId = crypto.randomUUID();
    const ownerActor = crypto.randomUUID();
    const installation = await installTeamsBot(client.db, {
      accountId: owner.grant.accountId,
      workspaceId: owner.grant.workspaceId,
      tenantId,
      actorId: ownerActor,
      subjectId: owner.subject,
      nonce: crypto.randomUUID(),
    });
    const linkProof = (actorId: string) =>
      mintTeamsProof(STATE_SECRET, {
        purpose: "link",
        tenantId,
        actorId,
        workspaceId: owner.grant.workspaceId,
        generation: installation.generation,
      });
    const as = (subjectId: string) => ({ ...owner.grant, subjectId });
    // Each link is opened by the Teams user it names.
    const link = async (grant: AccessGrant, token: string, actorId: string) =>
      await linkTeamsAccount(d, grant, {
        token,
        microsoft: await linkSignIn(provider, d, grant, token, { oid: actorId }),
      });

    const ownerOther = crypto.randomUUID();
    expect(await refusal(link(owner.grant, linkProof(ownerOther), ownerOther))).toEqual({
      status: 409,
      reason: "link_opengeni_account_linked",
      message:
        "Your Opengeni account is already linked to a different Teams account in this workspace. Unlink it in the Teams integration, then message Opengeni in Teams to get a new link.",
    });
    const colleague = `user:teams-setup:${crypto.randomUUID()}`;
    expect(await refusal(link(as(colleague), linkProof(ownerActor), ownerActor))).toEqual({
      status: 409,
      reason: "teams_account_linked",
      message:
        "Your Teams account is already linked to a different Opengeni account in this workspace. Sign in to Opengeni with that account and try again.",
    });
    const colleagueActor = crypto.randomUUID();
    const colleagueProof = linkProof(colleagueActor);
    await link(as(colleague), colleagueProof, colleagueActor);
    expect(
      await refusal(
        link(as(`user:teams-setup:${crypto.randomUUID()}`), colleagueProof, colleagueActor),
      ),
    ).toEqual({
      status: 409,
      reason: "link_used",
      message: "This link was already used. Message Opengeni in Teams to get a new link.",
    });
    // A link for an installation that is no longer current is refused before any write.
    await disconnectTeamsBot(client.db, installation);
    expect(
      await refusal(
        linkTeamsAccount(d, as(`user:teams-setup:${crypto.randomUUID()}`), {
          token: linkProof(crypto.randomUUID()),
          microsoft: { code: "microsoft-code", state: "unused" },
        }),
      ),
    ).toMatchObject({ status: 403 });
  }, 60_000);

  test("an account link needs the Microsoft sign-in of the Teams user it names", async () => {
    const provider = microsoft();
    const d = deps(provider);
    const owner = await person();
    const tenantId = crypto.randomUUID();
    const installation = await installTeamsBot(client.db, {
      accountId: owner.grant.accountId,
      workspaceId: owner.grant.workspaceId,
      tenantId,
      actorId: crypto.randomUUID(),
      subjectId: owner.subject,
      nonce: crypto.randomUUID(),
    });
    // A guest or other person in the connected organization asks for a link,
    // then forwards it to a workspace member.
    const attacker = crypto.randomUUID();
    const proofFor = (actorId: string, actorName?: string) =>
      mintTeamsProof(STATE_SECRET, {
        purpose: "link",
        tenantId,
        actorId,
        workspaceId: owner.grant.workspaceId,
        generation: installation.generation,
        ...(actorName ? { actorName } : {}),
      });
    const forwarded = proofFor(attacker, "Mallory Guest");
    const member = { ...owner.grant, subjectId: `user:teams-setup:${crypto.randomUUID()}` };
    const memberActor = crypto.randomUUID();
    const notLinked = async () => {
      expect(await getTeamsActor(client.db, installation, attacker)).toBeNull();
    };

    // The link proof alone is no longer enough.
    expect(await refusal(linkTeamsAccount(d, member, { token: forwarded }))).toEqual({
      status: 400,
      reason: "link_sign_in_required",
      message:
        "Sign in to Microsoft with the account you use in Teams to link it. Open the link from Teams again.",
    });
    // The member signs in to Microsoft as themselves: another oid is refused
    // and the refusal names whose link it is.
    expect(
      await refusal(
        linkTeamsAccount(d, member, {
          token: forwarded,
          microsoft: await linkSignIn(provider, d, member, forwarded, {
            oid: memberActor,
            preferred_username: "member@contoso.test",
          }),
        }),
      ),
    ).toEqual({
      status: 403,
      reason: "link_identity_mismatch",
      message:
        "This link is for the Teams account “Mallory Guest”, but you signed in to Microsoft as member@contoso.test. If that Teams account is yours, open the link again and sign in to Microsoft with it. Otherwise, message Opengeni in Teams to get a link for your own account.",
    });
    await notLinked();
    // The same Microsoft user in another tenant (a different tid) is refused too.
    expect(
      await refusal(
        linkTeamsAccount(d, member, {
          token: forwarded,
          microsoft: await linkSignIn(provider, d, member, forwarded, {
            oid: attacker,
            tid: crypto.randomUUID(),
          }),
        }),
      ),
    ).toMatchObject({ status: 403, reason: "link_identity_mismatch" });
    await notLinked();
    // Without a name in the link, the refusal still says it's someone else's.
    const unnamed = proofFor(crypto.randomUUID());
    expect(
      await refusal(
        linkTeamsAccount(d, member, {
          token: unnamed,
          microsoft: await linkSignIn(provider, d, member, unnamed, { oid: memberActor }),
        }),
      ),
    ).toEqual({
      status: 403,
      reason: "link_identity_mismatch",
      message:
        "This link is for a different Teams account than the Microsoft account you signed in with. If the link is yours, open it again and sign in to Microsoft with the account you use in Teams. Otherwise, message Opengeni in Teams to get a link for your own account.",
    });

    // A sign-in started by the attacker can't be completed by the member.
    const attackerSignIn = await linkSignIn(
      provider,
      d,
      { ...owner.grant, subjectId: `user:teams-setup:${crypto.randomUUID()}` },
      forwarded,
      { oid: attacker },
    );
    expect(
      await refusal(linkTeamsAccount(d, member, { token: forwarded, microsoft: attackerSignIn })),
    ).toMatchObject({ status: 400, reason: "link_sign_in_expired" });
    await notLinked();

    const memberProof = proofFor(memberActor, "Member");
    // A setup sign-in can't complete a link, even when it is bound to it.
    const linkState = (await linkSignIn(provider, d, member, memberProof, { oid: memberActor }))
      .state;
    const binding = JSON.parse(Buffer.from(linkState.split(".")[0]!, "base64url").toString("utf8"));
    const setupState = mintTeamsAdminState(STATE_SECRET, {
      ...binding,
      purpose: "teams-admin-setup",
    }).token;
    expect(
      await refusal(
        linkTeamsAccount(d, member, {
          token: memberProof,
          microsoft: { code: "microsoft-code", state: setupState },
        }),
      ),
    ).toMatchObject({ status: 400, reason: "link_sign_in_expired" });
    // A refused sign-in doesn't use up the link.
    expect(
      await refusal(
        linkTeamsAccount(d, member, {
          token: memberProof,
          microsoft: await linkSignIn(provider, d, member, memberProof, { oid: attacker }),
        }),
      ),
    ).toMatchObject({ status: 403, reason: "link_identity_mismatch" });
    expect(await getTeamsActor(client.db, installation, memberActor)).toBeNull();

    // The person the link names links it, with no administrator role. A guest
    // signs in to this tenant and gets its tid and their guest object ID.
    await linkTeamsAccount(d, member, {
      token: memberProof,
      microsoft: await linkSignIn(provider, d, member, memberProof, {
        oid: memberActor,
        wids: [],
      }),
    });
    expect(await getTeamsActor(client.db, installation, memberActor)).toBe(member.subjectId);
  }, 60_000);

  test("with workspace routing, any active full member of the organization links, and nobody else", async () => {
    const provider = microsoft();
    const d = deps(provider, { teamsWorkspaceRoutingEnabled: true });
    const owner = await person();
    const tenantId = crypto.randomUUID();
    const installation = await installTeamsBot(client.db, {
      accountId: owner.grant.accountId,
      workspaceId: owner.grant.workspaceId,
      tenantId,
      actorId: crypto.randomUUID(),
      subjectId: owner.subject,
      nonce: crypto.randomUUID(),
    });
    const proofFor = (actorId: string) =>
      mintTeamsProof(STATE_SECRET, {
        purpose: "link",
        tenantId,
        actorId,
        workspaceId: owner.grant.workspaceId,
        generation: installation.generation,
      });
    // A member of the organization with no access to the connected workspace.
    const memberSubject = `user:teams-setup:${crypto.randomUUID()}`;
    const personal = crypto.randomUUID();
    await shared.admin`insert into workspaces(id,account_id,name) values(${personal},${owner.grant.accountId},'Personal')`;
    await shared.admin`insert into organization_memberships(account_id,subject_id,role,status,personal_workspace_id)
      values(${owner.grant.accountId},${memberSubject},'member','active',${personal})`;
    const member = { subjectId: memberSubject, workspaceId: owner.grant.workspaceId };
    const memberActor = crypto.randomUUID();
    const memberProof = proofFor(memberActor);
    await linkTeamsAccount(d, member, {
      token: memberProof,
      microsoft: await linkSignIn(provider, d, member as AccessGrant, memberProof, {
        oid: memberActor,
      }),
    });
    expect(await getTeamsActor(client.db, installation, memberActor)).toBe(memberSubject);

    // Someone outside the organization can't even start the Microsoft sign-in.
    const stranger = { ...member, subjectId: `user:teams-setup:${crypto.randomUUID()}` };
    const strangerActor = crypto.randomUUID();
    const strangerProof = proofFor(strangerActor);
    expect(await refusal(startTeamsLinkSignIn(d, stranger, strangerProof))).toEqual({
      status: 403,
      reason: "link_not_organization_member",
      message:
        "You need an Opengeni account in the organization that connected Teams. Ask your Opengeni administrator for an invite.",
    });
    expect(await refusal(linkTeamsAccount(d, stranger, { token: strangerProof }))).toMatchObject({
      status: 403,
      reason: "link_not_organization_member",
    });
    expect(await getTeamsActor(client.db, installation, strangerActor)).toBeNull();

    // A suspended member is no longer a member.
    await shared.admin`update organization_memberships set status='suspended'
      where account_id=${owner.grant.accountId} and subject_id=${memberSubject}`;
    const again = proofFor(crypto.randomUUID());
    expect(await refusal(startTeamsLinkSignIn(d, member, again))).toMatchObject({
      status: 403,
      reason: "link_not_organization_member",
    });
  }, 60_000);
});
