// opengeni:test-bounds-tolerate-load: the one bound is a text length
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Settings } from "@opengeni/config";
import {
  OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
  OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
  OPENGENI_SLACK_BOT_IDENTITY_SCOPE,
  OPENGENI_SLACK_BOT_REQUESTED_SCOPES,
  OPENGENI_SLACK_BOT_REQUIRED_SCOPES,
  OPENGENI_SLACK_BOT_SAFE_OPTIONAL_SCOPES,
  OPENGENI_SLACK_BOT_SESSION_METADATA_KEY,
  signDelegatedAccessToken,
  type AccessGrant,
  type Permission,
} from "@opengeni/contracts";
import {
  claimSlackBotDeleteOperation,
  claimSlackBotPostOperation,
  buildSlackApiRateLimiter,
  createConnection,
  createDb,
  createOrganizationApiKey,
  createScheduledTask,
  ensureExternalIdentity,
  createMemorySlackPublicationConfiguration,
  createSession,
  findSlackBotDirectMessageThread,
  prepareBotMessage,
  readPreparedBotMessage,
  enqueueMemorySlackPublication,
  getConnectionMetadata,
  getSlackBotPostOperation,
  listMemorySlackPublications,
  markSlackBotDeleteOperationProviderStarted,
  markSlackBotPostOperationProviderStarted,
  listConnectionsMetadata,
  listSlackInstallationBindings,
  loadConnectionCredentialForBroker,
  recordSlackBotInstallCallbackFailure,
  releaseSlackBotDeleteOperationClaim,
  releaseSlackBotPostOperationClaim,
  setConnectionStatus,
  updateConnection,
  updateSlackBotDocumentDestination,
  updateSessionProfileWithEvent,
  updateSessionTitleWithEvent,
  availableSlackBotConnectionMetadata,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { createApp } from "../src/app";
import { buildOpenGeniMcpServer } from "../src/mcp/server";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  createSlackFilesListCursor,
  nextSlackFilesListPage,
  resolveSlackFilesListPage,
} from "../src/integrations/slack-bot/files";
import {
  runSlackFileUpload,
  SlackFileUploadOutcomeUnknownError,
  type SlackFileUploadState,
} from "../src/integrations/slack-file-upload-flow";
import { createOpenGeniSlackBotClient } from "../src/integrations/slack-bot/create-client";
import {
  exchangeOpenGeniSlackAuthorizationCode,
  resolveSlackBotConnectionForTool,
  verifyOpenGeniSlackBotCredential,
} from "../src/integrations/slack-bot/installation";
import {
  prepareScheduledSlackBotPost,
  prepareSlackBotPost,
  requireReadableSlackBotConversation,
  sendSlackBotPost,
  slackBotDirectMessageOperationId,
  sendScheduledSlackBotPost,
  verifyScheduledTaskSlackChannel,
} from "../src/integrations/slack-bot/posting";
import { verifySessionAvatarImageToken } from "../src/integrations/session-avatar-image";
import { drainMemorySlackPublicationsOnce } from "../src/memory-slack-delivery";
import { getSlackBotDeleteOperation } from "../../../packages/db/test/helpers/slack-rows";

describe("organization bot posting from ordinary chats", () => {
  const CHANNEL = "C0ORGPOST";
  async function fixture(slack: ReturnType<typeof fakeSlack>) {
    const home = await freshWorkspace();
    const installed = await connectBot(home, slack.fetch);
    const connectionId = installed.body.connection.id;
    const [targetRow] = await shared!
      .admin`insert into workspaces(account_id, name) values (${home.accountId}, 'Target') returning id`;
    const target = { accountId: home.accountId, workspaceId: targetRow!.id as string };
    await shared!
      .admin`insert into workspace_inference_controls(account_id, workspace_id) values (${target.accountId}, ${target.workspaceId})`;
    await shared!
      .admin`insert into workspace_memberships(account_id, workspace_id, subject_id, role, permissions)
      values (${target.accountId}, ${target.workspaceId}, 'subject-a', 'member', ${shared!.admin.json(["connections:read", "connections:write"])})`;
    const token = randomUUID();
    const key = await createOrganizationApiKey(client.db, {
      accountId: home.accountId,
      name: "Bot administrator",
      prefix: "test",
      keyHash: createHash("sha256").update(token).digest("hex"),
      permissions: ["workspace:read", "workspace:admin", "connections:read", "connections:write"],
    });
    const server = app(slack.fetch);
    const setAccess = async (enabled: boolean) => {
      const response = await server.request(
        `/v1/workspaces/${home.workspaceId}/connections/${connectionId}/slack-bot/organization-access`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ enabled }),
        },
      );
      const body = await response.json();
      expect({ status: response.status, body }).toEqual({
        status: 200,
        body: { enabled, generation: expect.any(Number), workspaceIds: null },
      });
      return body as { enabled: boolean; generation: number };
    };
    const session = await createSession(client.db, {
      ...target,
      initialMessage: "Post as the bot",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId: "subject-a" },
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const grant: AccessGrant = {
      ...target,
      subjectId: "subject-a",
      principalKind: "human_session",
      permissions: ["connections:read"],
      metadata: {},
    };
    return { home, target, connectionId, session, grant, setAccess, server, key, token };
  }

  test("selected workspaces narrow access and old clients cannot widen the selection", async () => {
    const f = await fixture(fakeSlack());
    const path = `/v1/workspaces/${f.home.workspaceId}/connections/${f.connectionId}/slack-bot/organization-access`;
    const put = (body: unknown) =>
      f.server.request(path, {
        method: "PUT",
        headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await put({ enabled: true, workspaceIds: [f.target.workspaceId] })).status).toBe(200);
    expect(await availableSlackBotConnectionMetadata(client.db, f.target)).toHaveLength(1);
    // A key limited to the bot's own workspace can't share it beyond that, or
    // change sharing that already reaches further.
    const limitedToken = randomUUID();
    await createOrganizationApiKey(client.db, {
      accountId: f.home.accountId,
      name: "Limited administrator",
      prefix: "test",
      keyHash: createHash("sha256").update(limitedToken).digest("hex"),
      permissions: [],
      policy: {
        preset: "custom",
        permissions: [
          "workspace:read",
          "workspace:admin",
          "capabilities:manage",
          "connections:read",
          "connections:write",
          "account:admin",
        ],
        workspaceScope: { kind: "selected", workspaceIds: [f.home.workspaceId] },
      },
    });
    const sendFilesTo = async (authorityKind: string) =>
      (
        await f.server.request(
          `/v1/workspaces/${f.home.workspaceId}/connections/${f.connectionId}`,
          {
            method: "PATCH",
            headers: {
              authorization: `Bearer ${limitedToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              metadata: { documentDestination: { authorityKind, collectionId: null } },
            }),
          },
        )
      ).status;
    expect(await sendFilesTo("organization")).toBe(403);
    expect(await sendFilesTo("workspace")).toBe(200);
    const limitedPut = async (body: unknown) => {
      const response = await f.server.request(path, {
        method: "PUT",
        headers: { authorization: `Bearer ${limitedToken}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return [response.status, /limited to/.test(await response.text())];
    };
    expect(await limitedPut({ enabled: false })).toEqual([403, true]);
    expect((await put({ enabled: true, workspaceIds: [] })).status).toBe(200);
    for (const body of [
      { enabled: true, workspaceIds: [f.target.workspaceId] },
      { enabled: true, workspaceIds: null },
    ])
      expect(await limitedPut(body)).toEqual([403, true]);
    expect(await limitedPut({ enabled: false, workspaceIds: [] })).toEqual([200, false]);
    // Omitted workspaces keep the chosen ones, so turning it on reaches no more.
    expect(await limitedPut({ enabled: true })).toEqual([200, false]);
    expect((await put({ enabled: true, workspaceIds: [f.target.workspaceId] })).status).toBe(200);
    const prepared = await prepareSlackBotPost({
      db: client.db,
      grant: f.grant,
      sessionId: f.session.id,
      channelId: CHANNEL,
      text: "Selected target",
    });
    expect((await put({ enabled: true, workspaceIds: [] })).status).toBe(200);
    expect(await availableSlackBotConnectionMetadata(client.db, f.target)).toHaveLength(0);
    for (const enabled of [false, true]) {
      const response = await put({ enabled });
      expect(await response.json()).toMatchObject({ enabled, workspaceIds: [] });
    }
    expect(await availableSlackBotConnectionMetadata(client.db, f.target)).toHaveLength(0);
    await expect(
      sendSlackBotPost({
        db: client.db,
        settings,
        grant: f.grant,
        sessionId: f.session.id,
        messageId: prepared.messageId,
      }),
    ).rejects.toThrow();
    const other = await freshWorkspace();
    expect((await put({ enabled: true, workspaceIds: [other.workspaceId] })).status).toBe(403);
  });

  test("sharing exposes only the verified bot and sends with its home credential, once", async () => {
    if (!available) throw new Error("PostgreSQL required");
    const slack = fakeSlack({ extraMemberChannels: [CHANNEL], loseFirstPostResponse: true });
    const f = await fixture(slack);
    expect(await availableSlackBotConnectionMetadata(client.db, f.target)).toEqual([]);
    await f.setAccess(true);
    const listed = await f.server.request(
      `/v1/workspaces/${f.target.workspaceId}/connections/slack-bot/available`,
      {
        headers: { authorization: await bearer(f.target, "subject-a", ["connections:read"]) },
      },
    );
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({
      connections: [{ id: f.connectionId, subjectId: null, workspaceId: f.home.workspaceId }],
      organizationSharedConnectionIds: [f.connectionId],
    });
    const prepared = await prepareSlackBotPost({
      db: client.db,
      grant: f.grant,
      sessionId: f.session.id,
      channelId: CHANNEL,
      text: "Bot message",
    });
    expect(prepared.identity).toBe("organization_bot");
    const send = () =>
      sendSlackBotPost({
        db: client.db,
        settings,
        grant: f.grant,
        sessionId: f.session.id,
        messageId: prepared.messageId,
        slackFetch: slack.fetch,
      });
    await expect(send()).rejects.toThrow();
    const posted = await send();
    expect(posted.receipt.credentialRole).toBe(OPENGENI_SLACK_BOT_CREDENTIAL_ROLE);
    expect(posted.receipt.connectionId).toBe(f.connectionId);
    await send();
    expect(slack.calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
    expect(slack.committedPosts[0]).toMatchObject({
      channel: CHANNEL,
      clientMessageId: prepared.messageId,
    });
    await f.setAccess(false);
    expect(await send()).toMatchObject({ alreadySent: true, timestamp: posted.timestamp });
  });

  const DIRECT = "D0DIRECT1";
  const slackPerson = (id: string, facts: Record<string, unknown> = {}) => ({
    id,
    team_id: "T_OPEN_GENI",
    is_bot: false,
    deleted: false,
    is_restricted: false,
    is_ultra_restricted: false,
    profile: { display_name: id },
    ...facts,
  });

  test("a message to a person is checked, links the chat, opens the DM at send and posts once", async () => {
    if (!available) throw new Error("PostgreSQL required");
    const slack = fakeSlack({
      dmChannelId: DIRECT,
      dmUserId: "U0MEMBER1",
      slackUsers: { U0MEMBER1: slackPerson("U0MEMBER1") },
      loseFirstPostResponse: true,
    });
    const f = await fixture(slack);
    await f.setAccess(true);
    const prepare = (extra: { threadTimestamp?: string } = {}) =>
      prepareSlackBotPost({
        db: client.db,
        settings,
        slackFetch: slack.fetch,
        grant: f.grant,
        sessionId: f.session.id,
        userId: "U0MEMBER1",
        text: "The nightly import failed.",
        ...extra,
      });
    const prepared = await prepare();
    const chatUrl = new URL(
      `/workspaces/${f.target.workspaceId}/sessions/${f.session.id}`,
      settings.webBaseUrl ?? settings.publicBaseUrl!,
    ).toString();
    expect(prepared).toMatchObject({
      identity: "organization_bot",
      // The DM's conversation id stays server-side; the model sees the person.
      channelId: "U0MEMBER1",
      threadTimestamp: null,
      text: `The nightly import failed.\n\n<${chatUrl}|Open in Opengeni>`,
      sent: false,
    });
    expect(JSON.stringify(prepared)).not.toContain(DIRECT);
    // Preparing only checks the person; the DM is opened when sending.
    expect(
      slack.calls.filter((call) =>
        ["conversations.open", "chat.postMessage"].includes(call.method),
      ),
    ).toEqual([]);
    const send = () =>
      sendSlackBotPost({
        db: client.db,
        settings,
        grant: f.grant,
        sessionId: f.session.id,
        messageId: prepared.messageId,
        slackFetch: slack.fetch,
      });
    // The first response is lost after Slack committed the post; the retry
    // with the same messageId finds it instead of posting again.
    await expect(send()).rejects.toThrow();
    const posted = await send();
    expect(posted).toMatchObject({ channelId: "U0MEMBER1" });
    const replayed = await send();
    expect(replayed).toMatchObject({
      channelId: "U0MEMBER1",
      alreadySent: true,
      timestamp: posted.timestamp,
    });
    expect(JSON.stringify([posted, replayed])).not.toContain(DIRECT);
    expect(slack.calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
    expect(slack.committedPosts).toEqual([
      expect.objectContaining({
        channel: DIRECT,
        clientMessageId: slackBotDirectMessageOperationId(prepared.messageId),
        text: prepared.text,
        threadTimestamp: null,
      }),
    ]);
    // A reply in the DM's thread carries no second link.
    const reply = await prepare({ threadTimestamp: posted.timestamp! });
    expect(reply).toMatchObject({
      channelId: "U0MEMBER1",
      threadTimestamp: posted.timestamp,
      text: "The nightly import failed.",
    });
    expect(slack.committedPosts).toHaveLength(1);
  });

  test("a person's message records their name, and its thread once sent, for this chat", async () => {
    if (!available) throw new Error("PostgreSQL required");
    const slack = fakeSlack({
      dmChannelId: DIRECT,
      dmUserId: "U0MEMBER1",
      slackUsers: {
        U0MEMBER1: slackPerson("U0MEMBER1", {
          name: "ada",
          profile: { display_name: "ada", real_name: "Ada Lovelace" },
        }),
      },
    });
    const f = await fixture(slack);
    await f.setAccess(true);
    const scope = { ...f.target, sessionId: f.session.id };
    const prepare = (threadTimestamp?: string) =>
      prepareSlackBotPost({
        db: client.db,
        settings,
        slackFetch: slack.fetch,
        grant: f.grant,
        sessionId: f.session.id,
        userId: "U0MEMBER1",
        text: "The nightly import failed.",
        ...(threadTimestamp ? { threadTimestamp } : {}),
      });
    const send = (messageId: string) =>
      sendSlackBotPost({
        db: client.db,
        settings,
        grant: f.grant,
        sessionId: f.session.id,
        messageId,
        slackFetch: slack.fetch,
      });
    const prepared = await prepare();
    // The send approval card reads the person's name with the message.
    expect(
      await readPreparedBotMessage(client.db, { ...scope, id: prepared.messageId }),
    ).toMatchObject({
      channelId: "U0MEMBER1",
      recipientName: "Ada Lovelace",
    });
    const target = await resolveSlackBotConnectionForTool({
      db: client.db,
      grant: f.grant,
      sessionId: f.session.id,
      requestedConnectionId: f.connectionId,
    });
    const readable = (sessionId: string, channelId: string, threadTimestamp?: string) =>
      requireReadableSlackBotConversation({
        db: client.db,
        grant: f.grant,
        sessionId,
        target,
        channelId,
        ...(threadTimestamp ? { threadTimestamp } : {}),
      });
    const refused = "This chat can read a direct message only if it started there";
    // Channels read as before; a person's direct message does not.
    await readable(f.session.id, CHANNEL);
    await expect(readable(f.session.id, DIRECT, "1.000")).rejects.toThrow(refused);

    const posted = await send(prepared.messageId);
    const home = { accountId: f.home.accountId, workspaceId: f.home.workspaceId };
    const thread = (slackThreadTs: string) =>
      findSlackBotDirectMessageThread(client.db, {
        ...home,
        connectionId: f.connectionId,
        slackChannelId: DIRECT,
        slackThreadTs,
      });
    expect(await thread(posted.timestamp!)).toEqual({
      sessionWorkspaceId: f.target.workspaceId,
      sessionId: f.session.id,
      slackUserId: "U0MEMBER1",
    });
    // The chat reads the thread it sent, but not the rest of the person's
    // direct message, and no other chat reads it.
    await readable(f.session.id, DIRECT, posted.timestamp!);
    await expect(readable(f.session.id, DIRECT)).rejects.toThrow(refused);
    await expect(readable(f.session.id, DIRECT, "9.000")).rejects.toThrow(refused);
    const otherChat = await createSession(client.db, {
      ...f.target,
      initialMessage: "Another chat",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId: "subject-a" },
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await expect(readable(otherChat.id, DIRECT, posted.timestamp!)).rejects.toThrow(refused);
    await expect(readable(otherChat.id, DIRECT)).rejects.toThrow(refused);
    // A chat started in a direct message reads that conversation.
    await shared!.admin`
      insert into slack_interactions (account_id, workspace_id, connection_id, slack_team_id,
        slack_channel_id, slack_thread_ts, route_key, triggering_provider_event_id,
        initiating_slack_user_id, owning_subject_id, visibility, session_reservation_id, session_id)
      values (${f.target.accountId}, ${f.target.workspaceId}, ${f.connectionId}, 'T_OPEN_GENI',
        ${DIRECT}, '2.000', ${`${DIRECT}:2.000`}, ${`E_${randomUUID()}`},
        'U0MEMBER1', 'subject-a', 'workspace', ${otherChat.id}, ${otherChat.id})`;
    await readable(otherChat.id, DIRECT);
    await readable(otherChat.id, DIRECT, "7.000");

    // A reply the chat sends in that thread keeps it the thread replies arrive in.
    const reply = await prepare(posted.timestamp!);
    const replied = await send(reply.messageId);
    expect(replied.timestamp).not.toBe(posted.timestamp);
    expect(await thread(replied.timestamp!)).toBeNull();
    expect(await thread(posted.timestamp!)).toMatchObject({ sessionId: f.session.id });

    // A message prepared before this release recorded anything (no name, no
    // row) still shows the person's id, and records its thread when sent.
    const earlier = await prepareBotMessage(client.db, {
      ...scope,
      scheduledTaskId: null,
      connectionId: f.connectionId,
      connectionVersion: target.connection.version,
      homeWorkspaceId: f.home.workspaceId,
      sharingGeneration: target.sharingGeneration ?? 0,
      channelId: "U0MEMBER1",
      threadTimestamp: null,
      text: "Prepared by the previous release",
    });
    expect(await readPreparedBotMessage(client.db, { ...scope, id: earlier.id })).toMatchObject({
      recipientName: null,
    });
    const earlierPosted = await send(earlier.id);
    expect(await thread(earlierPosted.timestamp!)).toMatchObject({ sessionId: f.session.id });
  });

  test("a chat reads the thread of a direct message it sent by the person's id, and no other direct message", async () => {
    if (!available) throw new Error("PostgreSQL required");
    const slack = fakeSlack({
      dmChannelId: DIRECT,
      dmUserId: "U0MEMBER1",
      slackUsers: { U0MEMBER1: slackPerson("U0MEMBER1") },
    });
    const f = await fixture(slack);
    await f.setAccess(true);
    const otherChat = await createSession(client.db, {
      ...f.target,
      initialMessage: "Another chat",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId: "subject-a" },
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const dm = async (sessionId: string, text: string, threadTimestamp?: string) => {
      const prepared = await prepareSlackBotPost({
        db: client.db,
        settings,
        slackFetch: slack.fetch,
        grant: f.grant,
        sessionId,
        userId: "U0MEMBER1",
        text,
        ...(threadTimestamp ? { threadTimestamp } : {}),
      });
      return await sendSlackBotPost({
        db: client.db,
        settings,
        grant: f.grant,
        sessionId,
        messageId: prepared.messageId,
        slackFetch: slack.fetch,
      });
    };
    const tool = async (sessionId: string, name: string, args: Record<string, unknown>) => {
      const server = buildOpenGeniMcpServer(
        { db: client.db, settings, slackFetch: slack.fetch } as unknown as ApiRouteDeps,
        {
          ...f.grant,
          metadata: {
            sessionId,
            firstPartyMcpTools: [
              "slack_bot_channel_history",
              "slack_bot_thread_replies",
              "slack_bot_list_files",
              "slack_bot_file_info",
              "slack_bot_file_content",
            ],
          },
        },
        { slackBotAvailable: true },
      ) as unknown as {
        _registeredTools: Record<
          string,
          { handler: (args: Record<string, unknown>, extra: unknown) => Promise<unknown> }
        >;
      };
      const result = (await server._registeredTools[name]!.handler(
        { connectionId: f.connectionId, ...args },
        {},
      )) as { content: Array<{ text: string }>; isError?: boolean };
      if (result.isError) throw new Error(result.content[0]!.text);
      return result.content[0]!.text;
    };
    const refused = "This chat can read a direct message only if it started there";
    const posted = await dm(f.session.id, "The nightly import failed.");

    // The chat names the thread by the person, reads it from the bot's direct
    // message, and never sees that conversation's id.
    const before = slack.calls.length;
    const read = await tool(f.session.id, "slack_bot_thread_replies", {
      channelId: "U0MEMBER1",
      threadTimestamp: posted.timestamp,
    });
    expect(JSON.parse(read)).toMatchObject({
      channel: { id: "U0MEMBER1", isDirectMessage: true },
      threadTimestamp: posted.timestamp,
      messages: expect.any(Array),
    });
    expect(read).not.toContain(DIRECT);
    expect(
      slack.calls.slice(before).find((call) => call.method === "conversations.replies"),
    ).toMatchObject({ channel: DIRECT });

    // Nothing else of the direct message is readable: another thread, the
    // history, its files, or the thread from another chat. Slack is not asked.
    const asked = slack.calls.length;
    await expect(
      tool(f.session.id, "slack_bot_thread_replies", {
        channelId: "U0MEMBER1",
        threadTimestamp: "9.000",
      }),
    ).rejects.toThrow(refused);
    await expect(
      tool(otherChat.id, "slack_bot_thread_replies", {
        channelId: "U0MEMBER1",
        threadTimestamp: posted.timestamp,
      }),
    ).rejects.toThrow(refused);
    for (const channelId of [DIRECT, "U0MEMBER1"]) {
      await expect(tool(f.session.id, "slack_bot_channel_history", { channelId })).rejects.toThrow(
        refused,
      );
      await expect(tool(f.session.id, "slack_bot_list_files", { channelId })).rejects.toThrow(
        refused,
      );
      await expect(
        tool(f.session.id, "slack_bot_file_info", { channelId, fileId: "F_IMAGE" }),
      ).rejects.toThrow(refused);
      await expect(
        tool(f.session.id, "slack_bot_file_content", { channelId, fileId: "F_IMAGE" }),
      ).rejects.toThrow(refused);
    }
    expect(slack.calls.length).toBe(asked);
    // Channels are unaffected.
    expect(
      JSON.parse(await tool(f.session.id, "slack_bot_list_files", { channelId: "C_MEMBER" })),
    ).toMatchObject({ files: expect.any(Array) });

    // Another chat replying in that thread does not take it over, and a reply
    // into a thread no chat recorded claims nothing.
    const home = { accountId: f.home.accountId, workspaceId: f.home.workspaceId };
    const thread = (slackThreadTs: string) =>
      findSlackBotDirectMessageThread(client.db, {
        ...home,
        connectionId: f.connectionId,
        slackChannelId: DIRECT,
        slackThreadTs,
      });
    await dm(otherChat.id, "Me too.", posted.timestamp!);
    await expect(
      tool(otherChat.id, "slack_bot_thread_replies", {
        channelId: "U0MEMBER1",
        threadTimestamp: posted.timestamp,
      }),
    ).rejects.toThrow(refused);
    expect(await thread(posted.timestamp!)).toMatchObject({ sessionId: f.session.id });
    await dm(f.session.id, "In a thread the person started.", "5.000");
    expect(await thread("5.000")).toBeNull();
    await expect(
      tool(f.session.id, "slack_bot_thread_replies", {
        channelId: "U0MEMBER1",
        threadTimestamp: "5.000",
      }),
    ).rejects.toThrow(refused);
  });

  test("a server on the previous release never sends a person's message or reveals its DM", async () => {
    if (!available) throw new Error("PostgreSQL required");
    const slack = fakeSlack({
      dmChannelId: DIRECT,
      dmUserId: "U0MEMBER1",
      slackUsers: { U0MEMBER1: slackPerson("U0MEMBER1") },
    });
    const f = await fixture(slack);
    await f.setAccess(true);
    const prepared = await prepareSlackBotPost({
      db: client.db,
      settings,
      slackFetch: slack.fetch,
      grant: f.grant,
      sessionId: f.session.id,
      userId: "U0MEMBER1",
      text: "Mixed releases",
    });
    expect(prepared.channelId).toBe("U0MEMBER1");
    const target = await resolveSlackBotConnectionForTool({
      db: client.db,
      grant: f.grant,
      sessionId: f.session.id,
      requestedConnectionId: f.connectionId,
    });
    const bot = createOpenGeniSlackBotClient(
      { db: client.db, settings, slackFetch: slack.fetch },
      target,
    );
    // The previous release's send: the saved destination as a channel, under
    // the prepared message id, with its channel check.
    const oldServerSend = () =>
      bot.postMessage({
        operationId: prepared.messageId,
        channelId: prepared.channelId,
        text: prepared.text,
        requireActiveNonSharedChannel: true,
      });
    const oldServerReplay = () =>
      getSlackBotPostOperation(
        client.db,
        target.connection.workspaceId,
        f.connectionId,
        prepared.messageId,
      );
    await expect(oldServerSend()).rejects.toThrow("channel_not_found");
    expect(slack.committedPosts).toHaveLength(0);
    const posted = await sendSlackBotPost({
      db: client.db,
      settings,
      grant: f.grant,
      sessionId: f.session.id,
      messageId: prepared.messageId,
      slackFetch: slack.fetch,
    });
    expect(posted).toMatchObject({ channelId: "U0MEMBER1" });
    // After the new release posted it, the old one still finds no completed
    // post to replay and cannot post it again.
    expect((await oldServerReplay())?.status).not.toBe("completed");
    await expect(oldServerSend()).rejects.toThrow("channel_not_found");
    expect(slack.committedPosts).toEqual([expect.objectContaining({ channel: DIRECT })]);
  });

  test("bots, deactivated people and people outside the Slack workspace are refused", async () => {
    if (!available) throw new Error("PostgreSQL required");
    const slack = fakeSlack({
      dmChannelId: DIRECT,
      slackUsers: {
        U0BOT0001: slackPerson("U0BOT0001", { is_bot: true }),
        U0APP0001: slackPerson("U0APP0001", { is_app_user: true }),
        U0GONE001: slackPerson("U0GONE001", { deleted: true }),
        U0EXTERN1: slackPerson("U0EXTERN1", { team_id: "T0OTHERORG" }),
        U0STRANGE: slackPerson("U0STRANGE", { is_stranger: true }),
        W0NOTEAM1: slackPerson("W0NOTEAM1", { team_id: undefined }),
        // Enterprise Grid: home workspace elsewhere, listed in this one or not.
        W0GRIDUSR: slackPerson("W0GRIDUSR", {
          team_id: "T0SIBLING",
          enterprise_user: { id: "W0GRIDUSR", teams: ["T_OPEN_GENI", "T0SIBLING"] },
        }),
        W0GRIDOUT: slackPerson("W0GRIDOUT", {
          team_id: "T0SIBLING",
          enterprise_user: { id: "W0GRIDOUT", teams: ["T0SIBLING"] },
        }),
        U0GUEST01: slackPerson("U0GUEST01", { is_restricted: true }),
      },
    });
    const f = await fixture(slack);
    await f.setAccess(true);
    const prepare = (userId: string, text = "Heads up") =>
      prepareSlackBotPost({
        db: client.db,
        settings,
        slackFetch: slack.fetch,
        grant: f.grant,
        sessionId: f.session.id,
        userId,
        text,
      });
    // An over-long message is refused before Slack is asked anything.
    const callsBefore = slack.calls.length;
    await expect(prepare("U0GUEST01", "x".repeat(40_000))).rejects.toThrow(
      "Shorten the message by",
    );
    expect(slack.calls).toHaveLength(callsBefore);
    await expect(prepare("U0BOT0001")).rejects.toThrow("is an app or bot in Slack");
    await expect(prepare("U0APP0001")).rejects.toThrow("is an app or bot in Slack");
    await expect(prepare("U0GONE001")).rejects.toThrow("is deactivated in Slack");
    for (const outsider of ["U0EXTERN1", "U0STRANGE", "W0NOTEAM1", "W0GRIDOUT"]) {
      await expect(prepare(outsider)).rejects.toThrow("is not a member of this Slack workspace");
    }
    expect(slack.calls.some((call) => call.method === "conversations.open")).toBe(false);
    // A guest is still a member of the workspace, and so is a Grid member
    // whose home workspace is a sibling.
    expect(await prepare("U0GUEST01")).toMatchObject({ channelId: "U0GUEST01" });
    expect(await prepare("W0GRIDUSR")).toMatchObject({ channelId: "W0GRIDUSR" });
    await expect(
      prepareSlackBotPost({
        db: client.db,
        settings,
        slackFetch: slack.fetch,
        grant: f.grant,
        sessionId: f.session.id,
        channelId: CHANNEL,
        userId: "U0GUEST01",
        text: "Both",
      }),
    ).rejects.toThrow("either channelId or userId");
  });

  test("revocation and re-enabling do not authorize an old prepared message", async () => {
    if (!available) throw new Error("PostgreSQL required");
    const slack = fakeSlack({ extraMemberChannels: [CHANNEL] });
    const f = await fixture(slack);
    const first = await f.setAccess(true);
    const prepared = await prepareSlackBotPost({
      db: client.db,
      grant: f.grant,
      sessionId: f.session.id,
      channelId: CHANNEL,
      text: "Old intent",
    });
    await f.setAccess(false);
    const next = await f.setAccess(true);
    expect(next.generation).toBeGreaterThan(first.generation);
    await expect(
      sendSlackBotPost({
        db: client.db,
        settings,
        grant: f.grant,
        sessionId: f.session.id,
        messageId: prepared.messageId,
        slackFetch: slack.fetch,
      }),
    ).rejects.toThrow("Bot access changed");
    expect(slack.committedPosts).toHaveLength(0);
  });

  test("revocation during caller revalidation blocks the next physical request", async () => {
    if (!available) throw new Error("PostgreSQL required");
    const slack = fakeSlack({ extraMemberChannels: [CHANNEL] });
    const f = await fixture(slack);
    await f.setAccess(true);
    const prepared = await prepareSlackBotPost({
      db: client.db,
      grant: f.grant,
      sessionId: f.session.id,
      channelId: CHANNEL,
      text: "No stale access",
    });
    let revoked = false;
    const before = slack.calls.length;
    await expect(
      sendSlackBotPost({
        db: client.db,
        settings,
        grant: f.grant,
        sessionId: f.session.id,
        messageId: prepared.messageId,
        slackFetch: slack.fetch,
        authorizeProviderRequest: async () => {
          if (!revoked) {
            revoked = true;
            await f.setAccess(false);
          }
          return true;
        },
      }),
    ).rejects.toThrow("organization access");
    expect(slack.calls.length).toBe(before);
  });

  test("ordinary members cannot share a bot and other organizations cannot discover it", async () => {
    if (!available) throw new Error("PostgreSQL required");
    const slack = fakeSlack();
    const f = await fixture(slack);
    const refused = await f.server.request(
      `/v1/workspaces/${f.home.workspaceId}/connections/${f.connectionId}/slack-bot/organization-access`,
      {
        method: "PUT",
        headers: {
          authorization: await bearer(f.home, "subject-a", ["connections:write"]),
          "content-type": "application/json",
        },
        body: '{"enabled":true}',
      },
    );
    expect(refused.status).toBe(403);
    await f.setAccess(true);
    const other = await freshWorkspace();
    expect(await availableSlackBotConnectionMetadata(client.db, other)).toEqual([]);
    await expect(
      prepareSlackBotPost({
        db: client.db,
        grant: { ...f.grant, permissions: [] },
        sessionId: f.session.id,
        channelId: CHANNEL,
        text: "No permission",
      }),
    ).rejects.toThrow("connections:read");
  });

  test.each(["existing", "generated", "child"] as const)(
    "a scheduled %s chat uses the ordinary bot capability",
    async (kind) => {
      if (!available) throw new Error("PostgreSQL required");
      const slack = fakeSlack({ extraMemberChannels: [CHANNEL] });
      const f = await fixture(slack);
      await f.setAccess(true);
      const task = await createScheduledTask(client.db, {
        ...f.target,
        name: "Continue a chat",
        status: "active",
        schedule: { type: "manual" },
        temporalScheduleId: `test-${randomUUID()}`,
        runMode: "existing_session",
        targetSessionId: f.session.id,
        overlapPolicy: "skip",
        agentConfig: { prompt: "Post as the bot", resources: [], tools: [], metadata: {} },
        metadata: {},
      });
      // Seed only the accepted-turn provenance exercised here. Live dispatch
      // also freezes the complete task execution snapshot.
      const run = await shared!.admin.begin(async (tx) => {
        // This disposable fixture tests accepted-turn lineage, independently of
        // the scheduler's full admission protocol. Restore its trigger atomically.
        await tx`alter table scheduled_task_runs disable trigger scheduled_agent_run_execution_admission`;
        const [row] =
          await tx`insert into scheduled_task_runs(account_id,workspace_id,task_id,trigger_type,status,completed_at)
        values (${f.target.accountId},${f.target.workspaceId},${task.id},'manual','completed',now()) returning id`;
        await tx`set constraints all immediate`;
        await tx`alter table scheduled_task_runs enable trigger scheduled_agent_run_execution_admission`;
        return row!;
      });
      if (kind !== "existing") {
        const root = await createSession(client.db, {
          ...f.target,
          initialMessage: "Scheduled work",
          resources: [],
          metadata: { scheduledTaskId: task.id, scheduledTaskRunId: run.id },
          createdBy: { kind: "service", subjectId: "scheduler" },
          createdByContext: { scheduledTaskId: task.id, scheduledTaskRunId: run.id },
          model: "test-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
        });
        f.session =
          kind === "generated"
            ? root
            : await createSession(client.db, {
                ...f.target,
                parentSessionId: root.id,
                rootSessionId: root.id,
                initialMessage: "Child summary",
                resources: [],
                metadata: {},
                model: "test-model",
                reasoningEffort: "medium",
                latencyMode: "standard",
                sandboxBackend: "none",
              });
      }
      const turnId = randomUUID();
      const attemptId = randomUUID();
      await shared!.admin.begin(async (tx) => {
        await tx`select set_config('opengeni.session_inference_claim','1',true)`;
        // This fixture exercises lineage classification; scheduler admission and
        // credential copying are covered by scheduled-task routing tests.
        await tx`alter table session_turns disable trigger accepted_scheduled_turn_connection_authority_capture`;
        await tx`insert into session_turns(id,account_id,workspace_id,session_id,trigger_event_id,temporal_workflow_id,
        status,source,position,prompt,model,reasoning_effort,sandbox_backend,execution_generation,
        initiator_kind,initiator_subject_id,initiator_context,scheduled_task_run_id)
        values (${turnId},${f.target.accountId},${f.target.workspaceId},${f.session.id},${randomUUID()},${`bot-${turnId}`},
          'running','system',1,'Post as the bot','test-model','medium','none',1,'service','scheduler','{}',${run!.id})`;
        await tx`update sessions set active_turn_id=${turnId},status='running' where id=${f.session.id}`;
        await tx`update session_turns set active_attempt_id=${attemptId} where id=${turnId}`;
        await tx`insert into session_turn_attempts(id,account_id,workspace_id,session_id,turn_id,execution_generation,state,
        temporal_workflow_id,temporal_workflow_run_id,temporal_activity_id,verified_control_revision,mcp_approval_policies)
        values (${attemptId},${f.target.accountId},${f.target.workspaceId},${f.session.id},${turnId},1,'running',${`bot-${turnId}`},
          ${`run-${attemptId}`},${`activity-${attemptId}`},0,'{}')`;
        await tx`set constraints all immediate`;
        await tx`alter table session_turns enable trigger accepted_scheduled_turn_connection_authority_capture`;
      });
      const grant: AccessGrant = {
        ...f.grant,
        principalKind: "agent_attempt",
        subjectId: "worker:first-party-mcp",
        metadata: { sessionId: f.session.id, turnId, attemptId, executionGeneration: 1 },
      };
      const prepared = await prepareSlackBotPost({
        db: client.db,
        grant,
        sessionId: f.session.id,
        channelId: CHANNEL,
        text: "Scheduled summary",
      });
      const sent = await sendSlackBotPost({
        db: client.db,
        settings,
        grant,
        sessionId: f.session.id,
        messageId: prepared.messageId,
        slackFetch: slack.fetch,
      });
      expect(slack.committedPosts).toHaveLength(1);
      // The result says it was the app's bot, never a person's account.
      expect(sent.postedAs).toEqual({
        identity: "opengeni_slack_bot",
        summary:
          "Posted by the Opengeni Slack app's bot, not by any person's Slack account. Slack shows the app, or the agent name it posted under, as the sender.",
      });
      await expect(
        prepareSlackBotPost({
          db: client.db,
          grant: { ...grant, metadata: { ...grant.metadata, executionGeneration: 2 } },
          sessionId: f.session.id,
          channelId: CHANNEL,
          text: "Stale attempt",
        }),
      ).rejects.toThrow();
    },
  );

  test("configured organization sharing can be read and disabled for an unhealthy local bot", async () => {
    if (!available) throw new Error("PostgreSQL required");
    const f = await fixture(fakeSlack());
    const path = `/v1/workspaces/${f.home.workspaceId}/connections/${f.connectionId}/slack-bot/organization-access`;
    const read = () => f.server.request(path, { headers: { authorization: `Bearer ${f.token}` } });
    expect(await (await read()).json()).toEqual({
      enabled: false,
      generation: 0,
      workspaceIds: null,
    });
    await f.setAccess(true);
    const connection = (await getConnectionMetadata(
      client.db,
      f.home.workspaceId,
      f.connectionId,
      null,
    ))!;
    await setConnectionStatus(client.db, f.home.workspaceId, "needs_reauth", "test", {
      id: connection.id,
      version: connection.version,
      subjectId: null,
    });
    expect(await availableSlackBotConnectionMetadata(client.db, f.target)).toEqual([]);
    expect(await (await read()).json()).toEqual({
      enabled: true,
      generation: 1,
      workspaceIds: null,
    });
    await f.setAccess(false);
    expect(await (await read()).json()).toEqual({
      enabled: false,
      generation: 2,
      workspaceIds: null,
    });
    const wrongHome = await f.server.request(
      `/v1/workspaces/${f.target.workspaceId}/connections/${f.connectionId}/slack-bot/organization-access`,
      { headers: { authorization: `Bearer ${f.token}` } },
    );
    expect(wrongHome.status).toBe(404);
  });
});

const DELEGATION_SECRET = randomBytes(32).toString("hex");
const ENCRYPTION_KEY = randomBytes(32).toString("base64");

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;
let settings: Settings;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-slack-bot");
  if (!shared) {
    available = false;
    console.warn("[slack-bot] docker unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
  settings = testSettings({
    productAccessMode: "managed",
    delegationSecret: DELEGATION_SECRET,
    environmentsEncryptionKey: ENCRYPTION_KEY,
    publicBaseUrl: "https://app.example.test",
    integrationsStateSecret: "slack-state-secret-for-tests",
    slackClientId: "slack-client-id",
    slackClientSecret: "slack-client-secret",
    slackSigningSecret: "slack-signing-secret",
  }) as Settings;
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
});

afterEach(async () => {
  if (!shared) return;
  // The publication configuration and receipt records are intentionally
  // append-only in production. This test file owns a disposable database, so
  // temporarily disable only those immutability triggers while removing its
  // per-test tenant. Foreign-key triggers remain active and the DDL rolls back
  // with the transaction if any cleanup step fails.
  await shared.admin.begin(async (sql) => {
    await sql`alter table memory_slack_publication_receipts disable trigger memory_slack_publication_receipts_immutable`;
    await sql`alter table memory_slack_publication_configurations disable trigger memory_slack_publication_configurations_immutable`;
    await sql`delete from memory_slack_publication_receipts where account_id in (select id from managed_accounts where name = 'slack bot acct')`;
    await sql`delete from memory_slack_publications where account_id in (select id from managed_accounts where name = 'slack bot acct')`;
    await sql`delete from memory_slack_publication_configurations where account_id in (select id from managed_accounts where name = 'slack bot acct')`;
    await sql`delete from managed_accounts where name = 'slack bot acct'`;
    await sql`delete from slack_api_rate_limits`;
    await sql`alter table memory_slack_publication_configurations enable trigger memory_slack_publication_configurations_immutable`;
    await sql`alter table memory_slack_publication_receipts enable trigger memory_slack_publication_receipts_immutable`;
  });
});

async function freshWorkspace(): Promise<{
  accountId: string;
  workspaceId: string;
}> {
  const [account] = await shared!.admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('slack bot acct') returning id`;
  const [workspace] = await shared!.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'slack bot ws') returning id`;
  await shared!
    .admin`insert into workspace_inference_controls (workspace_id, account_id) values (${workspace!.id}, ${account!.id})`;
  for (const subjectId of ["subject-a", "subject-b"]) {
    await shared!.admin`
      insert into workspace_memberships (
        account_id, workspace_id, subject_id, subject_label, role, permissions
      ) values (
        ${account!.id}, ${workspace!.id}, ${subjectId}, ${subjectId}, 'member',
        ${shared!.admin.json(["connections:read", "connections:write", "capabilities:manage"])}
      )`;
  }
  return { accountId: account!.id, workspaceId: workspace!.id };
}

async function bearer(
  workspace: { accountId: string; workspaceId: string },
  subjectId: string,
  permissions: Permission[],
): Promise<string> {
  return `Bearer ${await signDelegatedAccessToken(DELEGATION_SECRET, {
    ...workspace,
    subjectId,
    permissions,
    principalKind: "human_session",
    exp: Math.floor(Date.now() / 1000) + 3_600,
  })}`;
}

function fixtureBotToken(): string {
  return ["xoxb", "fixture", "not-a-real-credential"].join("-");
}

type SlackCall = {
  blocks: string | null;
  method: string;
  channel: string | null;
  count: string | null;
  page: string | null;
  cursor: string | null;
  limit: string | null;
  fileId: string | null;
  clientMessageId: string | null;
  parentTimestamp: string | null;
  oldest: string | null;
  latest: string | null;
  inclusive: string | null;
  threadTimestamp: string | null;
  unfurlLinks: string | null;
  unfurlMedia: string | null;
  username: string | null;
  iconUrl: string | null;
  hasText: boolean;
  query: string;
  searchQuery: string | null;
  channelTypes: string | null;
  contentTypes: string | null;
};

type CommittedSlackPost = {
  channel: string;
  clientMessageId: string;
  text: string;
  threadTimestamp: string | null;
  timestamp: string;
};

function fakeSlack(
  options: {
    scopes?: string[];
    displayName?: string;
    realName?: string;
    oauthAppId?: string;
    installedAppId?: string;
    teamId?: string;
    botUserId?: string;
    botId?: string;
    loseFirstPostResponse?: boolean;
    losePostResponseTexts?: string[];
    omitPostClientMessageIdFromReads?: boolean;
    postReadDecoyCount?: number;
    postReadPageSize?: number;
    postVisibilityDelayReads?: number;
    rejectFirstPostCode?: string;
    /** Refuse every post with this Slack error code. */
    rejectAllPostsCode?: string;
    /** Refuse posts that carry a custom name or picture, as Slack does with a bad one. */
    rejectIdentityPosts?: boolean;
    loseFirstDeleteResponse?: boolean;
    loseFirstDeleteBeforeCommit?: boolean;
    deleteErrorCode?: string;
    transcriptRequiresUserSession?: boolean;
    transcriptInFileInfo?: boolean;
    image?: { bytes: Uint8Array; declaredMime?: string; responseMime?: string; size?: number };
    imageSharedViaParent?: boolean;
    fileListResponse?: (input: { count: number; page: number }) => Record<string, unknown>;
    /** Extra channels, with realistic IDs, that the bot is a member of. */
    extraMemberChannels?: string[];
    dmUserId?: string;
    /** People `users.info` returns by id; anyone else reads as the bot's own user. */
    slackUsers?: Record<string, Record<string, unknown>>;
    /** The direct-message id `conversations.open` returns. */
    dmChannelId?: string;
  } = {},
) {
  const isMemberChannel = (channel: string) =>
    channel === "C_MEMBER" || (options.extraMemberChannels ?? []).includes(channel);
  const calls: SlackCall[] = [];
  const committedPosts: CommittedSlackPost[] = [];
  const committedDeletes = new Set<string>();
  let postAttempts = 0;
  const lostPostResponses = new Set<string>();
  let pausedPost: {
    entered: Promise<void>;
    release: () => void;
    signalEntered: () => void;
    released: Promise<void>;
  } | null = null;
  let hiddenPostReadsRemaining = options.postVisibilityDelayReads ?? 0;
  let deleteAttempts = 0;
  let failNextMemberChannelCheck = false;
  let memberChannelState = {
    isArchived: false,
    isShared: false,
    isExternallyShared: false,
    isOrgShared: false,
  };
  const reconciliationMessages = (
    channel: string,
    threadTimestamp: string | null,
  ): Record<string, unknown>[] => {
    const hideCommitted = hiddenPostReadsRemaining > 0;
    if (hideCommitted) hiddenPostReadsRemaining -= 1;
    const decoys = Array.from({ length: options.postReadDecoyCount ?? 0 }, (_, index) => ({
      ts: `0.${String(index + 1).padStart(3, "0")}`,
      user: "U_DECOY",
      text: `reconciliation decoy ${index + 1}`,
      ...(threadTimestamp ? { thread_ts: threadTimestamp } : {}),
    }));
    const posts = hideCommitted
      ? []
      : committedPosts
          .filter(
            (post) =>
              post.channel === channel &&
              (threadTimestamp
                ? post.threadTimestamp === threadTimestamp
                : post.threadTimestamp === null),
          )
          .map((post) => ({
            ts: post.timestamp,
            bot_id: options.botId ?? "B_OPEN_GENI",
            text: post.text,
            ...(post.threadTimestamp ? { thread_ts: post.threadTimestamp } : {}),
            ...(options.omitPostClientMessageIdFromReads
              ? {}
              : { client_msg_id: post.clientMessageId }),
          }));
    return [...decoys, ...posts];
  };
  const pagedMessages = (
    messages: Record<string, unknown>[],
    cursor: string | null,
  ): { messages: Record<string, unknown>[]; nextCursor: string } => {
    const pageSize = Math.max(1, options.postReadPageSize ?? 100);
    const offset = cursor && /^offset:\d+$/.test(cursor) ? Number(cursor.slice(7)) : 0;
    const page = messages.slice(offset, offset + pageSize);
    const nextOffset = offset + page.length;
    return {
      messages: page,
      nextCursor: nextOffset < messages.length ? `offset:${nextOffset}` : "",
    };
  };
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const method = url.pathname.replace(/^\/api\//, "");
    const params = new URLSearchParams(String(init?.body ?? ""));
    calls.push({
      blocks: params.get("blocks"),
      method,
      channel: params.get("channel"),
      count: params.get("count"),
      page: params.get("page"),
      cursor: params.get("cursor"),
      limit: params.get("limit"),
      fileId: params.get("file"),
      clientMessageId: params.get("client_msg_id"),
      parentTimestamp: params.get("ts"),
      oldest: params.get("oldest"),
      latest: params.get("latest"),
      inclusive: params.get("inclusive"),
      threadTimestamp: params.get("thread_ts"),
      unfurlLinks: params.get("unfurl_links"),
      unfurlMedia: params.get("unfurl_media"),
      username: params.get("username"),
      iconUrl: params.get("icon_url"),
      hasText: params.has("text"),
      query: url.search,
      searchQuery: params.get("query"),
      channelTypes: params.get("channel_types"),
      contentTypes: params.get("content_types"),
    });
    const headers =
      method === "auth.test"
        ? {
            "x-oauth-scopes": (options.scopes ?? OPENGENI_SLACK_BOT_REQUESTED_SCOPES).join(","),
          }
        : undefined;
    if (url.hostname === "files.slack.com") {
      if (url.pathname.includes("F_IMAGE")) {
        return new Response(options.image?.bytes ?? fixturePng(), {
          headers: { "content-type": options.image?.responseMime ?? "image/png" },
        });
      }
      if (url.pathname.includes("huddle-transcript") && options.transcriptRequiresUserSession) {
        return new Response(null, {
          status: 302,
          headers: {
            location:
              "https://fixture.slack.com/?redir=%2Ffiles-pri%2FT_OPEN_GENI-FTRANSCRIPT%2Fdownload%2Fhuddle-transcript",
          },
        });
      }
      return url.pathname.includes("huddle-transcript")
        ? new Response("00:00 Test Member: A bounded transcript fixture.", {
            headers: {
              "content-type": "application/vnd.slack-huddle-transcript; charset=utf-8",
            },
          })
        : new Response(
            '<div class="quip-canvas-content"><h1>Meeting notes</h1><p class="embedded-file">File ID: sf:FTRANSCRIPT</p></div>',
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
    }
    if (method === "oauth.v2.access") {
      return Response.json({
        ok: true,
        access_token: fixtureBotToken(),
        app_id: options.oauthAppId ?? "A_OPEN_GENI",
      });
    }
    if (method === "auth.test") {
      return Response.json(
        {
          ok: true,
          team_id: options.teamId ?? "T_OPEN_GENI",
          team: "Opengeni Test Workspace",
          user_id: options.botUserId ?? "U_OPEN_GENI",
          bot_id: options.botId ?? "B_OPEN_GENI",
        },
        { headers },
      );
    }
    if (method === "users.info") {
      const person = options.slackUsers?.[params.get("user") ?? ""];
      if (person) return Response.json({ ok: true, user: person });
      return Response.json({
        ok: true,
        user: {
          id: options.botUserId ?? "U_OPEN_GENI",
          is_bot: true,
          deleted: false,
          profile: {
            display_name: options.displayName ?? "Opengeni",
            real_name: options.realName ?? "Opengeni",
            api_app_id: options.installedAppId ?? "A_OPEN_GENI",
          },
        },
      });
    }
    if (method === "assistant.search.context") {
      return Response.json({
        ok: true,
        results: {
          messages: [
            {
              author_name: "Ada",
              author_user_id: "U_ADA",
              team_id: "T_TEAM",
              channel_id: "C_MEMBER",
              channel_name: "general",
              message_ts: "1755300000.000100",
              content: `decision: ${"x".repeat(3000)}`,
              is_author_bot: false,
              permalink: "https://team.slack.com/archives/C_MEMBER/p1755300000000100",
            },
            { content: "no channel or ts; must be dropped" },
          ],
          files: [
            {
              file_id: "F_DOC",
              title: "Launch plan",
              file_type: "canvas",
              author_user_id: "U_ADA",
              author_name: "Ada",
              date_created: 1755200000,
              date_updated: 1755210000,
              content: "plan excerpt",
              permalink: "http://attacker.example/not-https",
            },
          ],
          channels: [
            {
              team_id: "T_TEAM",
              creator_user_id: "U_ADA",
              date_created: 1755100000,
              name: "launch",
              topic: "Launch coordination",
              purpose: "Ship the launch",
              permalink: "https://team.slack.com/archives/C_LAUNCH",
            },
          ],
        },
        response_metadata: { next_cursor: "search-cursor-2" },
      });
    }
    if (method === "conversations.list") {
      return Response.json({
        ok: true,
        channels: [
          {
            id: "C_MEMBER",
            name: "general",
            is_private: false,
            is_member: true,
          },
          {
            id: "G_PRIVATE",
            name: "private",
            is_private: true,
            is_member: false,
          },
          ...(options.extraMemberChannels ?? []).map((id) => ({
            id,
            name: `channel-${id.toLowerCase()}`,
            is_private: id.startsWith("G"),
            is_member: true,
          })),
        ],
        response_metadata: { next_cursor: "" },
      });
    }
    if (method === "conversations.info") {
      if (failNextMemberChannelCheck) {
        failNextMemberChannelCheck = false;
        return Response.json({ ok: false, error: "not_in_channel" });
      }
      const channel = params.get("channel") ?? "";
      // Slack names conversations, not people, here.
      if (/^[UW]/.test(channel)) return Response.json({ ok: false, error: "channel_not_found" });
      return Response.json({
        ok: true,
        channel: {
          id: channel,
          name: isMemberChannel(channel) ? "general" : "private",
          is_private: channel.startsWith("G"),
          is_member: isMemberChannel(channel),
          is_im: channel.startsWith("D"),
          is_mpim: channel === "G_GROUP",
          ...(channel.startsWith("D") ? { user: options.dmUserId ?? "U_OWNER" } : {}),
          is_archived: isMemberChannel(channel) && memberChannelState.isArchived,
          is_shared: isMemberChannel(channel) && memberChannelState.isShared,
          is_ext_shared: isMemberChannel(channel) && memberChannelState.isExternallyShared,
          is_org_shared: isMemberChannel(channel) && memberChannelState.isOrgShared,
        },
      });
    }
    if (method === "conversations.history") {
      const channel = params.get("channel") ?? "";
      const page = pagedMessages(
        [
          {
            ts: "1.000",
            user: "U_MEMBER",
            text: "bounded history",
            thread_ts: "1.000",
            reply_count: 1,
            files: [
              {
                id: "F_CANVAS",
                name: "meeting-notes",
                title: "Meeting notes",
                mode: "canvas",
                filetype: "quip",
                mimetype: "application/vnd.slack-docs",
                size: 1234,
                channels: ["C_MEMBER"],
                canvas_metadata: { originating_huddle_id: "H_FIXTURE" },
                huddle_transcript_file_id: "FTRANSCRIPT",
              },
            ],
          },
          ...reconciliationMessages(channel, null),
        ],
        params.get("cursor"),
      );
      return Response.json({
        ok: true,
        messages: page.messages,
        response_metadata: { next_cursor: page.nextCursor },
      });
    }
    if (method === "conversations.replies") {
      const threadTimestamp = params.get("ts") ?? "";
      const page = pagedMessages(
        [
          {
            ts: "1.000",
            user: "U_MEMBER",
            text: "bounded history",
            thread_ts: "1.000",
          },
          {
            ts: "1.001",
            user: "U_REPLY",
            text: "bounded thread reply",
            thread_ts: "1.000",
          },
          ...reconciliationMessages(params.get("channel") ?? "", threadTimestamp),
        ],
        params.get("cursor"),
      );
      return Response.json({
        ok: true,
        messages: page.messages,
        response_metadata: { next_cursor: page.nextCursor },
      });
    }
    if (method === "users.list") {
      return Response.json({
        ok: true,
        members: [
          {
            id: "U_MEMBER",
            name: "member",
            is_bot: false,
            deleted: false,
            profile: { display_name: "Member", real_name: "Test Member" },
          },
        ],
        response_metadata: { next_cursor: "" },
      });
    }
    if (method === "files.list") {
      const count = Number(params.get("count"));
      const page = Number(params.get("page"));
      if (options.fileListResponse) {
        return Response.json({
          ok: true,
          ...options.fileListResponse({ count, page }),
        });
      }
      return Response.json({
        ok: true,
        files: [
          {
            id: "F_CANVAS",
            name: "meeting-notes",
            title: "Meeting notes",
            mode: "canvas",
            filetype: "quip",
            mimetype: "application/vnd.slack-docs",
            size: 1234,
            channels: ["C_MEMBER"],
            canvas_metadata: { originating_huddle_id: "H_FIXTURE" },
            huddle_transcript_file_id: "FTRANSCRIPT",
          },
        ],
        paging: { count, total: 1, page, pages: 1 },
      });
    }
    if (method === "files.info") {
      const fileId = params.get("file") ?? "F_CANVAS";
      const transcript = fileId === "FTRANSCRIPT";
      if (fileId === "F_IMAGE") {
        return Response.json({
          ok: true,
          file: {
            id: fileId,
            name: "thread-image.png",
            title: "Thread image",
            mode: "hosted",
            filetype: "png",
            mimetype: options.image?.declaredMime ?? "image/png",
            size: options.image?.size ?? (options.image?.bytes ?? fixturePng()).byteLength,
            channels: [options.imageSharedViaParent ? "G_PRIVATE" : "C_MEMBER"],
            url_private_download:
              "https://files.slack.com/files-pri/T_OPEN_GENI-F_IMAGE/download/thread-image.png",
          },
        });
      }
      return Response.json({
        ok: true,
        file: {
          id: fileId,
          name: transcript ? "huddle-transcript" : "meeting-notes",
          title: transcript ? "Huddle transcript" : "Meeting notes",
          mode: transcript ? "huddle_transcript" : "canvas",
          filetype: transcript ? "huddle_transcript" : "quip",
          mimetype: transcript
            ? "application/vnd.slack-huddle-transcript"
            : "application/vnd.slack-docs",
          size: transcript ? 4567 : 1234,
          channels: transcript ? [] : [fileId === "F_OTHER" ? "G_PRIVATE" : "C_MEMBER"],
          groups: transcript ? ["C_CANVAS"] : [],
          embedded_file_ids: options.imageSharedViaParent ? ["F_IMAGE"] : undefined,
          canvas_metadata: transcript ? undefined : { originating_huddle_id: "H_FIXTURE" },
          huddle_transcript_file_id: transcript ? undefined : "FTRANSCRIPT",
          huddle_transcription:
            options.transcriptInFileInfo &&
            transcript &&
            params.get("include_transcription") === "true"
              ? {
                  channel_id: "C_MEMBER",
                  date_start: 1_785_141_690,
                  date_end: 1_785_141_750,
                  lines: [
                    {
                      user_id: "U_MEMBER",
                      start_time_ms: 0,
                      contents: "A transcript returned directly by files.info.",
                    },
                  ],
                  blocks: [],
                  transcription_time_ranges: [],
                }
              : undefined,
          url_private_download: transcript
            ? "https://files.slack.com/files-pri/T_OPEN_GENI-FTRANSCRIPT/download/huddle-transcript"
            : "https://files.slack.com/files-pri/T_OPEN_GENI-F_CANVAS/download/meeting-notes.html",
        },
      });
    }
    if (method === "conversations.open") {
      return Response.json({ ok: true, channel: { id: options.dmChannelId ?? "D_MEMBER" } });
    }
    if (method === "chat.postMessage") {
      const clientMessageId = params.get("client_msg_id");
      const channel = params.get("channel");
      if (!clientMessageId || !channel) {
        return Response.json({ ok: false, error: "invalid_arguments" });
      }
      postAttempts += 1;
      if (options.rejectFirstPostCode && postAttempts === 1) {
        return Response.json({ ok: false, error: options.rejectFirstPostCode });
      }
      if (options.rejectAllPostsCode) {
        return Response.json({ ok: false, error: options.rejectAllPostsCode });
      }
      // Slack refuses an icon_url of 256 characters or more.
      const iconUrl = params.get("icon_url");
      if (
        (iconUrl !== null && iconUrl.length >= 256) ||
        (options.rejectIdentityPosts && (iconUrl !== null || params.get("username") !== null))
      ) {
        return Response.json({ ok: false, error: "invalid_arguments" });
      }
      if (pausedPost) {
        const gate = pausedPost;
        gate.signalEntered();
        await gate.released;
        pausedPost = null;
      }
      const committed: CommittedSlackPost = {
        channel,
        clientMessageId,
        text: params.get("text") ?? "",
        threadTimestamp: params.get("thread_ts"),
        timestamp: `${committedPosts.length + 2}.000`,
      };
      committedPosts.push(committed);
      const loseByText =
        options.losePostResponseTexts?.includes(committed.text) === true &&
        !lostPostResponses.has(committed.text);
      if (loseByText) lostPostResponses.add(committed.text);
      if ((options.loseFirstPostResponse && postAttempts === 1) || loseByText) {
        throw new Error("fixture Slack response lost after commit");
      }
      return Response.json({
        ok: true,
        channel: committed.channel,
        ts: committed.timestamp,
      });
    }
    if (method === "chat.update") {
      const channel = params.get("channel");
      const timestamp = params.get("ts");
      if (!channel || !timestamp) {
        return Response.json({ ok: false, error: "invalid_arguments" });
      }
      return Response.json({ ok: true, channel, ts: timestamp });
    }
    if (method === "chat.delete") {
      const channel = params.get("channel");
      const timestamp = params.get("ts");
      if (!channel || !timestamp) {
        return Response.json({ ok: false, error: "invalid_arguments" });
      }
      deleteAttempts += 1;
      if (options.deleteErrorCode) {
        return Response.json({ ok: false, error: options.deleteErrorCode });
      }
      if (options.loseFirstDeleteBeforeCommit && deleteAttempts === 1) {
        throw new Error("fixture Slack delete response lost before commit");
      }
      committedDeletes.add(`${channel}:${timestamp}`);
      if (options.loseFirstDeleteResponse && deleteAttempts === 1) {
        throw new Error("fixture Slack delete response lost after commit");
      }
      return Response.json({ ok: true, channel, ts: timestamp });
    }
    if (method === "chat.getPermalink") {
      const channel = params.get("channel");
      const timestamp = params.get("message_ts");
      if (!channel || !timestamp) {
        return Response.json({ ok: false, error: "invalid_arguments" });
      }
      return committedDeletes.has(`${channel}:${timestamp}`)
        ? Response.json({ ok: false, error: "message_not_found" })
        : Response.json({
            ok: true,
            channel,
            permalink: "https://fixture.slack.com/message",
          });
    }
    return Response.json({ ok: false, error: "unexpected_method" });
  };
  return {
    fetch: fetch as typeof globalThis.fetch,
    calls,
    committedPosts,
    committedDeletes,
    failNextMemberChannelCheck: () => {
      failNextMemberChannelCheck = true;
    },
    setMemberChannelState: (state: Partial<typeof memberChannelState>) => {
      memberChannelState = { ...memberChannelState, ...state };
    },
    pauseNextPost: () => {
      let signalEntered!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => {
        signalEntered = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      pausedPost = { entered, release, signalEntered, released };
      return { entered, release };
    },
  };
}

function fixturePng(): Uint8Array {
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  );
}

describe("Slack files.list pagination adapter", () => {
  const context = {
    connectionId: "11111111-1111-4111-8111-111111111111",
    key: randomBytes(32),
  };

  test("bounds count and advances exactly once across realistic pages", () => {
    expect(resolveSlackFilesListPage({ channelId: "C_MEMBER", limit: 999 }, context)).toEqual({
      count: 200,
      page: 1,
    });

    const firstPage = resolveSlackFilesListPage({ channelId: "C_MEMBER", limit: 1 }, context);
    expect(firstPage).toEqual({ count: 1, page: 1 });
    const nextPage = nextSlackFilesListPage(
      {
        files: [{ id: "F_PAGE_1" }],
        paging: { count: 1, total: 2, page: 1, pages: 2 },
      },
      firstPage,
      1,
    );
    expect(nextPage).toBe(2);
    const cursor = createSlackFilesListCursor(
      { channelId: "C_MEMBER", count: firstPage.count, page: nextPage! },
      context,
    );
    expect(cursor).toMatch(/^files-v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

    const secondPage = resolveSlackFilesListPage({ channelId: "C_MEMBER", cursor }, context);
    expect(secondPage).toEqual({ count: 1, page: 2 });
    expect(
      nextSlackFilesListPage(
        {
          files: [{ id: "F_PAGE_2" }],
          paging: { count: 1, total: 2, page: 2, pages: 2 },
        },
        secondPage,
        1,
      ),
    ).toBeNull();
  });

  test("rejects malformed, mixed, oversized, and non-advancing provider paging", () => {
    const requested = { count: 1, page: 1 };
    const invalidPayloads = [
      { files: [] },
      {
        files: [],
        paging: { count: 1, total: 0, page: 1, pages: 0 },
        response_metadata: { next_cursor: "legacy-cursor" },
      },
      {
        files: [{ id: "F_ONE" }, { id: "F_TWO" }],
        paging: { count: 1, total: 1, page: 1, pages: 1 },
      },
      {
        files: [{ id: "F_PAGE_1" }],
        paging: { count: 1, total: 2, page: 2, pages: 2 },
      },
      {
        files: [{ id: "F_PAGE_1" }],
        paging: { count: 1, total: 2, page: 1, pages: 1 },
      },
    ];
    for (const payload of invalidPayloads) {
      expect(() =>
        nextSlackFilesListPage(
          payload,
          requested,
          Array.isArray(payload.files) ? payload.files.length : 0,
        ),
      ).toThrow("invalid_files_paging");
    }

    expect(() =>
      nextSlackFilesListPage(
        {
          files: [{ id: "F_PAGE_1" }],
          paging: { count: 1, total: 2, page: 1, pages: 2 },
        },
        { count: 1, page: 2 },
        1,
      ),
    ).toThrow("invalid_files_paging");
  });

  test("binds opaque continuations to connection, channel, and page size", () => {
    const cursor = createSlackFilesListCursor(
      { channelId: "C_MEMBER", count: 1, page: 2 },
      context,
    );
    expect(() => resolveSlackFilesListPage({ channelId: "C_OTHER", cursor }, context)).toThrow(
      "invalid_files_cursor",
    );
    expect(() =>
      resolveSlackFilesListPage({ channelId: "C_MEMBER", cursor, limit: 2 }, context),
    ).toThrow("invalid_files_cursor");
    expect(() =>
      resolveSlackFilesListPage(
        { channelId: "C_MEMBER", cursor },
        { ...context, connectionId: crypto.randomUUID() },
      ),
    ).toThrow("invalid_files_cursor");
    const replacement = cursor.endsWith("A") ? "B" : "A";
    expect(() =>
      resolveSlackFilesListPage(
        {
          channelId: "C_MEMBER",
          cursor: `${cursor.slice(0, -1)}${replacement}`,
        },
        context,
      ),
    ).toThrow("invalid_files_cursor");
  });
});

describe("Opengeni Slack bot credential verification", () => {
  test("exchanges the authorization code server-side with the configured callback", async () => {
    let requestUrl = "";
    let requestInit: RequestInit | undefined;
    const authorization = await exchangeOpenGeniSlackAuthorizationCode(
      {
        code: "authorization-code",
        clientId: "client-id",
        clientSecret: "client-secret",
        redirectUri: "https://app.example.test/v1/integrations/slack/callback",
      },
      (async (input, init) => {
        requestUrl = String(input);
        requestInit = init;
        return Response.json({
          ok: true,
          access_token: fixtureBotToken(),
          app_id: "A_OPEN_GENI",
        });
      }) as typeof globalThis.fetch,
    );

    expect(authorization).toEqual({
      accessToken: fixtureBotToken(),
      appId: "A_OPEN_GENI",
    });
    expect(requestUrl).toBe("https://slack.com/api/oauth.v2.access");
    expect(requestInit?.method).toBe("POST");
    expect(requestInit?.redirect).toBe("error");
    expect(new URLSearchParams(String(requestInit?.body))).toEqual(
      new URLSearchParams({
        code: "authorization-code",
        client_id: "client-id",
        client_secret: "client-secret",
        redirect_uri: "https://app.example.test/v1/integrations/slack/callback",
      }),
    );
  });

  test("rejects non-bot and oversized OAuth exchange responses", async () => {
    const input = {
      code: "authorization-code",
      clientId: "client-id",
      clientSecret: "fixture-client-secret",
      redirectUri: "https://app.example.test/v1/integrations/slack/callback",
    };
    await expect(
      exchangeOpenGeniSlackAuthorizationCode(input, (async () =>
        Response.json({
          ok: true,
          access_token: ["xoxp", "fixture", "not-a-real-credential"].join("-"),
        })) as typeof globalThis.fetch),
    ).rejects.toThrow("did not return a bot token");
    await expect(
      exchangeOpenGeniSlackAuthorizationCode(
        input,
        (async () =>
          new Response("{}", {
            headers: { "content-length": String(3 * 1024 * 1024) },
          })) as typeof globalThis.fetch,
      ),
    ).rejects.toThrow();
    await expect(
      exchangeOpenGeniSlackAuthorizationCode(input, (async () =>
        Response.json({ ok: true, access_token: fixtureBotToken() })) as typeof globalThis.fetch),
    ).rejects.toThrow("did not return an app identity");
  });

  test("accepts only required plus canonical safe optional scopes", async () => {
    expect(OPENGENI_SLACK_BOT_REQUIRED_SCOPES).toEqual([
      "app_mentions:read",
      "canvases:read",
      "channels:history",
      "channels:read",
      "chat:write",
      "commands",
      "files:read",
      "groups:history",
      "groups:read",
      "im:history",
      "im:read",
      "im:write",
      "mpim:history",
      "mpim:read",
      "users:read",
    ]);
    const exact = fakeSlack({ scopes: OPENGENI_SLACK_BOT_REQUIRED_SCOPES });
    const verified = await verifyOpenGeniSlackBotCredential(
      fixtureBotToken(),
      { appId: "A_OPEN_GENI", displayName: "Opengeni" },
      exact.fetch,
      new Date("2026-01-02T03:04:05.000Z"),
    );
    expect(verified).toMatchObject({
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES].sort(),
      metadata: {
        credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
        slackTeamId: "T_OPEN_GENI",
        botDisplayName: "Opengeni",
        verifiedAt: "2026-01-02T03:04:05.000Z",
      },
    });
    expect(exact.calls.map((call) => call.method)).toEqual(["auth.test", "users.info"]);
    expect(exact.calls.every((call) => call.query === "")).toBe(true);

    const staging = await verifyOpenGeniSlackBotCredential(
      fixtureBotToken(),
      { appId: "A_OPEN_GENI", displayName: "Opengeni Staging" },
      fakeSlack({ displayName: "", realName: "Opengeni" }).fetch,
      new Date("2026-01-02T03:04:05.000Z"),
    );
    expect(staging.metadata.botDisplayName).toBe("Opengeni Staging");

    await expect(
      verifyOpenGeniSlackBotCredential(
        fixtureBotToken(),
        { appId: "A_OPEN_GENI", displayName: "Opengeni" },
        fakeSlack({
          scopes: OPENGENI_SLACK_BOT_REQUIRED_SCOPES.filter((scope) => scope !== "groups:history"),
        }).fetch,
      ),
    ).rejects.toThrow("do not satisfy");
    for (const unsafe of [
      "reactions:write",
      "users:read.email",
      "admin",
      "admin.users:read",
      "search:read.enterprise",
      "future:unknown",
    ]) {
      await expect(
        verifyOpenGeniSlackBotCredential(
          fixtureBotToken(),
          { appId: "A_OPEN_GENI", displayName: "Opengeni" },
          fakeSlack({ scopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES, unsafe] }).fetch,
        ),
      ).rejects.toThrow("do not satisfy");
    }
    await expect(
      verifyOpenGeniSlackBotCredential(
        fixtureBotToken(),
        { appId: "A_OPEN_GENI", displayName: "Opengeni" },
        fakeSlack({
          scopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES, "chat:write.public"],
        }).fetch,
      ),
    ).rejects.toThrow("do not satisfy");
    await expect(
      verifyOpenGeniSlackBotCredential(
        fixtureBotToken(),
        { appId: "A_DIFFERENT_APP", displayName: "Opengeni" },
        fakeSlack().fetch,
      ),
    ).rejects.toThrow("does not belong to the authorized Slack app");
  });
});

function app(slackFetch: typeof globalThis.fetch, routeSettings: Settings = settings) {
  return createApp({
    settings: routeSettings,
    db: client.db,
    bus: {} as never,
    workflowClient: {} as never,
    managedAuth: null,
    slackFetch,
  } as never);
}

async function startBotInstall(
  workspace: { accountId: string; workspaceId: string },
  slackFetch: typeof globalThis.fetch,
  connectionId?: string,
  subjectId = "subject-a",
): Promise<{
  response: Response;
  state: string | null;
  authorizationUrl: string | null;
}> {
  const response = await app(slackFetch).request(
    `/v1/workspaces/${workspace.workspaceId}/connections/slack-bot/install`,
    {
      method: "POST",
      headers: {
        authorization: await bearer(workspace, subjectId, [
          "connections:read",
          "connections:write",
          "capabilities:manage",
        ]),
        "content-type": "application/json",
      },
      body: JSON.stringify(connectionId ? { connectionId } : {}),
    },
  );
  if (response.status !== 200) return { response, state: null, authorizationUrl: null };
  const installation = (await response.json()) as { authorizationUrl: string };
  return {
    response,
    state: new URL(installation.authorizationUrl).searchParams.get("state"),
    authorizationUrl: installation.authorizationUrl,
  };
}

async function completeBotInstall(
  slackFetch: typeof globalThis.fetch,
  state: string,
  callbackQuery = "code=fixture-code",
): Promise<Response> {
  return await app(slackFetch).request(
    `/v1/integrations/slack/callback?${callbackQuery}&state=${encodeURIComponent(state)}`,
  );
}

async function connectBot(
  workspace: { accountId: string; workspaceId: string },
  slackFetch: typeof globalThis.fetch,
  connectionId?: string,
) {
  const start = await startBotInstall(workspace, slackFetch, connectionId);
  if (start.response.status !== 200 || !start.state) {
    return {
      response: start.response,
      body: { connection: { id: "", grantedScopes: [] } },
    };
  }
  const response = await completeBotInstall(slackFetch, start.state);
  const connections = await listConnectionsMetadata(client.db, workspace.workspaceId, "subject-a");
  const connection = connections.find(
    (candidate) => candidate.metadata.credentialRole === OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
  );
  const body = {
    connection: {
      id: connection?.id ?? "",
      grantedScopes: connection?.grantedScopes ?? [],
    },
  };
  return { response, body };
}

async function connectedTestBot(
  workspace: { accountId: string; workspaceId: string },
  slackFetch: typeof globalThis.fetch,
  authorizeProviderRequest?: () => Promise<boolean | void>,
  slackAccessMode: Settings["slackAccessMode"] = "full",
) {
  const connected = await connectBot(workspace, slackFetch);
  const connection = await getConnectionMetadata(
    client.db,
    workspace.workspaceId,
    connected.body.connection.id,
    null,
  );
  if (!connection) throw new Error("expected connected Slack bot fixture");
  const resolved = await resolveSlackBotConnectionForTool({
    db: client.db,
    grant: {
      ...workspace,
      subjectId: "subject-a",
      permissions: ["connections:read"],
      metadata: {},
    },
    sessionId: null,
    requestedConnectionId: connection.id,
  });
  return {
    connection,
    resolved,
    bot: createOpenGeniSlackBotClient(
      {
        db: client.db,
        settings: { ...settings, slackAccessMode },
        slackFetch,
        ...(authorizeProviderRequest ? { authorizeProviderRequest } : {}),
      },
      resolved,
    ),
  };
}

type CallbackFailureAudit = {
  accountId: string;
  workspaceId: string;
  subjectId: string | null;
  targetId: string | null;
  metadata: Record<string, unknown>;
};

async function callbackFailureAudits(workspaceId: string): Promise<CallbackFailureAudit[]> {
  return await shared!.admin<CallbackFailureAudit[]>`
    select
      account_id as "accountId",
      workspace_id as "workspaceId",
      subject_id as "subjectId",
      target_id as "targetId",
      metadata
    from audit_events
    where workspace_id = ${workspaceId}
      and action = 'slack_bot.install.callback.failed'
    order by occurred_at, id`;
}

async function withFailingLifecycleAudit<T>(
  workspaceId: string,
  action: "slack_bot.connected" | "slack_bot.reinstalled" | "slack_bot.disconnected",
  fn: () => Promise<T>,
): Promise<T> {
  const suffix = crypto.randomUUID().replaceAll("-", "");
  const functionName = `og_test_slack_lifecycle_${suffix}`;
  const triggerName = `og_test_slack_lifecycle_${suffix}`;
  if (!/^[0-9a-f-]{36}$/.test(workspaceId)) throw new Error("invalid fixture workspace id");
  await shared!.admin.unsafe(`
    create function ${functionName}() returns trigger language plpgsql as $$
    begin
      if new.workspace_id = '${workspaceId}'::uuid and new.action = '${action}' then
        raise exception 'fixture lifecycle audit failure';
      end if;
      return new;
    end;
    $$;
    create trigger ${triggerName}
      before insert on audit_events
      for each row execute function ${functionName}();
  `);
  try {
    return await fn();
  } finally {
    await shared!.admin.unsafe(`
      drop trigger if exists ${triggerName} on audit_events;
      drop function if exists ${functionName}();
    `);
  }
}

async function withFailingConnectionInsert<T>(
  workspaceId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const suffix = crypto.randomUUID().replaceAll("-", "");
  const functionName = `og_test_slack_connection_${suffix}`;
  const triggerName = `og_test_slack_connection_${suffix}`;
  if (!/^[0-9a-f-]{36}$/.test(workspaceId)) throw new Error("invalid fixture workspace id");
  await shared!.admin.unsafe(`
    create function ${functionName}() returns trigger language plpgsql as $$
    begin
      if new.workspace_id = '${workspaceId}'::uuid then
        raise exception 'fixture connection persistence failure';
      end if;
      return new;
    end;
    $$;
    create trigger ${triggerName}
      before insert on connections
      for each row execute function ${functionName}();
  `);
  try {
    return await fn();
  } finally {
    await shared!.admin.unsafe(`
      drop trigger if exists ${triggerName} on connections;
      drop function if exists ${functionName}();
    `);
  }
}

describe("Opengeni Slack bot connection", () => {
  test("installing the workspace bot is integration administration, not a Member action", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const denied = await app(slack.fetch).request(
      `/v1/workspaces/${workspace.workspaceId}/connections/slack-bot/install`,
      {
        method: "POST",
        headers: {
          authorization: await bearer(workspace, "subject-a", [
            "connections:read",
            "connections:write",
          ]),
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      },
    );
    expect(denied.status).toBe(403);
    expect(await denied.text()).toContain("capabilities:manage");
    expect(slack.calls).toEqual([]);
  });

  test("a Member cannot install the workspace bot through the shared Connect flow either", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const denied = await app(slack.fetch, { ...settings, integrationsEnabled: true }).request(
      `/v1/workspaces/${workspace.workspaceId}/connect/attempts`,
      {
        method: "POST",
        headers: {
          authorization: await bearer(workspace, "subject-a", [
            "workspace:read",
            "connections:read",
            "connections:write",
          ]),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          providerId: "slack-bot",
          ownership: "workspace",
          returnUrl: "https://host.example/finish",
          idempotencyKey: randomUUID(),
        }),
      },
    );
    expect(denied.status).toBe(403);
    expect(await denied.text()).toContain("capabilities:manage");
    expect(slack.calls).toEqual([]);
  });

  test("requires connections:write before starting Slack OAuth", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();

    const denied = await app(slack.fetch).request(
      `/v1/workspaces/${workspace.workspaceId}/connections/slack-bot/install`,
      {
        method: "POST",
        headers: {
          authorization: await bearer(workspace, "subject-a", ["connections:read"]),
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      },
    );

    expect(denied.status).toBe(403);
    expect(slack.calls).toEqual([]);
  });

  test("refuses workspace-bot installation when inbound Slack signatures cannot be verified", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const response = await app(slack.fetch, {
      ...settings,
      slackSigningSecret: undefined,
    } as Settings).request(
      `/v1/workspaces/${workspace.workspaceId}/connections/slack-bot/install`,
      {
        method: "POST",
        headers: {
          authorization: await bearer(workspace, "subject-a", [
            "connections:read",
            "connections:write",
            "capabilities:manage",
          ]),
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      },
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: { status: 503, code: "upstream_unavailable", retryable: true },
    });
    expect(slack.calls).toEqual([]);
  });

  test("requests the reaction-capable bot manifest and completes the callback", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const start = await startBotInstall(workspace, slack.fetch);
    expect(start.response.status).toBe(200);
    if (!start.state || !start.authorizationUrl) {
      throw new Error("expected Slack installation authorization URL fixture");
    }
    const authorizationUrl = new URL(start.authorizationUrl);
    expect(authorizationUrl.origin).toBe("https://slack.com");
    expect(authorizationUrl.pathname).toBe("/oauth/v2/authorize");
    expect(authorizationUrl.searchParams.get("scope")).toBe(
      OPENGENI_SLACK_BOT_REQUESTED_SCOPES.join(","),
    );
    expect(authorizationUrl.searchParams.has("user_scope")).toBe(false);

    const callback = await completeBotInstall(slack.fetch, start.state);
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toContain("slack=connected");
    const [connection] = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, null)
    ).filter(
      (candidate) => candidate.metadata.credentialRole === OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
    );
    expect(connection).toMatchObject({
      status: "active",
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES].sort(),
      verifiedInstallVersion: 1,
    });
    expect(connection?.verifiedInstallAt).not.toBeNull();
    expect(
      await listSlackInstallationBindings(client.db, {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
      }),
    ).toEqual([
      expect.objectContaining({
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        connectionId: connection!.id,
        slackTeamId: "T_OPEN_GENI",
        botId: "B_OPEN_GENI",
        botUserId: "U_OPEN_GENI",
        state: "active",
        version: 1,
      }),
    ]);
  });

  test("embedded Slack bot setup has a workspace-owned atomic receipt and exact return", async () => {
    if (!available) throw new Error("PostgreSQL required");
    const workspace = await freshWorkspace();
    const identity = await ensureExternalIdentity(client.db, {
      accountId: workspace.accountId,
      externalId: "slack-product-user",
    });
    const token = randomBytes(24).toString("hex");
    await createOrganizationApiKey(client.db, {
      accountId: workspace.accountId,
      name: "Slack embedding",
      prefix: "test",
      keyHash: createHash("sha256").update(token).digest("hex"),
      permissions: [
        "workspace:read",
        "connections:read",
        "connections:write",
        "capabilities:manage",
      ],
    });
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-opengeni-external-actor": encodeURIComponent(
        JSON.stringify({ mode: "external", identity: { externalId: identity.externalId } }),
      ),
    };
    const slack = fakeSlack();
    const server = app(slack.fetch, { ...settings, integrationsEnabled: true });
    const base = `/v1/workspaces/${identity.personalWorkspaceId}/connect/attempts`;
    const returnUrl = "https://HOST.example:443/finish?x=%2f#Slack";
    const begin = await server.request(base, {
      method: "POST",
      headers,
      body: JSON.stringify({
        providerId: "slack-bot",
        ownership: "workspace",
        returnUrl,
        idempotencyKey: randomUUID(),
      }),
    });
    expect(begin.status).toBe(200);
    const attempt = await begin.json();
    const authorization = new URL(attempt.nextAction.url);
    expect(authorization.searchParams.has("user_scope")).toBe(false);
    const callback = () =>
      server.request(
        `/v1/integrations/slack/callback?${new URLSearchParams({ code: "fixture-code", state: authorization.searchParams.get("state")! })}`,
      );
    expect((await callback()).headers.get("location")).toBe(returnUrl);
    expect(await (await server.request(`${base}/${attempt.id}`, { headers })).json()).toMatchObject(
      {
        state: "complete",
        completionRequirement: "connection",
        account: { ownership: "workspace", providerId: "slack-bot" },
      },
    );
    const calls = slack.calls.length;
    expect((await callback()).headers.get("location")).toBe(returnUrl);
    expect(slack.calls.length).toBe(calls);
  });

  test("validates and binds a shared bot without exposing its credential", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const { response, body } = await connectBot(workspace, slack.fetch);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("slack=connected");
    expect(JSON.stringify(body)).not.toContain(fixtureBotToken());

    const connection = await getConnectionMetadata(
      client.db,
      workspace.workspaceId,
      body.connection.id,
      "subject-b",
    );
    expect(connection).toMatchObject({
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      subjectId: null,
      providerDomain: "slack.com",
      kind: "app_install",
      status: "active",
      verifiedInstallVersion: 1,
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES].sort(),
      metadata: {
        credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
        slackTeamId: "T_OPEN_GENI",
        botDisplayName: "Opengeni",
      },
    });
    expect(connection?.verifiedInstallAt).not.toBeNull();
    const credential = await loadConnectionCredentialForBroker(client.db, settings, {
      workspaceId: workspace.workspaceId,
      connectionId: body.connection.id,
      providerDomain: "slack.com",
    });
    if (!credential) throw new Error("expected stored Slack bot credential fixture");
    const credentialHeaders = (credential.credential as { headers?: Record<string, unknown> })
      .headers;
    expect(typeof credentialHeaders?.[["author", "ization"].join("")]).toBe("string");

    const [audit] = await shared!.admin<Array<{ metadata: Record<string, unknown> }>>`
      select metadata from audit_events
      where workspace_id = ${workspace.workspaceId}
        and target_id = ${body.connection.id}
        and action = 'slack_bot.connected'`;
    expect(audit?.metadata).toMatchObject({
      credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
      connectionId: body.connection.id,
      slackTeamId: "T_OPEN_GENI",
      bindingVersion: 1,
      outcome: "succeeded",
    });
    expect(JSON.stringify(audit)).not.toContain(fixtureBotToken());

    const bindingsResponse = await app(slack.fetch).request(
      `/v1/workspaces/${workspace.workspaceId}/connections/slack-bot/bindings`,
      {
        headers: {
          authorization: await bearer(workspace, "subject-a", ["connections:read"]),
        },
      },
    );
    expect(bindingsResponse.status).toBe(200);
    const bindingsBody = (await bindingsResponse.json()) as {
      bindings: Array<Record<string, unknown>>;
    };
    expect(bindingsBody.bindings).toEqual([
      expect.objectContaining({
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        connectionId: body.connection.id,
        slackTeamId: "T_OPEN_GENI",
        slackTeamName: "Opengeni Test Workspace",
        botId: "B_OPEN_GENI",
        botUserId: "U_OPEN_GENI",
        botDisplayName: "Opengeni",
        state: "active",
        version: 1,
      }),
    ]);
    expect(JSON.stringify(bindingsBody)).not.toContain(fixtureBotToken());

    const other = await freshWorkspace();
    const crossTenant = await app(slack.fetch).request(
      `/v1/workspaces/${other.workspaceId}/connections/slack-bot/install`,
      {
        method: "POST",
        headers: {
          authorization: await bearer(other, "subject-a", [
            "connections:write",
            "capabilities:manage",
          ]),
          "content-type": "application/json",
        },
        body: JSON.stringify({ connectionId: body.connection.id }),
      },
    );
    expect(crossTenant.status).toBe(404);
  });

  test("reinstalls only the immutable Slack workspace and bot principal", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const originalSlack = fakeSlack();
    const connected = await connectBot(workspace, originalSlack.fetch);
    expect(connected.response.status).toBe(302);
    expect(connected.response.headers.get("location")).toContain("slack=connected");

    const reinstalled = await connectBot(
      workspace,
      fakeSlack().fetch,
      connected.body.connection.id,
    );
    expect(reinstalled.response.status).toBe(302);
    expect(reinstalled.response.headers.get("location")).toContain("slack=connected");
    const current = await getConnectionMetadata(
      client.db,
      workspace.workspaceId,
      connected.body.connection.id,
      null,
    );
    expect(current).toMatchObject({
      version: 2,
      verifiedInstallVersion: 2,
      metadata: { botId: "B_OPEN_GENI", botUserId: "U_OPEN_GENI" },
    });

    const substituted = await connectBot(
      workspace,
      fakeSlack({ botId: "B_DIFFERENT", botUserId: "U_DIFFERENT" }).fetch,
      connected.body.connection.id,
    );
    expect(substituted.response.status).toBe(302);
    expect(substituted.response.headers.get("location")).toContain("slack=error");
    expect(substituted.response.headers.get("location")).toContain("reason=http_409");
    expect(JSON.stringify(substituted.body)).not.toContain(fixtureBotToken());
    const unchanged = await getConnectionMetadata(
      client.db,
      workspace.workspaceId,
      connected.body.connection.id,
      null,
    );
    expect(unchanged).toMatchObject({
      version: 2,
      verifiedInstallVersion: 2,
      metadata: { botId: "B_OPEN_GENI", botUserId: "U_OPEN_GENI" },
    });

    const wrongTeam = await connectBot(
      workspace,
      fakeSlack({ teamId: "T_DIFFERENT" }).fetch,
      connected.body.connection.id,
    );
    expect(wrongTeam.response.headers.get("location")).toContain("reason=http_409");
    expect(
      await getConnectionMetadata(
        client.db,
        workspace.workspaceId,
        connected.body.connection.id,
        null,
      ),
    ).toMatchObject({ version: 2, metadata: { slackTeamId: "T_OPEN_GENI" } });
    const principalFailures = await callbackFailureAudits(workspace.workspaceId);
    expect(principalFailures).toHaveLength(2);
    expect(principalFailures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subjectId: "subject-a",
          metadata: {
            outcome: "failed",
            installMode: "reinstall",
            stage: "principal_validation",
            reason: "principal_mismatch",
          },
        }),
      ]),
    );

    const separate = await connectBot(
      workspace,
      fakeSlack({ botId: "B_DIFFERENT", botUserId: "U_DIFFERENT" }).fetch,
    );
    expect(separate.response.status).toBe(302);
    expect(separate.response.headers.get("location")).toContain("slack=error");
    expect(separate.response.headers.get("location")).toContain("reason=http_409");
    const botConnections = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, "subject-a")
    ).filter(
      (candidate) => candidate.metadata.credentialRole === OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
    );
    expect(botConnections).toHaveLength(1);
  });

  test("rejects cross-workspace team conflicts and keeps the original route", async () => {
    if (!available) return;
    const first = await freshWorkspace();
    const second = await freshWorkspace();
    const slack = fakeSlack({ teamId: `T_CONFLICT_${crypto.randomUUID().slice(0, 8)}` });
    const connected = await connectBot(first, slack.fetch);
    expect(connected.response.headers.get("location")).toContain("slack=connected");

    const conflict = await connectBot(second, slack.fetch);
    expect(conflict.response.headers.get("location")).toContain("slack=error");
    expect(conflict.response.headers.get("location")).toContain("reason=http_409");
    expect(
      (await listConnectionsMetadata(client.db, second.workspaceId, "subject-a")).filter(
        (candidate) => candidate.metadata.credentialRole === OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
      ),
    ).toHaveLength(0);
    expect(await listSlackInstallationBindings(client.db, first)).toEqual([
      expect.objectContaining({ connectionId: connected.body.connection.id, state: "active" }),
    ]);
    expect(await listSlackInstallationBindings(client.db, second)).toEqual([]);
  });

  test("concurrent exact-principal callbacks converge on one connection id", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack({ teamId: `T_CONVERGE_${crypto.randomUUID().slice(0, 8)}` });
    const first = await startBotInstall(workspace, slack.fetch);
    const second = await startBotInstall(workspace, slack.fetch);
    if (!first.state || !second.state) throw new Error("expected concurrent callback states");

    const [firstResult, secondResult] = await Promise.all([
      completeBotInstall(slack.fetch, first.state),
      completeBotInstall(slack.fetch, second.state),
    ]);
    expect(firstResult.headers.get("location")).toContain("slack=connected");
    expect(secondResult.headers.get("location")).toContain("slack=connected");
    const connections = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, "subject-a")
    ).filter(
      (candidate) => candidate.metadata.credentialRole === OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
    );
    expect(connections).toHaveLength(1);
    expect(connections[0]).toMatchObject({ version: 2, verifiedInstallVersion: 2 });
    expect(await listSlackInstallationBindings(client.db, workspace)).toEqual([
      expect.objectContaining({
        connectionId: connections[0]!.id,
        state: "active",
        version: 2,
      }),
    ]);
  });

  test("rejects wrong identity, missing or forbidden scopes, and generic role fabrication", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const cases = [
      {
        slack: fakeSlack({ installedAppId: "A_DIFFERENT_APP" }),
        reason: "identity_mismatch",
      },
      {
        slack: fakeSlack({
          scopes: OPENGENI_SLACK_BOT_REQUIRED_SCOPES.filter((scope) => scope !== "im:write"),
        }),
        reason: "scope_mismatch",
      },
      {
        slack: fakeSlack({
          scopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES, "channels:join"],
        }),
        reason: "scope_mismatch",
      },
    ] as const;
    for (const fixture of cases) {
      const result = await connectBot(workspace, fixture.slack.fetch);
      expect(result.response.status).toBe(302);
      expect(result.response.headers.get("location")).toContain("slack=error");
      expect(JSON.stringify(result.body)).not.toContain(fixtureBotToken());
    }
    const verificationFailures = await callbackFailureAudits(workspace.workspaceId);
    expect(verificationFailures).toHaveLength(cases.length);
    expect(
      verificationFailures.every(
        (audit) =>
          audit.subjectId === "subject-a" &&
          audit.metadata.outcome === "failed" &&
          audit.metadata.installMode === "connect" &&
          audit.metadata.stage === "credential_verification",
      ),
    ).toBe(true);
    expect(verificationFailures.map((audit) => audit.metadata.reason).sort()).toEqual(
      cases.map((fixture) => fixture.reason).sort(),
    );

    const fabricated = await app(fakeSlack().fetch).request(
      `/v1/workspaces/${workspace.workspaceId}/connections`,
      {
        method: "POST",
        headers: {
          authorization: await bearer(workspace, "subject-a", ["connections:write"]),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          providerDomain: "slack.com",
          kind: "app_install",
          credential: { headers: { test: "value" } },
          metadata: { credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE },
        }),
      },
    );
    expect(fabricated.status).toBe(422);

    // Simulate a publication-base pod that can still create the same caller-
    // writable row/JSON shape. The schema-owned marker remains null, so new
    // readers must not reinterpret it as a verified bot installation.
    const legacyFabricated = await createConnection(client.db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      subjectId: null,
      providerDomain: "slack.com",
      kind: "app_install",
      credentialEncrypted: "legacy-caller-controlled-ciphertext",
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES],
      metadata: {
        credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
        credentialLabel: OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
        slackTeamId: "T_OPEN_GENI",
        slackTeamName: "Opengeni Test Workspace",
        botUserId: "U_OPEN_GENI",
        botId: "B_OPEN_GENI",
        botDisplayName: "Opengeni",
        verifiedAt: new Date().toISOString(),
      },
    });
    expect(legacyFabricated.verifiedInstallAt).toBeNull();
    await expect(
      resolveSlackBotConnectionForTool({
        db: client.db,
        grant: {
          ...workspace,
          subjectId: "subject-a",
          permissions: ["connections:read"],
          metadata: {},
        },
        sessionId: null,
        requestedConnectionId: legacyFabricated.id,
      }),
    ).rejects.toThrow("Opengeni Slack bot connection");
  });

  test("accepts only explicitly safe additional Slack scopes", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const result = await connectBot(
      workspace,
      fakeSlack({
        scopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES, ...OPENGENI_SLACK_BOT_SAFE_OPTIONAL_SCOPES],
      }).fetch,
    );
    expect(result.response.status).toBe(302);
    expect(result.response.headers.get("location")).toContain("slack=connected");
    expect(result.body.connection.grantedScopes).toEqual(
      expect.arrayContaining([...OPENGENI_SLACK_BOT_SAFE_OPTIONAL_SCOPES]),
    );
  });

  test("rejects post-cutover duplicate installations and preserves the canonical route", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const connected = await connectBot(workspace, fakeSlack().fetch);
    const original = await getConnectionMetadata(
      client.db,
      workspace.workspaceId,
      connected.body.connection.id,
      null,
    );
    if (!original) throw new Error("expected connected Slack bot fixture");
    let duplicateError: unknown;
    try {
      await createConnection(client.db, {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: null,
        providerDomain: "slack.com",
        kind: "app_install",
        credentialEncrypted: "post-cutover-duplicate-fixture",
        grantedScopes: [...original.grantedScopes],
        verifiedInstallAt: new Date(original.verifiedInstallAt!),
        verifiedInstallVersion: 1,
        metadata: { ...original.metadata },
        createdBySubjectId: "subject-a",
      });
    } catch (error) {
      duplicateError = error;
    }
    expect(
      String((duplicateError as { cause?: { message?: string } } | undefined)?.cause?.message),
    ).toContain("OPENGENI_SLACK_BINDING_CONFLICT");
    expect(
      await resolveSlackBotConnectionForTool({
        db: client.db,
        grant: {
          ...workspace,
          subjectId: "subject-a",
          permissions: ["connections:read"],
          metadata: {},
        },
        sessionId: null,
      }),
    ).toMatchObject({ connection: { id: original.id } });

    const otherWorkspace = await freshWorkspace();
    await expect(
      createConnection(client.db, {
        accountId: otherWorkspace.accountId,
        workspaceId: otherWorkspace.workspaceId,
        subjectId: null,
        providerDomain: "slack.com",
        kind: "app_install",
        credentialEncrypted: "cross-tenant-duplicate-fixture",
        grantedScopes: [...original.grantedScopes],
        verifiedInstallAt: new Date(original.verifiedInstallAt!),
        verifiedInstallVersion: 1,
        metadata: { ...original.metadata },
        createdBySubjectId: "subject-a",
      }),
    ).rejects.toThrow();
    await expect(
      createConnection(client.db, {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: null,
        providerDomain: "slack.com",
        kind: "app_install",
        credentialEncrypted: "different-principal-fixture",
        grantedScopes: [...original.grantedScopes],
        verifiedInstallAt: new Date(original.verifiedInstallAt!),
        verifiedInstallVersion: 1,
        metadata: { ...original.metadata, botId: "B_OTHER", botUserId: "U_OTHER" },
        createdBySubjectId: "subject-a",
      }),
    ).rejects.toThrow();
    expect(await listSlackInstallationBindings(client.db, workspace)).toEqual([
      expect.objectContaining({ connectionId: original.id, state: "active" }),
    ]);
  });

  test("revalidates callback membership before consuming state and rejects replay", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const start = await app(slack.fetch).request(
      `/v1/workspaces/${workspace.workspaceId}/connections/slack-bot/install`,
      {
        method: "POST",
        headers: {
          authorization: await bearer(workspace, "subject-a", [
            "connections:write",
            "capabilities:manage",
          ]),
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      },
    );
    expect(start.status).toBe(200);
    const authorizationUrl = new URL(
      ((await start.json()) as { authorizationUrl: string }).authorizationUrl,
    );
    const state = authorizationUrl.searchParams.get("state");
    if (!state) throw new Error("expected Slack installation state fixture");

    await shared!.admin`
      delete from workspace_memberships
      where workspace_id = ${workspace.workspaceId} and subject_id = 'subject-a'`;
    const denied = await app(slack.fetch).request(
      `/v1/integrations/slack/callback?code=fixture-code&state=${encodeURIComponent(state)}`,
    );
    expect(denied.status).toBe(302);
    expect(denied.headers.get("location")).toContain("slack=error");
    expect(denied.headers.get("location")).toContain("reason=http_403");
    expect(
      (await listConnectionsMetadata(client.db, workspace.workspaceId, "subject-b")).filter(
        (candidate) => candidate.metadata.credentialRole === OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
      ),
    ).toHaveLength(0);
    expect(await callbackFailureAudits(workspace.workspaceId)).toEqual([
      expect.objectContaining({
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: "subject-a",
        metadata: {
          outcome: "failed",
          installMode: "connect",
          stage: "permission_check",
          reason: "permission_lost",
        },
      }),
    ]);

    await shared!.admin`
      insert into workspace_memberships (
        account_id, workspace_id, subject_id, subject_label, role, permissions
      ) values (
        ${workspace.accountId}, ${workspace.workspaceId}, 'subject-a', 'subject-a', 'member',
        ${shared!.admin.json(["connections:read", "connections:write", "capabilities:manage"])}
      )`;
    const connected = await app(slack.fetch).request(
      `/v1/integrations/slack/callback?code=fixture-code&state=${encodeURIComponent(state)}`,
    );
    expect(connected.status).toBe(302);
    expect(connected.headers.get("location")).toContain("slack=connected");

    const replay = await app(slack.fetch).request(
      `/v1/integrations/slack/callback?code=fixture-code&state=${encodeURIComponent(state)}`,
    );
    expect(replay.status).toBe(302);
    expect(replay.headers.get("location")).toContain("slack=error");
    expect(replay.headers.get("location")).toContain("reason=http_400");
    expect(await callbackFailureAudits(workspace.workspaceId)).toHaveLength(1);
  });

  test("records sanitized provider, exchange, and verification callback failures", async () => {
    if (!available) return;

    const deniedWorkspace = await freshWorkspace();
    const deniedSlack = fakeSlack();
    const deniedStart = await startBotInstall(deniedWorkspace, deniedSlack.fetch);
    if (!deniedStart.state) throw new Error("expected denied callback state");
    const denied = await completeBotInstall(
      deniedSlack.fetch,
      deniedStart.state,
      "error=access_denied",
    );
    expect(denied.status).toBe(302);
    expect(denied.headers.get("location")).toContain("reason=provider_denied");
    expect(denied.headers.get("location")).not.toContain("access_denied");
    expect(await callbackFailureAudits(deniedWorkspace.workspaceId)).toEqual([
      expect.objectContaining({
        accountId: deniedWorkspace.accountId,
        workspaceId: deniedWorkspace.workspaceId,
        subjectId: "subject-a",
        targetId: expect.stringMatching(/^[a-f0-9]{64}$/),
        metadata: {
          outcome: "failed",
          installMode: "connect",
          stage: "provider_denial",
          reason: "provider_denied",
        },
      }),
    ]);

    const exchangeWorkspace = await freshWorkspace();
    const exchangeSlack = fakeSlack();
    const exchangeFailure = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (url.pathname.endsWith("/oauth.v2.access")) {
        return Response.json({
          ok: false,
          error: "fixture_provider_exchange_payload",
        });
      }
      return await exchangeSlack.fetch(input, init);
    }) as typeof globalThis.fetch;
    const exchangeStart = await startBotInstall(exchangeWorkspace, exchangeFailure);
    if (!exchangeStart.state) throw new Error("expected exchange callback state");
    const exchange = await completeBotInstall(exchangeFailure, exchangeStart.state);
    expect(exchange.headers.get("location")).toContain("slack=error");
    const exchangeAudits = await callbackFailureAudits(exchangeWorkspace.workspaceId);
    expect(exchangeAudits).toEqual([
      expect.objectContaining({
        subjectId: "subject-a",
        metadata: {
          outcome: "failed",
          installMode: "connect",
          stage: "code_exchange",
          reason: "exchange_failed",
        },
      }),
    ]);
    expect(JSON.stringify(exchangeAudits)).not.toContain("fixture_provider_exchange_payload");

    const verificationWorkspace = await freshWorkspace();
    const verificationSlack = fakeSlack();
    const verificationFailure = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (url.pathname.endsWith("/auth.test")) throw new Error("fixture verification transport");
      return await verificationSlack.fetch(input, init);
    }) as typeof globalThis.fetch;
    const verificationStart = await startBotInstall(verificationWorkspace, verificationFailure);
    if (!verificationStart.state) throw new Error("expected verification callback state");
    const verification = await completeBotInstall(verificationFailure, verificationStart.state);
    expect(verification.headers.get("location")).toContain("slack=error");
    const verificationAudits = await callbackFailureAudits(verificationWorkspace.workspaceId);
    expect(verificationAudits).toEqual([
      expect.objectContaining({
        subjectId: "subject-a",
        metadata: {
          outcome: "failed",
          installMode: "connect",
          stage: "credential_verification",
          reason: "credential_verification_failed",
        },
      }),
    ]);
    expect(JSON.stringify(verificationAudits)).not.toContain("fixture verification transport");

    const persistenceWorkspace = await freshWorkspace();
    const persistenceSlack = fakeSlack();
    const persistenceStart = await startBotInstall(persistenceWorkspace, persistenceSlack.fetch);
    if (!persistenceStart.state) throw new Error("expected persistence callback state");
    const persistence = await withFailingConnectionInsert(
      persistenceWorkspace.workspaceId,
      async () => await completeBotInstall(persistenceSlack.fetch, persistenceStart.state!),
    );
    expect(persistence.headers.get("location")).toContain("reason=installation_failed");
    expect(await callbackFailureAudits(persistenceWorkspace.workspaceId)).toEqual([
      expect.objectContaining({
        subjectId: "subject-a",
        metadata: {
          outcome: "failed",
          installMode: "connect",
          stage: "persistence",
          reason: "persistence_failed",
        },
      }),
    ]);
    expect(
      (
        await listConnectionsMetadata(client.db, persistenceWorkspace.workspaceId, "subject-a")
      ).filter(
        (candidate) => candidate.metadata.credentialRole === OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
      ),
    ).toHaveLength(0);
  });

  test("rolls back a new connection when its success audit fails and records one failure", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const start = await startBotInstall(workspace, slack.fetch);
    if (!start.state) throw new Error("expected connect callback state");

    const failed = await withFailingLifecycleAudit(
      workspace.workspaceId,
      "slack_bot.connected",
      async () => await completeBotInstall(slack.fetch, start.state!),
    );
    expect(failed.status).toBe(302);
    expect(failed.headers.get("location")).toContain("reason=installation_failed");
    expect(
      (await listConnectionsMetadata(client.db, workspace.workspaceId, "subject-a")).filter(
        (candidate) => candidate.metadata.credentialRole === OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
      ),
    ).toHaveLength(0);
    const failures = await callbackFailureAudits(workspace.workspaceId);
    expect(failures).toEqual([
      expect.objectContaining({
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: "subject-a",
        targetId: expect.stringMatching(/^[a-f0-9]{64}$/),
        metadata: {
          outcome: "failed",
          installMode: "connect",
          stage: "persistence",
          reason: "success_audit_failed",
        },
      }),
    ]);
    const serialized = JSON.stringify(failures);
    expect(serialized).not.toContain(start.state);
    expect(serialized).not.toContain("fixture-code");
    expect(serialized).not.toContain(fixtureBotToken());

    const replay = await completeBotInstall(slack.fetch, start.state);
    expect(replay.headers.get("location")).toContain("reason=http_400");
    expect(await callbackFailureAudits(workspace.workspaceId)).toHaveLength(1);
  });

  test("rolls back reinstall when its success audit fails and recovers with fresh state", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const connected = await connectBot(workspace, slack.fetch);
    const before = await getConnectionMetadata(
      client.db,
      workspace.workspaceId,
      connected.body.connection.id,
      "subject-a",
    );
    expect(before).toMatchObject({ version: 1, status: "active" });
    const start = await startBotInstall(workspace, slack.fetch, connected.body.connection.id);
    if (!start.state) throw new Error("expected reinstall callback state");

    const failed = await withFailingLifecycleAudit(
      workspace.workspaceId,
      "slack_bot.reinstalled",
      async () => await completeBotInstall(slack.fetch, start.state!),
    );
    expect(failed.headers.get("location")).toContain("reason=installation_failed");
    expect(
      await getConnectionMetadata(
        client.db,
        workspace.workspaceId,
        connected.body.connection.id,
        "subject-a",
      ),
    ).toMatchObject({
      version: before!.version,
      verifiedInstallVersion: before!.verifiedInstallVersion,
      status: "active",
      metadata: {
        slackTeamId: before!.metadata.slackTeamId,
        botId: before!.metadata.botId,
        botUserId: before!.metadata.botUserId,
      },
    });
    expect(await callbackFailureAudits(workspace.workspaceId)).toEqual([
      expect.objectContaining({
        subjectId: "subject-a",
        metadata: {
          outcome: "failed",
          installMode: "reinstall",
          stage: "persistence",
          reason: "success_audit_failed",
        },
      }),
    ]);

    const recovered = await connectBot(workspace, slack.fetch, connected.body.connection.id);
    expect(recovered.response.headers.get("location")).toContain("slack=connected");
    expect(
      await getConnectionMetadata(
        client.db,
        workspace.workspaceId,
        connected.body.connection.id,
        "subject-a",
      ),
    ).toMatchObject({
      version: before!.version + 1,
      verifiedInstallVersion: before!.version + 1,
    });
  });

  test("rolls back disconnect when its success audit fails and remains usable", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const connected = await connectBot(workspace, slack.fetch);
    const before = await getConnectionMetadata(
      client.db,
      workspace.workspaceId,
      connected.body.connection.id,
      "subject-a",
    );
    const disconnect = async () =>
      await app(slack.fetch).request(
        `/v1/workspaces/${workspace.workspaceId}/connections/${connected.body.connection.id}`,
        {
          method: "DELETE",
          headers: {
            authorization: await bearer(workspace, "subject-a", [
              "connections:write",
              "capabilities:manage",
            ]),
          },
        },
      );

    const failed = await withFailingLifecycleAudit(
      workspace.workspaceId,
      "slack_bot.disconnected",
      disconnect,
    );
    expect(failed.status).toBe(500);
    expect(
      await getConnectionMetadata(
        client.db,
        workspace.workspaceId,
        connected.body.connection.id,
        "subject-a",
      ),
    ).toMatchObject({
      status: "active",
      version: before!.version,
      verifiedInstallVersion: before!.verifiedInstallVersion,
    });
    const [falseSuccess] = await shared!.admin<Array<{ count: number }>>`
      select count(*)::int as count from audit_events
      where workspace_id = ${workspace.workspaceId}
        and target_id = ${connected.body.connection.id}
        and action = 'slack_bot.disconnected'`;
    expect(falseSuccess?.count).toBe(0);
    const resolved = await resolveSlackBotConnectionForTool({
      db: client.db,
      grant: {
        ...workspace,
        subjectId: "subject-a",
        permissions: ["connections:read"],
        metadata: {},
      },
      sessionId: null,
      requestedConnectionId: connected.body.connection.id,
    });
    expect(
      await createOpenGeniSlackBotClient(
        { db: client.db, settings, slackFetch: slack.fetch },
        resolved,
      ).listChannels(),
    ).toMatchObject({ channels: expect.any(Array) });

    const recovered = await disconnect();
    expect(recovered.status).toBe(200);
    expect(
      await getConnectionMetadata(
        client.db,
        workspace.workspaceId,
        connected.body.connection.id,
        "subject-a",
      ),
    ).toMatchObject({ status: "revoked", version: before!.version + 1 });
  });

  test("keeps callback failure idempotency scoped to its tenant and first subject", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const other = await freshWorkspace();
    const callbackDigest = "a".repeat(64);
    const failure = {
      callbackDigest,
      installMode: "connect" as const,
      stage: "provider_denial" as const,
      reason: "provider_denied" as const,
    };
    expect(
      await recordSlackBotInstallCallbackFailure(client.db, {
        ...workspace,
        subjectId: "subject-a",
        ...failure,
      }),
    ).toBe(true);
    expect(
      await recordSlackBotInstallCallbackFailure(client.db, {
        ...workspace,
        subjectId: "subject-b",
        ...failure,
      }),
    ).toBe(false);
    expect(await callbackFailureAudits(workspace.workspaceId)).toEqual([
      expect.objectContaining({
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: "subject-a",
        targetId: callbackDigest,
      }),
    ]);
    expect(
      await recordSlackBotInstallCallbackFailure(client.db, {
        ...other,
        subjectId: "subject-b",
        ...failure,
      }),
    ).toBe(true);
    expect(await callbackFailureAudits(other.workspaceId)).toEqual([
      expect.objectContaining({
        accountId: other.accountId,
        workspaceId: other.workspaceId,
        subjectId: "subject-b",
        targetId: callbackDigest,
      }),
    ]);
    await expect(
      recordSlackBotInstallCallbackFailure(client.db, {
        accountId: other.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: "subject-a",
        ...failure,
      }),
    ).rejects.toThrow();
    expect(await callbackFailureAudits(workspace.workspaceId)).toHaveLength(1);
  });

  test("marks only exact Slack credential rejection codes as needing reauth", async () => {
    if (!available) return;
    const rejectedCodes = [
      "account_inactive",
      "invalid_auth",
      "not_authed",
      "token_expired",
      "token_revoked",
    ];
    for (const code of rejectedCodes) {
      const workspace = await freshWorkspace();
      const slack = fakeSlack({ teamId: `T_REJECT_${code.toUpperCase()}` });
      const connected = await connectBot(workspace, slack.fetch);
      const resolved = await resolveSlackBotConnectionForTool({
        db: client.db,
        grant: {
          ...workspace,
          subjectId: "subject-a",
          permissions: ["connections:read"],
          metadata: {},
        },
        sessionId: null,
        requestedConnectionId: connected.body.connection.id,
      });
      const failingFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        if (url.pathname.endsWith("/conversations.list")) {
          return Response.json({ ok: false, error: code });
        }
        return await slack.fetch(input, init);
      }) as typeof globalThis.fetch;
      const bot = createOpenGeniSlackBotClient(
        { db: client.db, settings, slackFetch: failingFetch },
        resolved,
      );
      await expect(bot.listChannels()).rejects.toThrow(code);
      expect(
        await getConnectionMetadata(
          client.db,
          workspace.workspaceId,
          connected.body.connection.id,
          "subject-a",
        ),
      ).toMatchObject({ status: "needs_reauth", lastError: code });
    }
  });

  test("does not poison credentials for transport, HTTP, channel, or permission failures", async () => {
    if (!available) return;
    const cases: Array<
      { kind: "provider"; code: string } | { kind: "http"; status: number } | { kind: "transport" }
    > = [
      { kind: "provider", code: "not_in_channel" },
      { kind: "provider", code: "missing_scope" },
      { kind: "provider", code: "channel_not_found" },
      { kind: "http", status: 500 },
      { kind: "transport" },
    ];
    for (const [index, failure] of cases.entries()) {
      const workspace = await freshWorkspace();
      const slack = fakeSlack({ teamId: `T_NON_CREDENTIAL_${index}` });
      const connected = await connectBot(workspace, slack.fetch);
      const resolved = await resolveSlackBotConnectionForTool({
        db: client.db,
        grant: {
          ...workspace,
          subjectId: "subject-a",
          permissions: ["connections:read"],
          metadata: {},
        },
        sessionId: null,
        requestedConnectionId: connected.body.connection.id,
      });
      const failingFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        if (!url.pathname.endsWith("/conversations.list")) return await slack.fetch(input, init);
        if (failure.kind === "transport") throw new Error("fixture transport failure");
        if (failure.kind === "http") {
          return Response.json({ ok: false }, { status: failure.status });
        }
        return Response.json({ ok: false, error: failure.code });
      }) as typeof globalThis.fetch;
      const bot = createOpenGeniSlackBotClient(
        { db: client.db, settings, slackFetch: failingFetch },
        resolved,
      );
      await expect(bot.listChannels()).rejects.toThrow();
      expect(
        await getConnectionMetadata(
          client.db,
          workspace.workspaceId,
          connected.body.connection.id,
          "subject-a",
        ),
      ).toMatchObject({ status: "active", lastError: null });
    }
  });

  test("invalidates verified eligibility when a rolling legacy writer replaces protected fields", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const connected = await connectBot(workspace, fakeSlack().fetch);
    const before = await getConnectionMetadata(
      client.db,
      workspace.workspaceId,
      connected.body.connection.id,
      null,
    );
    expect(before?.verifiedInstallVersion).toBe(1);
    const legacyUpdated = await updateConnection(client.db, {
      workspaceId: workspace.workspaceId,
      connectionId: connected.body.connection.id,
      visibleToSubjectId: null,
      credentialEncrypted: "rolling-old-writer-replacement",
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES],
      metadata: before!.metadata,
      updatedBySubjectId: "subject-a",
    });
    expect(legacyUpdated).toMatchObject({
      version: 2,
      verifiedInstallAt: null,
      verifiedInstallVersion: null,
    });
    await expect(
      resolveSlackBotConnectionForTool({
        db: client.db,
        grant: {
          ...workspace,
          subjectId: "subject-a",
          permissions: ["connections:read"],
          metadata: {},
        },
        sessionId: null,
        requestedConnectionId: connected.body.connection.id,
      }),
    ).rejects.toThrow("Opengeni Slack bot connection");
  });

  test("uploads bytes without bot headers and completes in the exact task thread", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const uploadUrl = "https://files.slack.com/upload/v1/fixture-upload";
    const providerCalls: { method: string; params?: URLSearchParams }[] = [];
    const fetchUpload = (async (request: string | URL | Request, init?: RequestInit) => {
      const url = new URL(request instanceof Request ? request.url : request.toString());
      if (url.toString() === uploadUrl) {
        providerCalls.push({ method: "bytes" });
        expect(init?.method).toBe("POST");
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        expect(init?.redirect).toBe("error");
        expect([...new Uint8Array(init?.body as Buffer)]).toEqual([...fixturePng()]);
        return new Response("OK", { status: 200 });
      }
      if (url.pathname === "/api/files.getUploadURLExternal") {
        const params = new URLSearchParams(init?.body as string);
        providerCalls.push({ method: "allocate", params });
        return Response.json({ ok: true, file_id: "FUPLOAD1", upload_url: uploadUrl });
      }
      if (url.pathname === "/api/files.completeUploadExternal") {
        const params = new URLSearchParams(init?.body as string);
        providerCalls.push({ method: "complete", params });
        return Response.json({ ok: true, files: [{ id: "FUPLOAD1" }] });
      }
      return slack.fetch(request, init);
    }) as typeof globalThis.fetch;
    let authorizations = 0;
    const { bot } = await connectedTestBot(workspace, fetchUpload, async () => {
      authorizations += 1;
      return true;
    });
    const before = slack.calls.length;
    const allocated = await bot.allocateFileUpload({
      channelId: "C_MEMBER",
      filename: "preview.png",
      sizeBytes: fixturePng().byteLength,
    });
    await bot.transferFileUpload({
      channelId: "C_MEMBER",
      uploadUrl: allocated.uploadUrl,
      bytes: fixturePng(),
    });
    await bot.completeFileUpload({
      channelId: "C_MEMBER",
      threadTimestamp: "1700000000.123456",
      fileId: allocated.fileId,
      title: "preview.png",
      beforeSend: async () => {
        providerCalls.push({ method: "checkpoint" });
      },
    });
    expect(providerCalls.map((call) => call.method)).toEqual([
      "allocate",
      "bytes",
      "checkpoint",
      "complete",
    ]);
    expect(providerCalls[0]!.params?.get("filename")).toBe("preview.png");
    expect(providerCalls[0]!.params?.get("length")).toBe(String(fixturePng().byteLength));
    expect(providerCalls[3]!.params?.get("channel_id")).toBe("C_MEMBER");
    expect(providerCalls[3]!.params?.get("thread_ts")).toBe("1700000000.123456");
    expect(JSON.parse(providerCalls[3]!.params!.get("files")!)).toEqual([
      { id: "FUPLOAD1", title: "preview.png" },
    ]);
    // API calls recheck before quota reservation and again immediately before
    // dispatch. The temporary token-free upload endpoint has only the final check.
    const apiCalls = slack.calls.length - before + 2;
    expect(authorizations).toBe(2 * apiCalls + 1);
  });

  test("an upload refused before Slack is asked to post it can be sent later", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const uploadUrl = "https://files.slack.com/upload/v1/fixture-upload";
    let channelShared = false;
    let authorized = true;
    let interrupted = false;
    let posts = 0;
    const { bot } = await connectedTestBot(
      workspace,
      (async (request: string | URL | Request, init?: RequestInit) => {
        const url = new URL(request instanceof Request ? request.url : request.toString());
        if (url.toString() === uploadUrl) return new Response("OK", { status: 200 });
        if (url.pathname === "/api/files.getUploadURLExternal") {
          return Response.json({ ok: true, file_id: "FUPLOAD1", upload_url: uploadUrl });
        }
        if (url.pathname === "/api/files.completeUploadExternal") {
          posts += 1;
          if (interrupted) throw new Error("fixture transport failure");
          return Response.json({ ok: true, files: [{ id: "FUPLOAD1" }] });
        }
        if (url.pathname === "/api/files.info") {
          return Response.json({ ok: true, file: { id: "FUPLOAD1" } });
        }
        const response = await slack.fetch(request, init);
        if (!channelShared || url.pathname !== "/api/conversations.info") return response;
        const body = (await response.json()) as { channel: Record<string, unknown> };
        return Response.json({ ...body, channel: { ...body.channel, is_ext_shared: true } });
      }) as typeof globalThis.fetch,
      async () => authorized,
    );
    const state: SlackFileUploadState = { phase: "pending", slackFileId: null };
    const run = (onUploaded?: () => void) =>
      runSlackFileUpload({
        state: { ...state },
        provider: bot,
        checkpoint: async (update) => {
          expect(update.expectedPhase).toBe(state.phase);
          state.phase = update.phase;
          if (update.slackFileId) state.slackFileId = update.slackFileId;
          if (update.phase === "uploaded") onUploaded?.();
          return true;
        },
        channelId: "C_MEMBER",
        threadTimestamp: "1700000000.123456",
        filename: "preview.png",
        bytes: fixturePng(),
      });

    await expect(run(() => (channelShared = true))).rejects.toThrow("slack_connect_unsupported");
    expect({ ...state, posts }).toEqual({ phase: "uploaded", slackFileId: "FUPLOAD1", posts: 0 });

    channelShared = false;
    authorized = false;
    await expect(run()).rejects.toThrow("no longer authorized");
    expect({ phase: state.phase, posts }).toEqual({ phase: "uploaded", posts: 0 });

    authorized = true;
    expect(await run()).toEqual({ slackFileId: "FUPLOAD1", replayed: false });
    expect({ phase: state.phase, posts }).toEqual({ phase: "completed", posts: 1 });

    // Once Slack may have it, an unconfirmed upload is never sent again.
    state.phase = "uploaded";
    interrupted = true;
    await expect(run()).rejects.toThrow();
    interrupted = false;
    await expect(run()).rejects.toBeInstanceOf(SlackFileUploadOutcomeUnknownError);
    expect({ phase: state.phase, posts }).toEqual({ phase: "completing", posts: 2 });
  });

  test("refuses uploads from legacy bot grants before provider I/O", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack({ scopes: OPENGENI_SLACK_BOT_REQUIRED_SCOPES });
    const { bot } = await connectedTestBot(workspace, slack.fetch);
    const before = slack.calls.length;
    await expect(
      bot.allocateFileUpload({ channelId: "C_MEMBER", filename: "preview.png", sizeBytes: 1 }),
    ).rejects.toThrow("slack_bot_file_upload_scope_missing");
    expect(slack.calls).toHaveLength(before);
  });

  test("private file upload validates the exact live requester IM before allocation", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack({ dmUserId: "U_OWNER", extraMemberChannels: ["G_GROUP"] });
    const { bot } = await connectedTestBot(workspace, slack.fetch);
    const input = { filename: "private.png", sizeBytes: 1, privateRecipientSlackUserId: "U_OWNER" };
    await expect(bot.allocateFileUpload({ ...input, channelId: "G_GROUP" })).rejects.toThrow(
      "private_task_recipient_changed",
    );
    await expect(
      bot.allocateFileUpload({
        ...input,
        channelId: "D_OWNER",
        privateRecipientSlackUserId: "U_OTHER",
      }),
    ).rejects.toThrow("private_task_recipient_changed");
    expect(slack.calls.some((call) => call.method === "files.getUploadURLExternal")).toBe(false);
  });

  test("denies a revoked byte-transfer continuation before sending any bytes", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    let byteTransfers = 0;
    const fetchUpload = (async (request: string | URL | Request, init?: RequestInit) => {
      const url = new URL(request instanceof Request ? request.url : request.toString());
      if (url.hostname === "files.slack.com") {
        byteTransfers += 1;
        return new Response("OK", { status: 200 });
      }
      return slack.fetch(request, init);
    }) as typeof globalThis.fetch;
    let authorizations = 0;
    const { bot } = await connectedTestBot(workspace, fetchUpload, async () => {
      authorizations += 1;
      return authorizations < 2;
    });
    await expect(
      bot.transferFileUpload({
        channelId: "C_MEMBER",
        uploadUrl: new URL("https://files.slack.com/upload/v1/fixture-upload"),
        bytes: fixturePng(),
      }),
    ).rejects.toThrow("provider request is no longer authorized");
    expect(authorizations).toBe(2);
    expect(byteTransfers).toBe(0);
  });

  test("adapts files.list to bounded count/page pagination with opaque continuation", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack({
      fileListResponse: ({ count, page }) => {
        if (count === 200) {
          return {
            files: [{ id: "F_BOUNDED", title: "Bounded page" }],
            paging: { count, total: 1, page, pages: 1 },
          };
        }
        return {
          files: [{ id: page === 1 ? "F_PAGE_1" : "F_PAGE_2", title: `Page ${page}` }],
          paging: { count, total: 2, page, pages: 2 },
        };
      },
    });
    const connected = await connectBot(workspace, slack.fetch);
    const resolved = await resolveSlackBotConnectionForTool({
      db: client.db,
      grant: {
        ...workspace,
        subjectId: "subject-a",
        permissions: ["connections:read"],
        metadata: {},
      },
      sessionId: null,
      requestedConnectionId: connected.body.connection.id,
    });
    const bot = createOpenGeniSlackBotClient(
      { db: client.db, settings, slackFetch: slack.fetch },
      resolved,
    );

    const bounded = await bot.listFiles({ channelId: "C_MEMBER", limit: 999 });
    expect(bounded).toMatchObject({
      files: [{ id: "F_BOUNDED", title: "Bounded page" }],
      nextCursor: null,
    });

    const first = await bot.listFiles({ channelId: "C_MEMBER", limit: 1 });
    expect(first).toMatchObject({
      files: [{ id: "F_PAGE_1", title: "Page 1" }],
    });
    expect(first.nextCursor).toMatch(/^files-v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const second = await bot.listFiles({
      channelId: "C_MEMBER",
      cursor: first.nextCursor!,
    });
    expect(second).toMatchObject({
      files: [{ id: "F_PAGE_2", title: "Page 2" }],
      nextCursor: null,
    });
    expect(new Set([...first.files, ...second.files].map((file) => file.id)).size).toBe(2);

    const fileCalls = slack.calls.filter((call) => call.method === "files.list");
    expect(fileCalls).toMatchObject([
      {
        channel: "C_MEMBER",
        count: "200",
        page: "1",
        cursor: null,
        limit: null,
      },
      { channel: "C_MEMBER", count: "1", page: "1", cursor: null, limit: null },
      { channel: "C_MEMBER", count: "1", page: "2", cursor: null, limit: null },
    ]);

    await expect(
      bot.listFiles({
        channelId: "C_MEMBER",
        cursor: first.nextCursor!,
        limit: 2,
      }),
    ).rejects.toThrow("invalid_files_cursor");
    await expect(
      bot.listFiles({ channelId: "C_OTHER", cursor: first.nextCursor! }),
    ).rejects.toThrow("invalid_files_cursor");
    const replacement = first.nextCursor!.endsWith("A") ? "B" : "A";
    await expect(
      bot.listFiles({
        channelId: "C_MEMBER",
        cursor: `${first.nextCursor!.slice(0, -1)}${replacement}`,
      }),
    ).rejects.toThrow("invalid_files_cursor");
    expect(slack.calls.filter((call) => call.method === "files.list")).toHaveLength(3);
  });

  test("reauthorizes after quota reservation and denies a revoked continuation page", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack({
      fileListResponse: ({ count, page }) => ({
        files: [{ id: `F_PAGE_${page}` }],
        paging: { count, total: 2, page, pages: 2 },
      }),
    });
    let authorizations = 0;
    const { bot, connection } = await connectedTestBot(workspace, slack.fetch, async () => {
      authorizations += 1;
      return true;
    });
    const before = slack.calls.length;
    const first = await bot.listFiles({ channelId: "C_MEMBER", limit: 1 });
    // Both the pre-quota authority check and the final post-quota check are
    // required; revocation before either one prevents physical dispatch.
    expect(authorizations).toBe(2 * (slack.calls.length - before));
    expect(first.nextCursor).toBeString();
    const current = await getConnectionMetadata(
      client.db,
      workspace.workspaceId,
      connection.id,
      null,
    );
    if (!current) throw new Error("expected current Slack connection");
    expect(
      await setConnectionStatus(client.db, workspace.workspaceId, "revoked", null, {
        id: current.id,
        version: current.version,
        subjectId: null,
      }),
    ).toBe(true);
    const callCount = slack.calls.length;
    await expect(
      bot.listFiles({ channelId: "C_MEMBER", cursor: first.nextCursor! }),
    ).rejects.toThrow(/reinstalled|authority changed/);
    expect(slack.calls).toHaveLength(callCount);
  });

  test("reads a channel-shared thread image as validated bytes with bounded authority", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const { bot, connection } = await connectedTestBot(workspace, slack.fetch);
    const image = await bot.fileContent({ channelId: "C_MEMBER", fileId: "F_IMAGE" });
    expect("image" in image && image.image).toMatchObject({
      fileId: "F_IMAGE",
      filename: "thread-image.png",
      contentType: "image/png",
    });
    expect("image" in image && [...image.image.bytes]).toEqual([...fixturePng()]);
    expect(JSON.stringify(image)).not.toContain("files.slack.com");
    await expect(bot.fileContent({ channelId: "G_PRIVATE", fileId: "F_IMAGE" })).rejects.toThrow(
      "not_in_channel",
    );
    await expect(
      bot.fileContent({ channelId: "C_MEMBER", fileId: "F_IMAGE", offset: 1 }),
    ).rejects.toThrow("invalid_file_offset");
    slack.setMemberChannelState({ isShared: true });
    await expect(bot.fileContent({ channelId: "C_MEMBER", fileId: "F_IMAGE" })).rejects.toThrow(
      "slack_connect_unsupported",
    );

    const parentSlack = fakeSlack({ imageSharedViaParent: true });
    const parentBot = createOpenGeniSlackBotClient(
      { db: client.db, settings, slackFetch: parentSlack.fetch },
      await resolveSlackBotConnectionForTool({
        db: client.db,
        grant: {
          ...workspace,
          subjectId: "subject-a",
          permissions: ["connections:read"],
          metadata: {},
        },
        sessionId: null,
        requestedConnectionId: connection.id,
      }),
    );
    await expect(
      parentBot.fileContent({ channelId: "C_MEMBER", fileId: "F_IMAGE", parentFileId: "F_CANVAS" }),
    ).rejects.toThrow("file_not_shared_to_channel");
    expect(parentSlack.calls.some((call) => call.method.includes("F_IMAGE"))).toBe(false);

    for (const option of [
      { image: { bytes: fixturePng(), responseMime: "text/html" }, code: "unsupported_file_type" },
      { image: { bytes: new TextEncoder().encode("<svg></svg>") }, code: "invalid_file_content" },
      { image: { bytes: fixturePng(), size: 4 * 1024 * 1024 + 1 }, code: "invalid_file_size" },
      { image: { bytes: fixturePng(), size: 640 * 1024 + 1 }, code: "image_result_too_large" },
      {
        image: {
          bytes: new Uint8Array([
            137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8,
            6, 0, 0, 0, 0, 0, 0, 0, 0, 0, 73, 69, 78, 68, 0, 0, 0, 0,
          ]),
        },
        code: "invalid_file_content",
      },
    ]) {
      const fake = fakeSlack(option);
      const candidate = createOpenGeniSlackBotClient(
        { db: client.db, settings, slackFetch: fake.fetch },
        await resolveSlackBotConnectionForTool({
          db: client.db,
          grant: {
            ...workspace,
            subjectId: "subject-a",
            permissions: ["connections:read"],
            metadata: {},
          },
          sessionId: null,
        }),
      );
      await expect(
        candidate.fileContent({ channelId: "C_MEMBER", fileId: "F_IMAGE" }),
      ).rejects.toThrow(option.code);
      if (option.code === "image_result_too_large") {
        expect(
          fake.calls.some((call) => call.method === "files.info" && call.fileId === "F_IMAGE"),
        ).toBe(true);
        expect(fake.calls.some((call) => call.method.includes("F_IMAGE"))).toBe(false);
      }
    }
  });

  test("rechecks authority before a private-file redirect leg", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const connected = await connectBot(workspace, slack.fetch);
    const resolved = await resolveSlackBotConnectionForTool({
      db: client.db,
      grant: {
        ...workspace,
        subjectId: "subject-a",
        permissions: ["connections:read"],
        metadata: {},
      },
      sessionId: null,
      requestedConnectionId: connected.body.connection.id,
    });
    let privateFileCalls = 0;
    const redirectingFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (url.hostname === "files.slack.com") {
        privateFileCalls += 1;
        const current = await getConnectionMetadata(
          client.db,
          workspace.workspaceId,
          connected.body.connection.id,
          null,
        );
        if (!current) throw new Error("expected current Slack connection");
        expect(
          await setConnectionStatus(client.db, workspace.workspaceId, "revoked", null, {
            id: current.id,
            version: current.version,
            subjectId: null,
          }),
        ).toBe(true);
        return new Response(null, {
          status: 302,
          headers: {
            location:
              "https://files.slack.com/files-pri/T_OPEN_GENI-F_CANVAS/download/redirected.html",
          },
        });
      }
      return await slack.fetch(input, init);
    }) as typeof globalThis.fetch;
    const bot = createOpenGeniSlackBotClient(
      { db: client.db, settings, slackFetch: redirectingFetch },
      resolved,
    );
    await expect(bot.fileContent({ channelId: "C_MEMBER", fileId: "F_CANVAS" })).rejects.toThrow(
      /reinstalled|authority changed/,
    );
    expect(privateFileCalls).toBe(1);
  });

  test("denies a private-file preflight before recording provider use or fetching", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    let privateFileCalls = 0;
    const countingFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (url.hostname === "files.slack.com") privateFileCalls += 1;
      return await slack.fetch(input, init);
    }) as typeof globalThis.fetch;
    let providerAuthorizations = 0;
    const { bot } = await connectedTestBot(workspace, countingFetch, async () => {
      providerAuthorizations += 1;
      return true;
    });
    let sharedPreflights = 0;
    await expect(
      bot.downloadReactionImage(
        {
          fileId: "F_IMAGE",
          filename: "image.png",
          declaredMimeType: "image/png",
          declaredSizeBytes: null,
          downloadUrl: new URL(
            "https://files.slack.com/files-pri/T_OPEN_GENI-F_IMAGE/download/image.png",
          ),
        },
        async () => {
          sharedPreflights += 1;
          throw new Error("shared read authority changed");
        },
      ),
    ).rejects.toThrow(/shared read authority changed/);
    expect(sharedPreflights).toBe(1);
    expect(providerAuthorizations).toBe(0);
    expect(privateFileCalls).toBe(0);
  });

  test("rejects malformed, mixed, and non-advancing files.list paging", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const installSlack = fakeSlack();
    const connected = await connectBot(workspace, installSlack.fetch);
    const resolved = await resolveSlackBotConnectionForTool({
      db: client.db,
      grant: {
        ...workspace,
        subjectId: "subject-a",
        permissions: ["connections:read"],
        metadata: {},
      },
      sessionId: null,
      requestedConnectionId: connected.body.connection.id,
    });

    const malformedResponses = [
      () => ({ files: [] }),
      ({ count, page }: { count: number; page: number }) => ({
        files: [],
        paging: { count, total: 0, page, pages: 0 },
        response_metadata: { next_cursor: "legacy-cursor" },
      }),
      ({ count, page }: { count: number; page: number }) => ({
        files: [{ id: "F_ONE" }, { id: "F_TWO" }],
        paging: { count, total: 1, page, pages: 1 },
      }),
    ];
    for (const fileListResponse of malformedResponses) {
      const slack = fakeSlack({ fileListResponse });
      const bot = createOpenGeniSlackBotClient(
        { db: client.db, settings, slackFetch: slack.fetch },
        resolved,
      );
      await expect(bot.listFiles({ channelId: "C_MEMBER", limit: 1 })).rejects.toThrow(
        "invalid_files_paging",
      );
      expect(slack.calls.filter((call) => call.method === "files.list")).toMatchObject([
        { count: "1", page: "1", cursor: null, limit: null },
      ]);
    }

    const firstPageSlack = fakeSlack({
      fileListResponse: ({ count, page }) => ({
        files: [{ id: "F_PAGE_1" }],
        paging: { count, total: 2, page, pages: 2 },
      }),
    });
    const firstPageBot = createOpenGeniSlackBotClient(
      { db: client.db, settings, slackFetch: firstPageSlack.fetch },
      resolved,
    );
    const first = await firstPageBot.listFiles({
      channelId: "C_MEMBER",
      limit: 1,
    });
    expect(first.nextCursor).toBeString();

    const repeatedPageSlack = fakeSlack({
      fileListResponse: ({ count }) => ({
        files: [{ id: "F_PAGE_1" }],
        paging: { count, total: 2, page: 1, pages: 2 },
      }),
    });
    const repeatedPageBot = createOpenGeniSlackBotClient(
      { db: client.db, settings, slackFetch: repeatedPageSlack.fetch },
      resolved,
    );
    await expect(
      repeatedPageBot.listFiles({
        channelId: "C_MEMBER",
        cursor: first.nextCursor!,
      }),
    ).rejects.toThrow("invalid_files_paging");
    expect(repeatedPageSlack.calls.filter((call) => call.method === "files.list")).toMatchObject([
      { count: "1", page: "2", cursor: null, limit: null },
    ]);
  });

  test("enforces channel membership, routes DMs, and never substitutes personal OAuth", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const connected = await connectBot(workspace, slack.fetch);
    expect(connected.response.status).toBe(302);
    const connection = await getConnectionMetadata(
      client.db,
      workspace.workspaceId,
      connected.body.connection.id,
      null,
    );
    expect(connection).not.toBeNull();

    const personal = await createConnection(client.db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      subjectId: "subject-a",
      providerDomain: "slack.com",
      kind: "oauth2",
      credentialEncrypted: "not-used-by-role-validation",
      metadata: { label: "personal hosted Slack MCP" },
    });
    const grant = {
      ...workspace,
      subjectId: "subject-a",
      permissions: ["connections:read"],
      metadata: {},
    } as AccessGrant;
    await expect(
      resolveSlackBotConnectionForTool({
        db: client.db,
        grant,
        sessionId: null,
        requestedConnectionId: personal.id,
      }),
    ).rejects.toThrow("Opengeni Slack bot connection");
    const automaticallyResolved = await resolveSlackBotConnectionForTool({
      db: client.db,
      grant,
      sessionId: null,
    });
    expect(automaticallyResolved.connection.id).toBe(connection!.id);

    const forgedSession = await createSession(client.db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      initialMessage: "forged routing metadata",
      resources: [],
      metadata: {
        scheduledTaskId: crypto.randomUUID(),
        scheduledTaskRunId: crypto.randomUUID(),
        [OPENGENI_SLACK_BOT_SESSION_METADATA_KEY]: connection!.id,
      },
      createdBy: { kind: "subject", subjectId: "subject-a" },
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await expect(
      resolveSlackBotConnectionForTool({
        db: client.db,
        grant,
        sessionId: forgedSession.id,
      }),
    ).rejects.toThrow("not scheduler-authorized");

    const resolved = await resolveSlackBotConnectionForTool({
      db: client.db,
      grant,
      sessionId: null,
      requestedConnectionId: connection!.id,
    });
    const bot = createOpenGeniSlackBotClient(
      {
        db: client.db,
        settings: { ...settings, slackAccessMode: "full" },
        slackFetch: slack.fetch,
      },
      resolved,
    );
    const channels = await bot.listChannels();
    expect(channels.channels).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "C_MEMBER",
          isMember: true,
          isPrivate: false,
        }),
        expect.objectContaining({
          id: "G_PRIVATE",
          isMember: false,
          isPrivate: true,
        }),
      ]),
    );
    await expect(bot.channelHistory({ channelId: "G_PRIVATE" })).rejects.toThrow("not_in_channel");
    expect(slack.calls.filter((call) => call.method === "conversations.history")).toHaveLength(0);
    const history = await bot.channelHistory({ channelId: "C_MEMBER" });
    expect(history.messages).toEqual([
      expect.objectContaining({
        timestamp: "1.000",
        threadTimestamp: "1.000",
        text: "bounded history",
        files: [
          {
            id: "F_CANVAS",
            name: "meeting-notes",
            title: "Meeting notes",
            mode: "canvas",
            filetype: "quip",
            mimetype: "application/vnd.slack-docs",
            size: 1234,
            originatingHuddleId: "H_FIXTURE",
            huddleTranscriptFileId: "FTRANSCRIPT",
          },
        ],
      }),
    ]);
    await expect(
      bot.threadReplies({ channelId: "G_PRIVATE", threadTimestamp: "1.000" }),
    ).rejects.toThrow("not_in_channel");
    expect(slack.calls.filter((call) => call.method === "conversations.replies")).toHaveLength(0);
    const thread = await bot.threadReplies({
      channelId: "C_MEMBER",
      threadTimestamp: "1.000",
    });
    expect(thread).toMatchObject({
      threadTimestamp: "1.000",
      messages: [
        {
          timestamp: "1.000",
          threadTimestamp: "1.000",
          text: "bounded history",
        },
        {
          timestamp: "1.001",
          threadTimestamp: "1.000",
          text: "bounded thread reply",
        },
      ],
      nextCursor: null,
    });
    expect(slack.calls.find((call) => call.method === "conversations.replies")).toMatchObject({
      channel: "C_MEMBER",
      parentTimestamp: "1.000",
    });
    await bot.threadReplies({
      channelId: "C_MEMBER",
      threadTimestamp: "1.000",
      oldest: "1.001",
      latest: "1.001",
      inclusive: true,
      limit: 1,
    });
    expect(
      slack.calls.filter((call) => call.method === "conversations.replies").at(-1),
    ).toMatchObject({
      channel: "C_MEMBER",
      parentTimestamp: "1.000",
      oldest: "1.001",
      latest: "1.001",
      inclusive: "true",
      limit: "1",
    });
    await expect(bot.listFiles({ channelId: "G_PRIVATE" })).rejects.toThrow("not_in_channel");
    expect(slack.calls.filter((call) => call.method === "files.list")).toHaveLength(0);
    const files = await bot.listFiles({ channelId: "C_MEMBER" });
    expect(files).toMatchObject({
      files: [
        {
          id: "F_CANVAS",
          title: "Meeting notes",
          mode: "canvas",
          originatingHuddleId: "H_FIXTURE",
          huddleTranscriptFileId: "FTRANSCRIPT",
        },
      ],
      nextCursor: null,
    });
    await expect(bot.fileInfo({ channelId: "C_MEMBER", fileId: "F_OTHER" })).rejects.toThrow(
      "file_not_found",
    );
    const file = await bot.fileInfo({
      channelId: "C_MEMBER",
      fileId: "F_CANVAS",
    });
    expect(file).toMatchObject({
      channel: { id: "C_MEMBER", isMember: true },
      file: {
        id: "F_CANVAS",
        title: "Meeting notes",
        mode: "canvas",
        originatingHuddleId: "H_FIXTURE",
        huddleTranscriptFileId: "FTRANSCRIPT",
      },
    });
    expect(
      slack.calls.find((call) => call.method === "files.info" && call.fileId === "F_CANVAS"),
    ).toBeDefined();
    const content = await bot.fileContent({
      channelId: "C_MEMBER",
      fileId: "F_CANVAS",
    });
    expect(content).toMatchObject({
      file: { id: "F_CANVAS", title: "Meeting notes", mode: "canvas" },
      contentType: "text/html",
      offset: 0,
      content:
        '<div class="quip-canvas-content"><h1>Meeting notes</h1><p class="embedded-file">File ID: sf:FTRANSCRIPT</p></div>',
      nextOffset: null,
      truncated: false,
    });
    expect(JSON.stringify(content)).not.toContain("files.slack.com");
    await expect(bot.fileContent({ channelId: "C_MEMBER", fileId: "FTRANSCRIPT" })).rejects.toThrow(
      "file_not_found",
    );
    const transcript = await bot.fileContent({
      channelId: "C_MEMBER",
      fileId: "FTRANSCRIPT",
      parentFileId: "F_CANVAS",
    });
    expect(transcript).toMatchObject({
      file: {
        id: "FTRANSCRIPT",
        title: "Huddle transcript",
        mode: "huddle_transcript",
      },
      contentType: "application/vnd.slack-huddle-transcript",
      content: "00:00 Test Member: A bounded transcript fixture.",
      nextOffset: null,
      truncated: false,
    });
    const participantOnlySlack = fakeSlack({
      transcriptRequiresUserSession: true,
    });
    const participantOnlyBot = createOpenGeniSlackBotClient(
      { db: client.db, settings, slackFetch: participantOnlySlack.fetch },
      resolved,
    );
    await expect(
      participantOnlyBot.fileContent({
        channelId: "C_MEMBER",
        fileId: "FTRANSCRIPT",
        parentFileId: "F_CANVAS",
      }),
    ).rejects.toThrow("huddle_transcript_requires_participant_access");
    expect(participantOnlySlack.calls.some((call) => call.query.includes("redir="))).toBe(false);
    const inlineTranscriptSlack = fakeSlack({
      transcriptRequiresUserSession: true,
      transcriptInFileInfo: true,
    });
    const inlineTranscriptBot = createOpenGeniSlackBotClient(
      { db: client.db, settings, slackFetch: inlineTranscriptSlack.fetch },
      resolved,
    );
    const inlineTranscript = await inlineTranscriptBot.fileContent({
      channelId: "C_MEMBER",
      fileId: "FTRANSCRIPT",
      parentFileId: "F_CANVAS",
    });
    expect(inlineTranscript).toMatchObject({
      contentType: "application/json",
      content: expect.stringContaining("A transcript returned directly by files.info."),
      nextOffset: null,
      truncated: false,
    });
    expect(inlineTranscriptSlack.calls.some((call) => call.query.includes("redir="))).toBe(false);
    const operationId = crypto.randomUUID();
    const posted = await bot.postMessage({
      operationId,
      userId: "U_MEMBER",
      text: "private fixture text",
    });
    expect(posted).toMatchObject({ channelId: "D_MEMBER", timestamp: "2.000" });
    expect(slack.calls.find((call) => call.method === "chat.postMessage")).toMatchObject({
      hasText: true,
      clientMessageId: operationId,
      unfurlLinks: "false",
      unfurlMedia: "false",
      query: "",
    });
    const threadedOperationId = crypto.randomUUID();
    const threadedPost = await bot.postMessage({
      operationId: threadedOperationId,
      channelId: "C_MEMBER",
      threadTimestamp: "1.000",
      text: "private threaded fixture text",
    });
    expect(threadedPost).toMatchObject({
      channelId: "C_MEMBER",
      timestamp: "3.000",
      threadTimestamp: "1.000",
    });
    expect(slack.calls.find((call) => call.clientMessageId === threadedOperationId)).toMatchObject({
      channel: "C_MEMBER",
      threadTimestamp: "1.000",
    });
    await expect(
      bot.postMessage({
        operationId: threadedOperationId,
        channelId: "C_MEMBER",
        threadTimestamp: "9.000",
        text: "private threaded fixture text",
      }),
    ).rejects.toThrow("different Slack post request");
    expect(
      slack.calls.filter(
        (call) =>
          call.method === "chat.postMessage" && call.clientMessageId === threadedOperationId,
      ),
    ).toHaveLength(1);
    const channelDeleteId = crypto.randomUUID();
    const deleted = await bot.deleteMessage({
      operationId: channelDeleteId,
      channelId: "C_MEMBER",
      timestamp: threadedPost.timestamp,
    });
    expect(deleted).toMatchObject({
      channelId: "C_MEMBER",
      timestamp: "3.000",
      deleted: true,
      receipt: { operation: "message.delete", operationId: expect.any(String) },
    });
    expect(slack.calls.find((call) => call.method === "chat.delete")).toMatchObject({
      channel: "C_MEMBER",
      parentTimestamp: "3.000",
      hasText: false,
    });
    // A direct message is deleted by the person's user ID; the conversation
    // id stays server-side. A server on the previous release that took the
    // first attempt treats the person's id as a channel and refuses it; the
    // same operationId then deletes on this release.
    const directDeleteId = crypto.randomUUID();
    await expect(
      bot["deleteConversationMessage"]({
        operationId: directDeleteId,
        channelId: "U0MEMBER1",
        timestamp: "4.000",
      }),
    ).rejects.toThrow("channel_not_found");
    const deletedDirect = await bot.deleteMessage({
      operationId: directDeleteId,
      channelId: "U0MEMBER1",
      timestamp: "4.000",
    });
    expect(deletedDirect).toMatchObject({
      channelId: "U0MEMBER1",
      deleted: true,
      receipt: { operationId: directDeleteId },
    });
    expect(JSON.stringify(deletedDirect)).not.toContain("D_MEMBER");
    expect(slack.calls.filter((call) => call.method === "chat.delete").at(-1)).toMatchObject({
      channel: "D_MEMBER",
    });
    // One operationId names one delete, whether it names a channel or a person.
    await expect(
      bot.deleteMessage({
        operationId: channelDeleteId,
        channelId: "U0MEMBER1",
        timestamp: "3.000",
      }),
    ).rejects.toThrow("different Slack delete request");
    await expect(
      bot.deleteMessage({ operationId: directDeleteId, channelId: "C_MEMBER", timestamp: "4.000" }),
    ).rejects.toThrow("different Slack delete request");
    // A previous-release attempt that hashed an upper-case spelling is the
    // same request on this release, in any spelling.
    const spelledDeleteId = "A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D";
    await expect(
      bot["deleteConversationMessage"]({
        operationId: spelledDeleteId,
        channelId: "U0MEMBER1",
        timestamp: "8.000",
      }),
    ).rejects.toThrow("channel_not_found");
    expect(
      await bot.deleteMessage({
        operationId: spelledDeleteId.toLowerCase(),
        channelId: "U0MEMBER1",
        timestamp: "8.000",
      }),
    ).toMatchObject({
      channelId: "U0MEMBER1",
      deleted: true,
      receipt: { operationId: spelledDeleteId.toLowerCase() },
    });
    // A channel delete and a person's delete racing on one operationId share
    // one ledger row, so Slack is asked to delete once.
    const racedDeleteId = crypto.randomUUID();
    const deletesBeforeRace = slack.calls.filter((call) => call.method === "chat.delete").length;
    const raced = await Promise.allSettled([
      bot.deleteMessage({ operationId: racedDeleteId, channelId: "C_MEMBER", timestamp: "5.000" }),
      bot.deleteMessage({ operationId: racedDeleteId, channelId: "U0MEMBER1", timestamp: "5.000" }),
    ]);
    expect(raced.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(slack.calls.filter((call) => call.method === "chat.delete")).toHaveLength(
      deletesBeforeRace + 1,
    );
    // A completed delete of a direct message replays from the ledger alone,
    // however the operationId is spelled; another person or message under the
    // same operationId is refused, also without asking Slack.
    const freshDeleteId = "0f9e8d7c-6b5a-4c3d-8e2f-1a0b9c8d7e6f";
    await bot.deleteMessage({
      operationId: freshDeleteId,
      channelId: "U0MEMBER1",
      timestamp: "6.000",
    });
    const callsBeforeReplay = slack.calls.length;
    for (const replayId of [
      directDeleteId,
      freshDeleteId,
      freshDeleteId.toUpperCase(),
      spelledDeleteId,
      spelledDeleteId.toLowerCase(),
    ]) {
      const replayed = await bot.deleteMessage({
        operationId: replayId,
        channelId: "U0MEMBER1",
        timestamp:
          replayId === directDeleteId
            ? "4.000"
            : replayId.toLowerCase() === freshDeleteId
              ? "6.000"
              : "8.000",
      });
      expect(replayed).toMatchObject({
        channelId: "U0MEMBER1",
        deleted: true,
        receipt: { operationId: replayId },
      });
      expect(JSON.stringify(replayed)).not.toContain("D_MEMBER");
    }
    expect(slack.calls).toHaveLength(callsBeforeReplay);
    for (const changed of [
      { channelId: "U0OTHER01", timestamp: "6.000" },
      { channelId: "U0MEMBER1", timestamp: "7.000" },
    ]) {
      await expect(bot.deleteMessage({ operationId: freshDeleteId, ...changed })).rejects.toThrow(
        "different Slack delete request",
      );
    }
    expect(slack.calls).toHaveLength(callsBeforeReplay);
    // The ledger names the person as the result too, so a previous-release
    // server replaying the completed delete never returns the conversation id.
    const directLedger = await shared!.admin<Array<{ slack_channel_id: string | null }>>`
      select slack_channel_id from slack_bot_delete_operations
      where workspace_id = ${workspace.workspaceId}
        and operation_id in (${directDeleteId}, ${freshDeleteId}, ${spelledDeleteId})`;
    expect(directLedger.map((row) => row.slack_channel_id)).toEqual([
      "U0MEMBER1",
      "U0MEMBER1",
      "U0MEMBER1",
    ]);

    const audits = await shared!.admin<
      Array<{ action: string; metadata: Record<string, unknown> }>
    >`
      select action, metadata from audit_events
      where workspace_id = ${workspace.workspaceId}
        and target_id = ${connection!.id}
        and action like 'slack_bot.%'
      order by occurred_at, id`;
    expect(audits.map((audit) => audit.action)).toEqual(
      expect.arrayContaining([
        "slack_bot.channels.list",
        "slack_bot.channel_history.read",
        "slack_bot.thread_replies.read",
        "slack_bot.files.list",
        "slack_bot.file.info",
        "slack_bot.file.content.read",
        "slack_bot.message.post",
        "slack_bot.message.delete",
      ]),
    );
    expect(JSON.stringify(audits)).not.toContain("private fixture text");
    expect(JSON.stringify(audits)).not.toContain("private threaded fixture text");
    expect(JSON.stringify(audits)).not.toContain(fixtureBotToken());

    const second = await connectBot(workspace, fakeSlack().fetch);
    expect(second.response.status).toBe(302);
    expect(second.body.connection.id).toBe(connected.body.connection.id);
    expect(
      await resolveSlackBotConnectionForTool({
        db: client.db,
        grant,
        sessionId: null,
      }),
    ).toMatchObject({ connection: { id: connected.body.connection.id } });
  });

  test("a bot chat posts under its own name and avatar only with chat:write.customize", async () => {
    if (!available) return;
    const post = async (scopes: string[], teamId: string) => {
      const workspace = await freshWorkspace();
      const slack = fakeSlack({ scopes, teamId });
      const { bot } = await connectedTestBot(workspace, slack.fetch);
      const session = await createSession(client.db, {
        ...workspace,
        initialMessage: "Own the releases",
        resources: [],
        metadata: {},
        model: "test-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        createdBy: { kind: "subject", subjectId: "subject-a" },
        subjectId: "subject-a",
      });
      await updateSessionTitleWithEvent(client.db, {
        workspaceId: workspace.workspaceId,
        sessionId: session.id,
        title: "Release \n owner",
        source: "user",
      });
      const plain = await bot.sessionIdentity(workspace.workspaceId, session.id);
      await updateSessionProfileWithEvent(client.db, {
        workspaceId: workspace.workspaceId,
        sessionId: session.id,
        avatar: { kind: "icon", icon: "rocket", hue: 30 },
        source: "user",
      });
      const identity = await bot.sessionIdentity(workspace.workspaceId, session.id);
      const operationId = crypto.randomUUID();
      await bot.postMessage({
        operationId,
        channelId: "C_MEMBER",
        text: "release notes",
        ...(identity ? { identity } : {}),
      });
      // An identity handed in without the grant is ignored too.
      const forcedId = crypto.randomUUID();
      await bot.postMessage({
        operationId: forcedId,
        channelId: "C_MEMBER",
        text: "more notes",
        identity: { username: "Someone else", iconUrl: "https://example.test/x.png" },
      });
      return {
        workspace,
        plain,
        identity,
        call: slack.calls.find((call) => call.clientMessageId === operationId)!,
        forced: slack.calls.find((call) => call.clientMessageId === forcedId)!,
      };
    };

    const withGrant = await post(
      [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES, OPENGENI_SLACK_BOT_IDENTITY_SCOPE],
      `T_IDENTITY_${crypto.randomUUID().slice(0, 8)}`,
    );
    // A chat without an avatar is not a bot here: it posts as the app.
    expect(withGrant.plain).toBeUndefined();
    expect(withGrant.identity?.username).toBe("Release owner");
    expect(withGrant.identity?.iconUrl).toStartWith(
      "https://app.example.test/v1/public/session-avatars/",
    );
    expect(withGrant.call).toMatchObject({
      username: "Release owner",
      iconUrl: withGrant.identity!.iconUrl,
    });
    const token = withGrant
      .identity!.iconUrl!.split("/")
      .at(-1)!
      .replace(/\.png$/u, "");
    expect(verifySessionAvatarImageToken(settings.slackSigningSecret!, token)).toEqual({
      workspaceId: withGrant.workspace.workspaceId,
      avatar: { kind: "icon", icon: "rocket", hue: 30 },
    });

    const withoutGrant = await post(
      [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES],
      `T_PLAIN_${crypto.randomUUID().slice(0, 8)}`,
    );
    expect(withoutGrant.identity).toBeUndefined();
    expect(withoutGrant.call).toMatchObject({ username: null, iconUrl: null });
    expect(withoutGrant.forced).toMatchObject({ username: null, iconUrl: null });
  });

  test("a post Slack refuses for its name or picture is delivered as the app, once", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack({
      scopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES, OPENGENI_SLACK_BOT_IDENTITY_SCOPE],
      teamId: `T_REFUSED_${crypto.randomUUID().slice(0, 8)}`,
      rejectIdentityPosts: true,
    });
    const { bot } = await connectedTestBot(workspace, slack.fetch);
    const posts = () => slack.calls.filter((call) => call.method === "chat.postMessage");
    // A picture link Slack would refuse is never sent; the name still is.
    const tooLong = `https://app.example.test/${"x".repeat(240)}.png`;
    const operationId = crypto.randomUUID();
    const first = await bot.postMessage({
      operationId,
      channelId: "C_MEMBER",
      text: "on it",
      identity: { username: "Release owner", iconUrl: tooLong },
    });
    expect(posts()[0]).toMatchObject({ username: "Release owner", iconUrl: null });
    // Refused with the name, it is posted again without it, under the same operation.
    expect(posts()).toHaveLength(2);
    expect(posts()[1]).toMatchObject({
      clientMessageId: operationId,
      username: null,
      iconUrl: null,
    });
    expect(first.timestamp).toBeString();
    // The ledger completed: a retry of the operation posts nothing more.
    const again = await bot.postMessage({
      operationId,
      channelId: "C_MEMBER",
      text: "on it",
      identity: { username: "Release owner", iconUrl: tooLong },
    });
    expect(again.timestamp).toBe(first.timestamp);
    expect(posts()).toHaveLength(2);
    // Other refusals are not retried.
    const other = fakeSlack({
      scopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES, OPENGENI_SLACK_BOT_IDENTITY_SCOPE],
      teamId: `T_OTHER_${crypto.randomUUID().slice(0, 8)}`,
      rejectFirstPostCode: "msg_too_long",
    });
    const { bot: otherBot } = await connectedTestBot(await freshWorkspace(), other.fetch);
    await expect(
      otherBot.postMessage({
        operationId: crypto.randomUUID(),
        channelId: "C_MEMBER",
        text: "on it",
        identity: { username: "Release owner" },
      }),
    ).rejects.toThrow(/msg_too_long/);
    expect(other.calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
  });

  test("a post Slack refuses with and without its name fails after one retry", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack({
      scopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES, OPENGENI_SLACK_BOT_IDENTITY_SCOPE],
      teamId: `T_REFUSED_ALL_${crypto.randomUUID().slice(0, 8)}`,
      rejectAllPostsCode: "invalid_arguments",
    });
    const { bot, connection } = await connectedTestBot(workspace, slack.fetch);
    const posts = () => slack.calls.filter((call) => call.method === "chat.postMessage");
    const operationId = crypto.randomUUID();
    await expect(
      bot.postMessage({
        operationId,
        channelId: "C_MEMBER",
        text: "on it",
        identity: { username: "Release owner" },
      }),
    ).rejects.toThrow(/invalid_arguments/);
    // One try with the name, one retry as the app, and nothing posted.
    expect(posts()).toHaveLength(2);
    expect(posts()[0]).toMatchObject({ username: "Release owner", iconUrl: null });
    expect(posts()[1]).toMatchObject({
      clientMessageId: operationId,
      username: null,
      iconUrl: null,
    });
    expect(slack.committedPosts).toHaveLength(0);
    // Slack refused it outright, so the operation is released (not left
    // ambiguous) with the refusal recorded, and may be tried again.
    expect(
      await getSlackBotPostOperation(client.db, workspace.workspaceId, connection.id, operationId),
    ).toMatchObject({
      status: "pending",
      claimHolderId: null,
      lastFailureCode: "invalid_arguments",
    });
  });

  test("reconciles an accepted post after response loss without a second mutation", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack({ loseFirstPostResponse: true });
    const connected = await connectBot(workspace, slack.fetch);
    const connection = await getConnectionMetadata(
      client.db,
      workspace.workspaceId,
      connected.body.connection.id,
      null,
    );
    const resolved = await resolveSlackBotConnectionForTool({
      db: client.db,
      grant: {
        ...workspace,
        subjectId: "subject-a",
        permissions: ["connections:read"],
        metadata: {},
      },
      sessionId: null,
      requestedConnectionId: connection!.id,
    });
    const bot = createOpenGeniSlackBotClient(
      { db: client.db, settings, slackFetch: slack.fetch },
      resolved,
    );
    const operationId = crypto.randomUUID();
    const post = {
      operationId,
      channelId: "C_MEMBER",
      text: "idempotent fixture text",
    };

    await expect(bot.postMessage(post)).rejects.toThrow("transport_error");
    expect(slack.committedPosts).toHaveLength(1);
    expect(
      await getSlackBotPostOperation(client.db, workspace.workspaceId, connection!.id, operationId),
    ).toMatchObject({
      status: "outcome_unknown",
      claimHolderId: null,
      claimMode: null,
      clientMessageId: operationId,
      attemptCount: 1,
    });

    await expect(bot.postMessage({ ...post, text: "different message" })).rejects.toThrow(
      "already bound",
    );
    expect(slack.calls.filter((call) => call.method === "conversations.history")).toHaveLength(0);

    const retried = await bot.postMessage(post);
    expect(retried).toMatchObject({
      channelId: "C_MEMBER",
      timestamp: "2.000",
      receipt: { operationId, clientMessageId: operationId },
    });
    expect(slack.committedPosts).toHaveLength(1);
    expect(slack.calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
    expect(slack.calls.filter((call) => call.method === "conversations.history")).toHaveLength(1);

    const replayed = await bot.postMessage(post);
    expect(replayed).toEqual(retried);
    expect(slack.calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
    expect(
      await getSlackBotPostOperation(client.db, workspace.workspaceId, connection!.id, operationId),
    ).toMatchObject({
      status: "completed",
      attemptCount: 2,
      slackMessageTimestamp: "2.000",
    });

    expect(slack.calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
    const operationAudits = await shared!.admin<Array<{ metadata: Record<string, unknown> }>>`
      select metadata from audit_events
      where workspace_id = ${workspace.workspaceId}
        and action = 'slack_bot.message.post'
        and metadata->>'operationId' = ${operationId}
      order by occurred_at, id`;
    expect(operationAudits.filter((audit) => audit.metadata.outcome === "succeeded")).toHaveLength(
      1,
    );
    expect(operationAudits.some((audit) => audit.metadata.outcome === "ambiguous")).toBe(true);
    expect(JSON.stringify(operationAudits)).not.toContain("idempotent fixture text");
  });

  test("reconciles accepted threaded and DM posts across bounded provider pages", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const texts = ["thread response loss", "dm response loss"];
    const slack = fakeSlack({
      losePostResponseTexts: texts,
      postReadDecoyCount: 1,
      postReadPageSize: 1,
    });
    const { bot } = await connectedTestBot(workspace, slack.fetch);
    const requests = [
      {
        operationId: crypto.randomUUID(),
        channelId: "C_MEMBER",
        threadTimestamp: "1.000",
        text: texts[0]!,
      },
      {
        operationId: crypto.randomUUID(),
        userId: "U_MEMBER",
        text: texts[1]!,
      },
    ];

    for (const request of requests) {
      await expect(bot.postMessage(request)).rejects.toThrow("transport_error");
      const reconciled = await bot.postMessage(request);
      expect(reconciled).toMatchObject({
        channelId: "userId" in request ? "D_MEMBER" : "C_MEMBER",
        threadTimestamp: "threadTimestamp" in request ? "1.000" : null,
        receipt: { operationId: request.operationId },
      });
    }

    expect(slack.committedPosts).toHaveLength(2);
    expect(slack.calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(2);
    expect(slack.calls.filter((call) => call.method === "conversations.replies").length).toBe(4);
    expect(slack.calls.filter((call) => call.method === "conversations.history").length).toBe(3);
  });

  test("keeps an accepted post unknown until exact provider identity becomes visible", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack({ loseFirstPostResponse: true, postVisibilityDelayReads: 1 });
    const { bot, connection } = await connectedTestBot(workspace, slack.fetch);
    const operationId = crypto.randomUUID();
    const post = {
      operationId,
      channelId: "C_MEMBER",
      text: "eventual visibility fixture",
    };

    await expect(bot.postMessage(post)).rejects.toThrow("transport_error");
    await expect(bot.postMessage(post)).rejects.toThrow("post_outcome_unknown");
    expect(
      await getSlackBotPostOperation(client.db, workspace.workspaceId, connection.id, operationId),
    ).toMatchObject({ status: "outcome_unknown", attemptCount: 2, claimHolderId: null });

    await expect(bot.postMessage(post)).resolves.toMatchObject({
      timestamp: "2.000",
      receipt: { operationId },
    });
    expect(slack.committedPosts).toHaveLength(1);
    expect(slack.calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
    expect(slack.calls.filter((call) => call.method === "conversations.history")).toHaveLength(2);
  });

  test("fails closed when provider reads omit or bound away the exact client_msg_id", async () => {
    if (!available) return;
    for (const mode of ["omitted", "truncated"] as const) {
      const workspace = await freshWorkspace();
      const slack = fakeSlack({
        teamId: `T_FAIL_CLOSED_${mode.toUpperCase()}`,
        loseFirstPostResponse: true,
        ...(mode === "omitted"
          ? { omitPostClientMessageIdFromReads: true }
          : { postReadDecoyCount: 8, postReadPageSize: 1 }),
      });
      const { bot, connection } = await connectedTestBot(workspace, slack.fetch);
      const operationId = crypto.randomUUID();
      const post = {
        operationId,
        channelId: "C_MEMBER",
        text: `fail closed ${mode}`,
      };

      await expect(bot.postMessage(post)).rejects.toThrow("transport_error");
      await expect(bot.postMessage(post)).rejects.toThrow(
        mode === "omitted" ? "post_outcome_unknown" : "post_reconciliation_truncated",
      );
      expect(slack.committedPosts).toHaveLength(1);
      expect(slack.calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
      expect(
        await getSlackBotPostOperation(
          client.db,
          workspace.workspaceId,
          connection.id,
          operationId,
        ),
      ).toMatchObject({ status: "outcome_unknown", claimHolderId: null });
    }
  });

  test("searches public Slack through the bot with pinned channel types and bounded projections", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack({
      scopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES, ...OPENGENI_SLACK_BOT_SAFE_OPTIONAL_SCOPES],
    });
    const { bot } = await connectedTestBot(workspace, slack.fetch);

    const result = await bot.searchContext({
      query: "launch decision",
      actionToken: "server-owned-action-fixture",
      contentTypes: ["messages", "files", "channels"],
      limit: 5,
      sort: "timestamp",
      sortDir: "asc",
    });

    const call = slack.calls.find((entry) => entry.method === "assistant.search.context");
    expect(call).toBeDefined();
    // The bot identity is public-only: channel_types is pinned server-side and
    // is not a caller input at any layer.
    expect(call!.channelTypes).toBe("public_channel");
    expect(call!.contentTypes).toBe("messages,files,channels");
    expect(call!.searchQuery).toBe("launch decision");
    expect(call!.limit).toBe("5");

    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]).toMatchObject({
      channelId: "C_MEMBER",
      channelName: "general",
      ts: "1755300000.000100",
      authorUserId: "U_ADA",
      authorName: "Ada",
      isAuthorBot: false,
      permalink: "https://team.slack.com/archives/C_MEMBER/p1755300000000100",
    });
    // Content excerpts are bounded; the fixture message is 3000+ chars.
    expect(result.messages[0]!.content.length).toBeLessThanOrEqual(2_000);
    expect(result.files).toHaveLength(1);
    expect(result.files[0]).toMatchObject({
      id: "F_DOC",
      title: "Launch plan",
      filetype: "canvas",
      dateCreated: 1755200000,
      // Non-https permalinks are dropped rather than surfaced.
      permalink: null,
    });
    expect(result.channels).toHaveLength(1);
    expect(result.channels[0]).toMatchObject({
      name: "launch",
      topic: "Launch coordination",
      permalink: "https://team.slack.com/archives/C_LAUNCH",
    });
    expect(result.nextCursor).toBe("search-cursor-2");
    expect(result.receipt).toMatchObject({ operation: "search.context" });
  });

  test("defaults search to messages and Slack's page cap when the caller omits options", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack({
      scopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES, ...OPENGENI_SLACK_BOT_SAFE_OPTIONAL_SCOPES],
    });
    const { bot } = await connectedTestBot(workspace, slack.fetch);
    await bot.searchContext({ query: "standup", actionToken: "server-owned-action-fixture" });
    const call = slack.calls.find((entry) => entry.method === "assistant.search.context");
    expect(call!.contentTypes).toBe("messages");
    expect(call!.channelTypes).toBe("public_channel");
    expect(call!.limit).toBe("20");
  });

  test("fails search closed with a reinstall hint when the install predates the search scopes", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    // A legacy install: required scopes only, no search:read.* grants.
    const slack = fakeSlack({ scopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES] });
    const { bot } = await connectedTestBot(workspace, slack.fetch);
    await expect(
      bot.searchContext({ query: "anything", actionToken: "server-owned-action-fixture" }),
    ).rejects.toThrow("slack_bot_search_scopes_missing");
    // Fails before any provider call: Slack never sees the request.
    expect(slack.calls.some((entry) => entry.method === "assistant.search.context")).toBe(false);
    // The denial leaves the same failed audit evidence as a provider rejection.
    const audits = await shared!.admin<{ metadata: Record<string, unknown> }[]>`
      select metadata from audit_events
      where workspace_id = ${workspace.workspaceId}
        and action = 'slack_bot.search.context'
      order by occurred_at desc`;
    expect(audits.length).toBeGreaterThan(0);
    expect(audits[0]!.metadata).toMatchObject({
      outcome: "failed",
      failureCode: "slack_bot_search_scopes_missing",
    });
  });

  test("accepts long natural-language queries up to the schema cap and rejects beyond it", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack({
      scopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES, ...OPENGENI_SLACK_BOT_SAFE_OPTIONAL_SCOPES],
    });
    const { bot } = await connectedTestBot(workspace, slack.fetch);

    // A 300-char semantic prompt is a legitimate Real-time Search query.
    const longQuery = "what did we decide about the launch ".repeat(9).slice(0, 300);
    await bot.searchContext({ query: longQuery, actionToken: "server-owned-action-fixture" });
    const call = slack.calls.find((entry) => entry.method === "assistant.search.context");
    // The client sends the trimmed query.
    expect(call!.searchQuery).toBe(longQuery.trim());

    await expect(bot.searchContext({ query: "x".repeat(501) })).rejects.toThrow("invalid_query");
    await expect(bot.searchContext({ query: "   " })).rejects.toThrow("invalid_query");
  });

  test("disables bot search in limited mode even when a prior installation has search grants", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack({
      scopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES, ...OPENGENI_SLACK_BOT_SAFE_OPTIONAL_SCOPES],
    });
    const { bot } = await connectedTestBot(workspace, slack.fetch, undefined, "limited");
    await expect(
      bot.searchContext({
        query: "launch decision",
        actionToken: "server-owned-action-fixture",
      }),
    ).rejects.toThrow("slack_bot_search_unavailable");
    expect(slack.calls.some((call) => call.method === "assistant.search.context")).toBe(false);
  });

  test("approved bot search still requires a server-owned Slack action token", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack({
      scopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES, ...OPENGENI_SLACK_BOT_SAFE_OPTIONAL_SCOPES],
    });
    const { bot } = await connectedTestBot(workspace, slack.fetch);
    await expect(bot.searchContext({ query: "launch decision" })).rejects.toThrow(
      "slack_bot_search_action_required",
    );
    expect(slack.calls.some((call) => call.method === "assistant.search.context")).toBe(false);
  });

  test("limited history pages and cooldowns are shared by separate bot clients", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const { bot, resolved } = await connectedTestBot(workspace, slack.fetch, undefined, "limited");
    const replica = createOpenGeniSlackBotClient(
      {
        db: client.db,
        settings: { ...settings, slackAccessMode: "limited" },
        slackFetch: slack.fetch,
      },
      resolved,
    );
    await bot.channelHistory({ channelId: "C_MEMBER", limit: 100 });
    await expect(replica.channelHistory({ channelId: "C_MEMBER", limit: 100 })).rejects.toThrow(
      "rate_limited",
    );
    expect(slack.calls.filter((call) => call.method === "conversations.history")).toEqual([
      expect.objectContaining({ limit: "15" }),
    ]);
    // Slack limits the methods independently, but each method's allowance is
    // shared across every client and token of this app in the provider team.
    await bot.threadReplies({ channelId: "C_MEMBER", threadTimestamp: "1.000", limit: 100 });
    await expect(
      replica.threadReplies({ channelId: "C_MEMBER", threadTimestamp: "1.000" }),
    ).rejects.toThrow("rate_limited");
    expect(slack.calls.filter((call) => call.method === "conversations.replies")).toEqual([
      expect.objectContaining({ limit: "15" }),
    ]);
  });

  test("a quota refusal checks authority without recording provider use or dispatching", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    let adapterChecks = 0;
    const { bot, connection, resolved } = await connectedTestBot(
      workspace,
      slack.fetch,
      async () => {
        adapterChecks += 1;
        return true;
      },
      "limited",
    );
    const before = await getConnectionMetadata(
      client.db,
      workspace.workspaceId,
      connection.id,
      null,
    );
    const quota = buildSlackApiRateLimiter(client.db, { ...settings, slackAccessMode: "limited" });
    await quota(resolved.metadata.slackTeamId, "conversations.list", 60);
    const providerCalls = slack.calls.length;
    await expect(bot.listChannels()).rejects.toThrow("rate_limited");
    const after = await getConnectionMetadata(
      client.db,
      workspace.workspaceId,
      connection.id,
      null,
    );
    expect(after!.lastUsedAt).toEqual(before!.lastUsedAt);
    expect(adapterChecks).toBe(1);
    expect(slack.calls).toHaveLength(providerCalls);
  });

  test("limited bot post reconciliation never crawls or resends an unknown mutation", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack({
      loseFirstPostResponse: true,
      postReadDecoyCount: 20,
      postReadPageSize: 15,
    });
    const { bot, connection } = await connectedTestBot(
      workspace,
      slack.fetch,
      undefined,
      "limited",
    );
    const request = {
      operationId: crypto.randomUUID(),
      channelId: "C_MEMBER",
      text: "unknown post fixture",
    };
    await expect(bot.postMessage(request)).rejects.toThrow("transport_error");
    await expect(bot.postMessage(request)).rejects.toThrow("post_reconciliation_truncated");
    expect(slack.calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
    expect(slack.calls.filter((call) => call.method === "conversations.history")).toHaveLength(1);
    expect(
      await getSlackBotPostOperation(
        client.db,
        workspace.workspaceId,
        connection.id,
        request.operationId,
      ),
    ).toMatchObject({
      status: "outcome_unknown",
      claimHolderId: null,
    });
  });

  test("retries explicit provider rejection and preserves distinct operation IDs", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack({ rejectFirstPostCode: "rate_limited" });
    const { bot, connection } = await connectedTestBot(workspace, slack.fetch);
    const firstOperationId = crypto.randomUUID();
    const first = {
      operationId: firstOperationId,
      channelId: "C_MEMBER",
      text: "explicit rejection fixture",
    };

    await expect(bot.postMessage(first)).rejects.toThrow("rate_limited");
    // Simulate the provider cooldown elapsing without sleeping in this fixture.
    await shared!.admin`delete from slack_api_rate_limits`;
    expect(
      await getSlackBotPostOperation(
        client.db,
        workspace.workspaceId,
        connection.id,
        firstOperationId,
      ),
    ).toMatchObject({ status: "pending", claimHolderId: null, lastFailureCode: "rate_limited" });
    await expect(bot.postMessage(first)).resolves.toMatchObject({
      receipt: { operationId: firstOperationId },
    });

    const secondOperationId = crypto.randomUUID();
    await expect(
      bot.postMessage({ ...first, operationId: secondOperationId }),
    ).resolves.toMatchObject({ receipt: { operationId: secondOperationId } });
    expect(slack.committedPosts).toHaveLength(2);
    expect(slack.committedPosts.map((post) => post.clientMessageId)).toEqual([
      firstOperationId,
      secondOperationId,
    ]);
    expect(slack.calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(3);
  });

  test("serializes concurrent replicas before the provider mutation", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const { bot } = await connectedTestBot(workspace, slack.fetch);
    const pause = slack.pauseNextPost();
    const post = {
      operationId: crypto.randomUUID(),
      channelId: "C_MEMBER",
      text: "concurrent replica fixture",
    };
    const first = bot.postMessage(post);
    await pause.entered;
    await expect(bot.postMessage(post)).rejects.toThrow("already in progress");
    pause.release();
    await expect(first).resolves.toMatchObject({ receipt: { operationId: post.operationId } });
    expect(slack.committedPosts).toHaveLength(1);
    expect(slack.calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
  });

  test("audits update wire overflow before claiming or calling Slack", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const { bot } = await connectedTestBot(workspace, slack.fetch);
    const operationId = crypto.randomUUID();
    await expect(
      bot.updateMessage({
        operationId,
        channelId: "C_MEMBER",
        timestamp: "1800000000.000001",
        text: "Choose",
        blocks: Array.from({ length: 26 }, (_, index) => ({
          type: "actions" as const,
          block_id: `choice-${index}`,
          elements: ["first", "second"].map((value) => ({
            type: "button" as const,
            action_id: "opengeni.human_input.select",
            value,
            text: { type: "plain_text" as const, text: value },
          })),
        })),
      }),
    ).rejects.toThrow("count");
    expect(slack.calls.filter((call) => call.method === "chat.update")).toHaveLength(0);
    const operations = await shared!.admin`
      select operation_id from slack_bot_update_operations where operation_id = ${operationId}`;
    expect(operations).toHaveLength(0);
    const audits = await shared!.admin`
      select metadata from audit_events where workspace_id = ${workspace.workspaceId}
      and action = 'slack_bot.message.update' and metadata->>'operationId' = ${operationId}`;
    expect(audits).toHaveLength(1);
    expect(audits[0]!.metadata).toMatchObject({
      outcome: "failed",
      failureCode: "local_validation_failed",
    });
  });

  test("updates one exact bot message through a durable operation identity", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const connected = await connectBot(workspace, slack.fetch);
    const resolved = await resolveSlackBotConnectionForTool({
      db: client.db,
      grant: {
        ...workspace,
        subjectId: "subject-a",
        permissions: ["connections:read"],
        metadata: {},
      },
      sessionId: null,
      requestedConnectionId: connected.body.connection.id,
    });
    const bot = createOpenGeniSlackBotClient(
      { db: client.db, settings, slackFetch: slack.fetch },
      resolved,
    );
    const posted = await bot.postMessage({
      operationId: crypto.randomUUID(),
      channelId: "C_MEMBER",
      text: "Approval pending",
    });
    const update = {
      operationId: crypto.randomUUID(),
      channelId: posted.channelId,
      timestamp: posted.timestamp,
      text: "Approved once",
      blocks: [
        { type: "section" as const, text: { type: "mrkdwn" as const, text: "Approved once" } },
        {
          type: "actions" as const,
          block_id: "follow-up-choice",
          elements: ["first", "second"].map((value) => ({
            type: "button" as const,
            action_id: "opengeni.human_input.select",
            value,
            text: { type: "plain_text" as const, text: value },
          })),
        },
      ],
    };
    const first = await bot.updateMessage(update);
    expect(await bot.updateMessage(update)).toEqual(first);
    expect(slack.calls.filter((call) => call.method === "chat.update")).toHaveLength(1);
    const sent = slack.calls.find((call) => call.method === "chat.update")!;
    const wire = JSON.parse(sent.blocks!);
    expect(wire).toHaveLength(3);
    expect(wire.slice(1).map((block: { elements: unknown[] }) => block.elements.length)).toEqual([
      1, 1,
    ]);
    expect(update.blocks[1]!.elements).toHaveLength(2);
    await expect(bot.updateMessage({ ...update, text: "Rejected" })).rejects.toThrow(
      "already bound",
    );
    const [operation] = await shared!.admin<
      Array<{ status: string; attempt_count: number; slack_message_timestamp: string }>
    >`
      select status, attempt_count, slack_message_timestamp
      from slack_bot_update_operations
      where workspace_id = ${workspace.workspaceId}
        and connection_id = ${connected.body.connection.id}
        and operation_id = ${update.operationId}`;
    expect(operation).toEqual({
      status: "completed",
      attempt_count: 1,
      slack_message_timestamp: posted.timestamp,
    });
  });

  test("cancels Memory delivery when an eligible channel becomes Slack Connect before posting", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const connected = await connectBot(workspace, slack.fetch);
    const connection = await getConnectionMetadata(
      client.db,
      workspace.workspaceId,
      connected.body.connection.id,
      null,
    );
    const resolved = await resolveSlackBotConnectionForTool({
      db: client.db,
      grant: {
        ...workspace,
        subjectId: "subject-a",
        permissions: ["connections:read"],
        metadata: {},
      },
      sessionId: null,
      requestedConnectionId: connection!.id,
    });
    const bot = createOpenGeniSlackBotClient(
      { db: client.db, settings, slackFetch: slack.fetch },
      resolved,
    );

    expect(await bot.verifyChannelAccess("C_MEMBER")).toMatchObject({
      isMember: true,
      isArchived: false,
      isShared: false,
      isExternallyShared: false,
      isOrgShared: false,
    });
    await createMemorySlackPublicationConfiguration(client.db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      expectedRevision: 0,
      enabled: true,
      connectionId: connection!.id,
      slackTeamId: "T_OPEN_GENI",
      slackChannelId: "C_MEMBER",
      slackChannelName: "general",
      autoImportances: ["major"],
      reviewImportances: ["normal"],
      subjectId: "subject-a",
    });
    const sourceId = crypto.randomUUID();
    const enqueued = await enqueueMemorySlackPublication(client.db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      sourceType: "workspace_memory",
      sourceId,
      sourceVersion: "1",
      sourceIdempotencyKey: `slack-connect-drift:${sourceId}`,
      projection: {
        summary: "This publication must remain inside the configured Slack workspace.",
        changeKind: "created",
      },
      importance: "major",
      deliveryMode: "auto",
      actor: { kind: "human", subjectId: "subject-a" },
    });
    if (enqueued.kind !== "enqueued") throw new Error("expected a newly enqueued publication");
    const operationId = enqueued.publication.receipts[0]?.operationId;
    expect(operationId).toMatch(/^[0-9a-f-]{36}$/);
    slack.setMemberChannelState({ isShared: true, isExternallyShared: true });

    expect(
      await drainMemorySlackPublicationsOnce({
        db: client.db,
        settings,
        slackFetch: slack.fetch,
      } as Parameters<typeof drainMemorySlackPublicationsOnce>[0]),
    ).toBe(true);
    expect(slack.calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(0);
    expect(slack.committedPosts).toHaveLength(0);
    const [publication] = await listMemorySlackPublications(client.db, workspace.workspaceId, {
      limit: 10,
    });
    expect(publication).toMatchObject({
      sourceId,
      state: "cancelled",
      attemptCount: 1,
      lastErrorCode: "slack_connect_unsupported",
      slackMessageTimestamp: null,
      deliveredAt: null,
      terminalAt: expect.any(String),
    });
    expect(publication?.receipts.at(-1)).toMatchObject({
      kind: "cancelled",
      state: "cancelled",
      attemptNumber: 1,
      actorKind: "service",
      actorSubjectId: "memory-slack-delivery",
      operationId,
      errorCode: "slack_connect_unsupported",
      slackChannelId: null,
      slackMessageTimestamp: null,
    });
    expect(
      await getSlackBotPostOperation(
        client.db,
        workspace.workspaceId,
        connection!.id,
        operationId!,
      ),
    ).toMatchObject({
      status: "pending",
      claimHolderId: null,
      attemptCount: 1,
      lastFailureCode: "slack_connect_unsupported",
      slackMessageTimestamp: null,
    });
  });

  test("reconciles ambiguous delete outcomes without blindly issuing chat.delete twice", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack({ loseFirstDeleteResponse: true });
    const connected = await connectBot(workspace, slack.fetch);
    const resolved = await resolveSlackBotConnectionForTool({
      db: client.db,
      grant: {
        ...workspace,
        subjectId: "subject-a",
        permissions: ["connections:read"],
        metadata: {},
      },
      sessionId: null,
      requestedConnectionId: connected.body.connection.id,
    });
    const bot = createOpenGeniSlackBotClient(
      { db: client.db, settings, slackFetch: slack.fetch },
      resolved,
    );
    const operationId = crypto.randomUUID();
    const request = { operationId, channelId: "C_MEMBER", timestamp: "3.000" };

    await expect(bot.deleteMessage(request)).rejects.toThrow("transport_error");
    expect(slack.committedDeletes).toContain("C_MEMBER:3.000");
    expect(
      await getSlackBotDeleteOperation(
        client.db,
        workspace.workspaceId,
        connected.body.connection.id,
        operationId,
      ),
    ).toMatchObject({
      status: "outcome_unknown",
      claimHolderId: null,
      attemptCount: 1,
      principalType: "subject",
      principalId: "subject-a",
      toolName: "slack_bot_delete_message",
    });

    const retried = await bot.deleteMessage(request);
    expect(retried).toMatchObject({
      channelId: "C_MEMBER",
      timestamp: "3.000",
      deleted: true,
      receipt: { operationId, operation: "message.delete" },
    });
    expect(slack.calls.filter((call) => call.method === "chat.delete")).toHaveLength(1);
    expect(slack.calls.filter((call) => call.method === "chat.getPermalink")).toHaveLength(1);

    const replay = await bot.deleteMessage(request);
    expect(replay).toEqual(retried);
    expect(slack.calls.filter((call) => call.method === "chat.delete")).toHaveLength(1);
    expect(slack.calls.filter((call) => call.method === "chat.getPermalink")).toHaveLength(1);
    expect(
      await getSlackBotDeleteOperation(
        client.db,
        workspace.workspaceId,
        connected.body.connection.id,
        operationId,
      ),
    ).toMatchObject({ status: "completed", attemptCount: 2 });

    await expect(bot.deleteMessage({ ...request, timestamp: "4.000" })).rejects.toThrow(
      "already bound",
    );
    const resolvedForOtherSubject = await resolveSlackBotConnectionForTool({
      db: client.db,
      grant: {
        ...workspace,
        subjectId: "subject-b",
        permissions: ["connections:read"],
        metadata: {},
      },
      sessionId: null,
      requestedConnectionId: connected.body.connection.id,
    });
    const otherSubjectBot = createOpenGeniSlackBotClient(
      { db: client.db, settings, slackFetch: slack.fetch },
      resolvedForOtherSubject,
    );
    await expect(otherSubjectBot.deleteMessage(request)).rejects.toThrow("already bound");

    const audits = await shared!.admin<Array<{ metadata: Record<string, unknown> }>>`
      select metadata from audit_events
      where workspace_id = ${workspace.workspaceId}
        and action = 'slack_bot.message.delete'
        and metadata->>'operationId' = ${operationId}
      order by occurred_at, id`;
    expect(audits.filter((audit) => audit.metadata.outcome === "succeeded")).toHaveLength(1);
    expect(audits.filter((audit) => audit.metadata.outcome === "ambiguous")).toHaveLength(1);
  });

  test("preserves reconcile state across pre-reconciliation failures", async () => {
    if (!available) return;
    for (const failure of ["headers", "member"] as const) {
      const workspace = await freshWorkspace();
      const slack = fakeSlack({
        teamId: `T_RECONCILE_${failure.toUpperCase()}`,
        loseFirstDeleteResponse: true,
      });
      const connected = await connectBot(workspace, slack.fetch);
      const resolved = await resolveSlackBotConnectionForTool({
        db: client.db,
        grant: {
          ...workspace,
          subjectId: "subject-a",
          permissions: ["connections:read"],
          metadata: {},
        },
        sessionId: null,
        requestedConnectionId: connected.body.connection.id,
      });
      const bot = createOpenGeniSlackBotClient(
        { db: client.db, settings, slackFetch: slack.fetch },
        resolved,
      );
      const operationId = crypto.randomUUID();
      const request = {
        operationId,
        channelId: "C_MEMBER",
        timestamp: "3.500",
      };

      await expect(bot.deleteMessage(request)).rejects.toThrow("transport_error");
      expect(
        await getSlackBotDeleteOperation(
          client.db,
          workspace.workspaceId,
          connected.body.connection.id,
          operationId,
        ),
      ).toMatchObject({
        status: "outcome_unknown",
        claimHolderId: null,
        attemptCount: 1,
      });
      expect(slack.committedDeletes).toContain("C_MEMBER:3.500");

      if (failure === "headers") {
        const connection = await getConnectionMetadata(
          client.db,
          workspace.workspaceId,
          connected.body.connection.id,
          null,
        );
        if (!connection) throw new Error("expected connected Slack bot fixture");
        expect(
          await setConnectionStatus(
            client.db,
            workspace.workspaceId,
            "needs_reauth",
            "reconcile_headers_fixture",
            { id: connection.id, version: connection.version, subjectId: null },
          ),
        ).toBe(true);
      } else {
        slack.failNextMemberChannelCheck();
      }

      await expect(bot.deleteMessage(request)).rejects.toThrow();
      expect(
        await getSlackBotDeleteOperation(
          client.db,
          workspace.workspaceId,
          connected.body.connection.id,
          operationId,
        ),
      ).toMatchObject({
        status: "outcome_unknown",
        claimHolderId: null,
        attemptCount: 2,
      });

      if (failure === "headers") {
        const connection = await getConnectionMetadata(
          client.db,
          workspace.workspaceId,
          connected.body.connection.id,
          null,
        );
        if (!connection) throw new Error("expected connected Slack bot fixture");
        expect(
          await setConnectionStatus(client.db, workspace.workspaceId, "active", null, {
            id: connection.id,
            version: connection.version,
            subjectId: null,
          }),
        ).toBe(true);
      }

      let completionBot = bot;
      let expectedAttempts = 3;
      if (failure === "headers") {
        const callsBeforeStaleRetry = slack.calls.length;
        await expect(bot.deleteMessage(request)).rejects.toThrow(/authority changed/);
        expect(slack.calls).toHaveLength(callsBeforeStaleRetry);
        const refreshed = await resolveSlackBotConnectionForTool({
          db: client.db,
          grant: {
            ...workspace,
            subjectId: "subject-a",
            permissions: ["connections:read"],
            metadata: {},
          },
          sessionId: null,
          requestedConnectionId: connected.body.connection.id,
        });
        completionBot = createOpenGeniSlackBotClient(
          { db: client.db, settings, slackFetch: slack.fetch },
          refreshed,
        );
        expectedAttempts = 4;
      }
      await expect(completionBot.deleteMessage(request)).resolves.toMatchObject({
        deleted: true,
      });
      expect(slack.calls.filter((call) => call.method === "chat.getPermalink")).toHaveLength(1);
      expect(slack.calls.filter((call) => call.method === "chat.delete")).toHaveLength(1);
      expect(
        await getSlackBotDeleteOperation(
          client.db,
          workspace.workspaceId,
          connected.body.connection.id,
          operationId,
        ),
      ).toMatchObject({ status: "completed", attemptCount: expectedAttempts });
    }
  });

  test("rechecks an unknown but uncommitted delete before one safe retry", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack({ loseFirstDeleteBeforeCommit: true });
    const connected = await connectBot(workspace, slack.fetch);
    const resolved = await resolveSlackBotConnectionForTool({
      db: client.db,
      grant: {
        ...workspace,
        subjectId: "subject-a",
        permissions: ["connections:read"],
        metadata: {},
      },
      sessionId: null,
      requestedConnectionId: connected.body.connection.id,
    });
    const bot = createOpenGeniSlackBotClient(
      { db: client.db, settings, slackFetch: slack.fetch },
      resolved,
    );
    const request = {
      operationId: crypto.randomUUID(),
      channelId: "C_MEMBER",
      timestamp: "5.000",
    };
    await expect(bot.deleteMessage(request)).rejects.toThrow("transport_error");
    expect(slack.committedDeletes).not.toContain("C_MEMBER:5.000");
    await expect(bot.deleteMessage(request)).resolves.toMatchObject({
      deleted: true,
    });
    expect(slack.calls.filter((call) => call.method === "chat.getPermalink")).toHaveLength(1);
    expect(slack.calls.filter((call) => call.method === "chat.delete")).toHaveLength(2);
    expect(slack.committedDeletes).toContain("C_MEMBER:5.000");
  });

  test("keeps bot-owned-only deletion failures non-completed and retryable", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack({ deleteErrorCode: "cant_delete_message" });
    const connected = await connectBot(workspace, slack.fetch);
    const resolved = await resolveSlackBotConnectionForTool({
      db: client.db,
      grant: {
        ...workspace,
        subjectId: "subject-a",
        permissions: ["connections:read"],
        metadata: {},
      },
      sessionId: null,
      requestedConnectionId: connected.body.connection.id,
    });
    const bot = createOpenGeniSlackBotClient(
      { db: client.db, settings, slackFetch: slack.fetch },
      resolved,
    );
    const operationId = crypto.randomUUID();
    await expect(
      bot.deleteMessage({
        operationId,
        channelId: "C_MEMBER",
        timestamp: "6.000",
      }),
    ).rejects.toThrow("cant_delete_message");
    expect(
      await getSlackBotDeleteOperation(
        client.db,
        workspace.workspaceId,
        connected.body.connection.id,
        operationId,
      ),
    ).toMatchObject({
      status: "pending",
      lastFailureCode: "cant_delete_message",
    });
  });

  test("fences in-flight delete claims by tenant, principal, connection, tool, and request", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const connected = await connectBot(workspace, fakeSlack().fetch);
    const otherConnection = await connectBot(
      workspace,
      fakeSlack({
        teamId: `T_OTHER_${crypto.randomUUID().slice(0, 8)}`,
        botId: "B_OTHER",
        botUserId: "U_OTHER",
      }).fetch,
    );
    expect(otherConnection.response.headers.get("location")).toContain("slack=connected");
    const operationId = crypto.randomUUID();
    const firstHolder = crypto.randomUUID();
    const baseClaim = {
      ...workspace,
      connectionId: connected.body.connection.id,
      operationId,
      principalType: "subject" as const,
      principalId: "subject-a",
      toolName: "slack_bot_delete_message" as const,
      channelId: "C_MEMBER",
      messageTimestamp: "7.000",
      requestDigest: "b".repeat(64),
      claimLeaseMs: 30_000,
    };
    expect(
      await claimSlackBotDeleteOperation(client.db, {
        ...baseClaim,
        claimHolderId: firstHolder,
      }),
    ).toMatchObject({ kind: "claimed", operation: { attemptCount: 1 } });
    expect(
      await claimSlackBotDeleteOperation(client.db, {
        ...baseClaim,
        claimHolderId: crypto.randomUUID(),
      }),
    ).toMatchObject({ kind: "in_progress" });
    // A person's delete matches the row on its request fields, whatever spelling
    // of the operationId produced the stored digest.
    expect(
      await claimSlackBotDeleteOperation(client.db, {
        ...baseClaim,
        requestDigest: "c".repeat(64),
        claimHolderId: crypto.randomUUID(),
      }),
    ).toEqual({ kind: "conflict" });
    expect(
      await claimSlackBotDeleteOperation(client.db, {
        ...baseClaim,
        requestDigest: "c".repeat(64),
        matchRequestFields: true,
        claimHolderId: crypto.randomUUID(),
      }),
    ).toMatchObject({ kind: "in_progress" });
    expect(
      await claimSlackBotDeleteOperation(client.db, {
        ...baseClaim,
        messageTimestamp: "8.000",
        matchRequestFields: true,
        claimHolderId: crypto.randomUUID(),
      }),
    ).toEqual({ kind: "conflict" });
    expect(
      await claimSlackBotDeleteOperation(client.db, {
        ...baseClaim,
        principalId: "subject-b",
        claimHolderId: crypto.randomUUID(),
      }),
    ).toEqual({ kind: "conflict" });
    expect(
      await claimSlackBotDeleteOperation(client.db, {
        ...baseClaim,
        toolName: "different_tool" as never,
        claimHolderId: crypto.randomUUID(),
      }),
    ).toEqual({ kind: "conflict" });
    expect(
      await claimSlackBotDeleteOperation(client.db, {
        ...baseClaim,
        connectionId: otherConnection.body.connection.id,
        claimHolderId: crypto.randomUUID(),
      }),
    ).toEqual({ kind: "conflict" });

    const otherWorkspace = await freshWorkspace();
    expect(
      await claimSlackBotDeleteOperation(client.db, {
        ...baseClaim,
        ...otherWorkspace,
        claimHolderId: crypto.randomUUID(),
      }),
    ).toEqual({ kind: "connection_not_found" });
    expect(
      await getSlackBotDeleteOperation(
        client.db,
        otherWorkspace.workspaceId,
        connected.body.connection.id,
        operationId,
      ),
    ).toBeNull();

    expect(
      await markSlackBotDeleteOperationProviderStarted(client.db, {
        ...workspace,
        connectionId: connected.body.connection.id,
        operationId,
        claimHolderId: firstHolder,
      }),
    ).toBe(true);
    await shared!.admin`
      update slack_bot_delete_operations
      set claim_expires_at = now() - interval '1 second'
      where workspace_id = ${workspace.workspaceId}
        and operation_id = ${operationId}`;
    const reclaimHolder = crypto.randomUUID();
    expect(
      await claimSlackBotDeleteOperation(client.db, {
        ...baseClaim,
        claimHolderId: reclaimHolder,
      }),
    ).toMatchObject({ kind: "reconcile", operation: { attemptCount: 2 } });
    expect(
      await releaseSlackBotDeleteOperationClaim(client.db, {
        ...workspace,
        connectionId: connected.body.connection.id,
        operationId,
        claimHolderId: reclaimHolder,
        outcomeUnknown: true,
        failureCode: "reconcile_fixture",
      }),
    ).toBe(true);
  });

  test("reconciles an expired provider-started post claim and keeps rows tenant-isolated", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const connected = await connectBot(workspace, fakeSlack().fetch);
    const operationId = crypto.randomUUID();
    const firstHolder = crypto.randomUUID();
    const first = await claimSlackBotPostOperation(client.db, {
      ...workspace,
      connectionId: connected.body.connection.id,
      operationId,
      targetKind: "channel",
      targetId: "C_MEMBER",
      requestDigest: "a".repeat(64),
      claimHolderId: firstHolder,
      claimLeaseMs: 30_000,
    });
    expect(first).toMatchObject({
      kind: "claimed",
      operation: { attemptCount: 1 },
    });
    const otherWorkspace = await freshWorkspace();
    expect(
      await getSlackBotPostOperation(
        client.db,
        otherWorkspace.workspaceId,
        connected.body.connection.id,
        operationId,
      ),
    ).toBeNull();
    expect(
      await claimSlackBotPostOperation(client.db, {
        ...otherWorkspace,
        connectionId: connected.body.connection.id,
        operationId,
        targetKind: "channel",
        targetId: "C_MEMBER",
        requestDigest: "a".repeat(64),
        claimHolderId: crypto.randomUUID(),
        claimLeaseMs: 30_000,
      }),
    ).toEqual({ kind: "connection_not_found" });

    const secondHolder = crypto.randomUUID();
    expect(
      await claimSlackBotPostOperation(client.db, {
        ...workspace,
        connectionId: connected.body.connection.id,
        operationId,
        targetKind: "channel",
        targetId: "C_MEMBER",
        requestDigest: "a".repeat(64),
        claimHolderId: secondHolder,
        claimLeaseMs: 30_000,
      }),
    ).toMatchObject({ kind: "in_progress" });
    expect(
      await markSlackBotPostOperationProviderStarted(client.db, {
        ...workspace,
        connectionId: connected.body.connection.id,
        operationId,
        claimHolderId: firstHolder,
      }),
    ).toBe(true);
    await shared!.admin`
      update slack_bot_post_operations
      set claim_expires_at = now() - interval '1 second'
      where workspace_id = ${workspace.workspaceId}
        and operation_id = ${operationId}`;
    const reclaimed = await claimSlackBotPostOperation(client.db, {
      ...workspace,
      connectionId: connected.body.connection.id,
      operationId,
      targetKind: "channel",
      targetId: "C_MEMBER",
      requestDigest: "a".repeat(64),
      claimHolderId: secondHolder,
      claimLeaseMs: 30_000,
    });
    expect(reclaimed).toMatchObject({
      kind: "reconcile",
      operation: {
        status: "outcome_unknown",
        claimMode: "reconcile",
        attemptCount: 2,
        clientMessageId: operationId,
      },
    });
    expect(
      await releaseSlackBotPostOperationClaim(client.db, {
        ...workspace,
        connectionId: connected.body.connection.id,
        operationId,
        claimHolderId: secondHolder,
        outcomeUnknown: true,
        failureCode: "crash_fixture_reconciled",
      }),
    ).toBe(true);
  });

  test("changed content takes over a post Slack was never asked to send and only reconciles one it was", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const connected = await connectBot(workspace, fakeSlack().fetch);
    const operation = {
      ...workspace,
      connectionId: connected.body.connection.id as string,
      operationId: crypto.randomUUID(),
    };
    const claim = (digest: string, claimHolderId: string, options = {}) =>
      claimSlackBotPostOperation(client.db, {
        ...operation,
        targetKind: "channel",
        targetId: "C_MEMBER",
        requestDigest: digest.repeat(64),
        claimHolderId,
        claimLeaseMs: 30_000,
        ...options,
      });
    const expire = () => shared!.admin`
      update slack_bot_post_operations set claim_expires_at = now() - interval '1 second'
      where workspace_id = ${operation.workspaceId} and operation_id = ${operation.operationId}`;
    const started = (claimHolderId: string) =>
      markSlackBotPostOperationProviderStarted(client.db, { ...operation, claimHolderId });
    const changed = { acceptChangedContent: true };
    const [first, second, third] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];

    expect(await claim("a", first)).toMatchObject({ kind: "claimed" });
    // The first attempt still holds the post, so it is left alone.
    expect(await claim("b", second, changed)).toMatchObject({
      kind: "in_progress",
      operation: { requestDigest: "a".repeat(64), claimHolderId: first },
    });
    await expire();
    expect(await claim("b", second)).toEqual({ kind: "conflict" });
    expect(await claim("b", second, { ...changed, targetId: "C_OTHER" })).toEqual({
      kind: "conflict",
    });
    expect(await claim("b", second, changed)).toMatchObject({
      kind: "claimed",
      operation: { requestDigest: "b".repeat(64), claimMode: "send" },
    });
    // The attempt that lost its claim can no longer send.
    expect(await started(first)).toBe(false);
    expect(await started(second)).toBe(true);
    await expire();
    expect(await claim("c", third, changed)).toMatchObject({
      kind: "reconcile",
      operation: { requestDigest: "b".repeat(64), status: "outcome_unknown" },
    });
  });

  test("rolls back completion when the success audit fails, then converges on retry", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const connected = await connectBot(workspace, slack.fetch);
    const connection = await getConnectionMetadata(
      client.db,
      workspace.workspaceId,
      connected.body.connection.id,
      null,
    );
    const resolved = await resolveSlackBotConnectionForTool({
      db: client.db,
      grant: {
        ...workspace,
        subjectId: "subject-a",
        permissions: ["connections:read"],
        metadata: {},
      },
      sessionId: null,
      requestedConnectionId: connection!.id,
    });
    const bot = createOpenGeniSlackBotClient(
      { db: client.db, settings, slackFetch: slack.fetch },
      resolved,
    );
    const operationId = crypto.randomUUID();
    const suffix = operationId.replaceAll("-", "");
    const functionName = `opengeni_test_fail_slack_audit_${suffix}`;
    const triggerName = `opengeni_test_fail_slack_audit_${suffix}`;
    await shared!.admin.unsafe(`
      create function ${functionName}() returns trigger language plpgsql as $$
      begin
        if new.action = 'slack_bot.message.post'
          and new.metadata->>'operationId' = '${operationId}'
          and new.metadata->>'outcome' = 'succeeded'
        then
          raise exception 'fixture success audit failure';
        end if;
        return new;
      end;
      $$;
      create trigger ${triggerName}
        before insert on audit_events
        for each row execute function ${functionName}();
    `);
    const post = {
      operationId,
      channelId: "C_MEMBER",
      text: "audit rollback fixture",
    };
    try {
      await expect(bot.postMessage(post)).rejects.toThrow();
    } finally {
      await shared!.admin.unsafe(`
        drop trigger if exists ${triggerName} on audit_events;
        drop function if exists ${functionName}();
      `);
    }
    expect(slack.committedPosts).toHaveLength(1);
    expect(
      await getSlackBotPostOperation(client.db, workspace.workspaceId, connection!.id, operationId),
    ).toMatchObject({ status: "outcome_unknown", claimHolderId: null });

    const retried = await bot.postMessage(post);
    expect(retried.receipt).toMatchObject({
      operationId,
      clientMessageId: operationId,
    });
    expect(slack.committedPosts).toHaveLength(1);
    expect(slack.calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
    expect(slack.calls.filter((call) => call.method === "conversations.history")).toHaveLength(1);
    const [successCount] = await shared!.admin<Array<{ count: number }>>`
      select count(*)::int as count from audit_events
      where workspace_id = ${workspace.workspaceId}
        and action = 'slack_bot.message.post'
        and metadata->>'operationId' = ${operationId}
        and metadata->>'outcome' = 'succeeded'`;
    expect(successCount?.count).toBe(1);
    expect(JSON.stringify(retried)).not.toContain("audit rollback fixture");
  });

  test("preserves verified Slack bot proof across fenced destination transitions", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const slack = fakeSlack();
    const connected = await connectBot(workspace, slack.fetch);
    const connectionId = connected.body.connection.id;
    const endpoint = `/v1/workspaces/${workspace.workspaceId}/connections/${connectionId}`;
    // The workspace bot is workspace configuration: a Member with only
    // connections:write cannot repoint it, even to their own destination.
    const memberAuthorization = await bearer(workspace, "subject-a", ["connections:write"]);
    const writeAuthorization = await bearer(workspace, "subject-a", [
      "connections:write",
      "capabilities:manage",
    ]);
    const before = await getConnectionMetadata(
      client.db,
      workspace.workspaceId,
      connectionId,
      null,
    );
    expect(before).toMatchObject({ version: 1, verifiedInstallVersion: 1 });
    expect(before?.verifiedInstallAt).not.toBeNull();
    if (!before?.verifiedInstallAt) throw new Error("expected verified Slack bot fixture");

    const memberDenied = await app(slack.fetch).request(endpoint, {
      method: "PATCH",
      headers: { authorization: memberAuthorization, "content-type": "application/json" },
      body: JSON.stringify({
        metadata: { documentDestination: { authorityKind: "personal", collectionId: null } },
      }),
    });
    expect(memberDenied.status).toBe(403);
    expect(await memberDenied.text()).toContain("capabilities:manage");

    const personal = await app(slack.fetch).request(endpoint, {
      method: "PATCH",
      headers: {
        authorization: writeAuthorization,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        metadata: {
          documentDestination: { authorityKind: "personal", collectionId: null },
        },
      }),
    });
    expect(personal.status).toBe(200);
    const afterPersonal = await getConnectionMetadata(
      client.db,
      workspace.workspaceId,
      connectionId,
      null,
    );
    expect(afterPersonal).toMatchObject({ version: 2, verifiedInstallVersion: 2 });
    expect(afterPersonal?.verifiedInstallAt).toBe(before.verifiedInstallAt);
    expect(afterPersonal?.metadata.documentDestination).toEqual({
      authorityKind: "personal",
      authorityAccountId: workspace.accountId,
      authorityWorkspaceId: workspace.workspaceId,
      authoritySubjectId: "subject-a",
      collectionId: null,
    });

    const resolvedAfterPersonal = await resolveSlackBotConnectionForTool({
      db: client.db,
      grant: {
        ...workspace,
        subjectId: "subject-a",
        permissions: ["connections:read"],
        metadata: {},
      },
      sessionId: null,
      requestedConnectionId: connectionId,
    });
    expect(resolvedAfterPersonal.connection).toMatchObject({ id: connectionId, version: 2 });

    const reinstallSelection = await startBotInstall(workspace, slack.fetch, connectionId);
    expect(reinstallSelection.response.status).toBe(200);
    expect(reinstallSelection.state).not.toBeNull();

    const rejectedGenericMutation = await app(slack.fetch).request(endpoint, {
      method: "PATCH",
      headers: {
        authorization: writeAuthorization,
        "content-type": "application/json",
      },
      body: JSON.stringify({ metadata: { label: "must not bypass the reserved bot guard" } }),
    });
    expect(rejectedGenericMutation.status).toBe(422);
    expect(
      await getConnectionMetadata(client.db, workspace.workspaceId, connectionId, null),
    ).toMatchObject({ version: 2, verifiedInstallVersion: 2 });

    const deniedWorkspace = await app(slack.fetch).request(endpoint, {
      method: "PATCH",
      headers: {
        authorization: writeAuthorization,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        metadata: {
          documentDestination: { authorityKind: "workspace", collectionId: null },
        },
      }),
    });
    expect(deniedWorkspace.status).toBe(403);

    await shared!.admin`
      update workspace_memberships
      set permissions = ${shared!.admin.json([
        "connections:read",
        "connections:write",
        "workspace:admin",
      ])}
      where workspace_id = ${workspace.workspaceId}
        and subject_id = 'subject-a'`;
    const adminAuthorization = await bearer(workspace, "subject-a", [
      "connections:write",
      "workspace:admin",
    ]);
    const allowedWorkspace = await app(slack.fetch).request(endpoint, {
      method: "PATCH",
      headers: {
        authorization: adminAuthorization,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        metadata: {
          documentDestination: { authorityKind: "workspace", collectionId: null },
        },
      }),
    });
    expect(allowedWorkspace.status).toBe(200);
    const persisted = await getConnectionMetadata(
      client.db,
      workspace.workspaceId,
      connectionId,
      null,
    );
    expect(persisted).toMatchObject({ version: 3, verifiedInstallVersion: 3 });
    expect(persisted?.verifiedInstallAt).toBe(before.verifiedInstallAt);
    expect(persisted?.metadata.documentDestination).toEqual({
      authorityKind: "workspace",
      authorityAccountId: workspace.accountId,
      authorityWorkspaceId: workspace.workspaceId,
      authoritySubjectId: null,
      collectionId: null,
    });
    if (!persisted) throw new Error("expected persisted Slack bot destination");

    const personalRaceMetadata = {
      ...persisted.metadata,
      documentDestination: {
        authorityKind: "personal",
        authorityAccountId: workspace.accountId,
        authorityWorkspaceId: workspace.workspaceId,
        authoritySubjectId: "subject-a",
        collectionId: null,
      },
    };
    const workspaceRaceMetadata = {
      ...persisted.metadata,
      documentDestination: {
        authorityKind: "workspace",
        authorityAccountId: workspace.accountId,
        authorityWorkspaceId: workspace.workspaceId,
        authoritySubjectId: null,
        collectionId: null,
      },
    };
    const [firstRace, secondRace] = await Promise.all([
      updateSlackBotDocumentDestination(client.db, {
        ...workspace,
        connectionId,
        visibleToSubjectId: "subject-a",
        expectedVersion: persisted.version,
        metadata: personalRaceMetadata,
        updatedBySubjectId: "subject-a",
      }),
      updateSlackBotDocumentDestination(client.db, {
        ...workspace,
        connectionId,
        visibleToSubjectId: "subject-a",
        expectedVersion: persisted.version,
        metadata: workspaceRaceMetadata,
        updatedBySubjectId: "subject-a",
      }),
    ]);
    expect([firstRace, secondRace].filter((result) => result !== null)).toHaveLength(1);
    expect([firstRace, secondRace].filter((result) => result === null)).toHaveLength(1);
    const afterRace = await getConnectionMetadata(
      client.db,
      workspace.workspaceId,
      connectionId,
      null,
    );
    expect(afterRace).toMatchObject({ version: 4, verifiedInstallVersion: 4 });
    expect(afterRace?.verifiedInstallAt).toBe(before.verifiedInstallAt);
    expect(afterRace?.metadata.documentDestination).toEqual(
      firstRace !== null
        ? personalRaceMetadata.documentDestination
        : workspaceRaceMetadata.documentDestination,
    );

    const stale = await updateSlackBotDocumentDestination(client.db, {
      ...workspace,
      connectionId,
      visibleToSubjectId: "subject-a",
      expectedVersion: persisted.version,
      metadata: persisted.metadata,
      updatedBySubjectId: "subject-a",
    });
    expect(stale).toBeNull();
    expect(
      await getConnectionMetadata(client.db, workspace.workspaceId, connectionId, null),
    ).toMatchObject({
      version: 4,
      verifiedInstallVersion: 4,
      metadata: { documentDestination: afterRace?.metadata.documentDestination },
    });

    expect(
      (
        await resolveSlackBotConnectionForTool({
          db: client.db,
          grant: {
            ...workspace,
            subjectId: "subject-a",
            permissions: ["connections:read"],
            metadata: {},
          },
          sessionId: null,
          requestedConnectionId: connectionId,
        })
      ).connection,
    ).toMatchObject({ id: connectionId, version: 4 });

    // The destination UI moved from the capabilities route into the Slack
    // integration adapter when every integration adopted the shared sheet.
    const slackAdapterSource = await Bun.file(
      new URL("../../web/src/components/capabilities/use-slack-integration.tsx", import.meta.url),
    ).text();
    expect(slackAdapterSource).toContain("Slack knowledge destination");
    expect(slackAdapterSource).toContain("slackBotPersistableDestinationAuthority");
    expect(slackAdapterSource).toContain("collectionId: null");
    expect(slackAdapterSource).toContain("saveDestination");
  });
});

describe("scheduled task posting to a fixed Slack channel", () => {
  const TASK_CHANNEL = "C0SCHED01";

  async function scheduledPostingFixture(slack: ReturnType<typeof fakeSlack>) {
    const workspace = await freshWorkspace();
    const connected = await connectBot(workspace, slack.fetch);
    const connection = await getConnectionMetadata(
      client.db,
      workspace.workspaceId,
      connected.body.connection.id,
      null,
    );
    if (!connection) throw new Error("expected connected Slack bot fixture");
    const task = await createScheduledTask(client.db, {
      ...workspace,
      name: "Daily Slack summary",
      status: "active",
      schedule: { type: "interval", everySeconds: 3_600 },
      temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
      runMode: "new_session_per_run",
      overlapPolicy: "skip",
      agentConfig: {
        prompt: "Post the daily summary",
        resources: [],
        tools: [],
        metadata: {},
        slackBotConnectionId: connection.id,
        slackBotChannelId: TASK_CHANNEL,
      },
      metadata: {},
    });
    const runId = crypto.randomUUID();
    const session = await createSession(client.db, {
      ...workspace,
      initialMessage: "Post the daily summary",
      resources: [],
      metadata: {
        scheduledTaskId: task.id,
        scheduledTaskRunId: runId,
        [OPENGENI_SLACK_BOT_SESSION_METADATA_KEY]: connection.id,
      },
      createdBy: { kind: "service", subjectId: "scheduler" },
      createdByContext: {
        label: "OpenGeni scheduler",
        scheduledTaskId: task.id,
        scheduledTaskRunId: runId,
      },
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const grant = {
      ...workspace,
      subjectId: "worker:first-party-mcp",
      permissions: ["connections:read"],
      principalKind: "agent_attempt",
      metadata: { sessionId: session.id },
    } as AccessGrant;
    return { workspace, connection, task, session, grant };
  }

  test("a channel cleared during membership preflight blocks the physical post", async () => {
    if (!available) throw new Error("PostgreSQL required");
    const slack = fakeSlack({ extraMemberChannels: [TASK_CHANNEL] });
    const { workspace, task, session, grant } = await scheduledPostingFixture(slack);
    const prepared = await prepareScheduledSlackBotPost({
      db: client.db,
      grant,
      sessionId: session.id,
      text: "Do not redirect",
    });
    const changingFetch: typeof fetch = async (input, init) => {
      const response = await slack.fetch(input, init);
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (url.pathname.endsWith("/conversations.info")) {
        await shared!
          .admin`update scheduled_tasks set agent_config=agent_config-'slackBotChannelId' where id=${task.id} and workspace_id=${workspace.workspaceId}`;
      }
      return response;
    };
    await expect(
      sendScheduledSlackBotPost({
        db: client.db,
        settings,
        grant,
        sessionId: session.id,
        messageId: prepared.messageId,
        slackFetch: changingFetch,
      }),
    ).rejects.toThrow("no one has chosen");
    expect(slack.committedPosts).toHaveLength(0);
  });

  test("a run posts to the task's channel once, even when a send is retried", async () => {
    if (!available) return;
    const slack = fakeSlack({ extraMemberChannels: [TASK_CHANNEL], loseFirstPostResponse: true });
    const { session, grant } = await scheduledPostingFixture(slack);
    grant.permissions = [];

    const prepared = await prepareScheduledSlackBotPost({
      db: client.db,
      grant,
      sessionId: session.id,
      text: "Daily summary: all green",
    });
    expect(prepared).toMatchObject({
      identity: "workspace_bot",
      channelId: TASK_CHANNEL,
      text: "Daily summary: all green",
      sent: false,
    });
    expect(slack.calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(0);

    const send = () =>
      sendScheduledSlackBotPost({
        db: client.db,
        settings,
        grant,
        sessionId: session.id,
        messageId: prepared.messageId,
        slackFetch: slack.fetch,
      });
    // Slack commits the post but the response is lost; the retry with the same
    // prepared id reconciles the original message instead of posting again.
    await expect(send()).rejects.toThrow();
    const posted = await send();
    expect(posted).toMatchObject({ channelId: TASK_CHANNEL });
    expect(await send()).toMatchObject({ channelId: TASK_CHANNEL, timestamp: posted.timestamp });
    expect(slack.committedPosts).toEqual([
      expect.objectContaining({
        channel: TASK_CHANNEL,
        clientMessageId: prepared.messageId,
        text: "Daily summary: all green",
      }),
    ]);

    const reply = await prepareScheduledSlackBotPost({
      db: client.db,
      grant,
      sessionId: session.id,
      text: "Details in thread",
      threadTimestamp: posted.timestamp,
    });
    await sendScheduledSlackBotPost({
      db: client.db,
      settings,
      grant,
      sessionId: session.id,
      messageId: reply.messageId,
      slackFetch: slack.fetch,
    });
    expect(slack.committedPosts.at(-1)).toMatchObject({
      channel: TASK_CHANNEL,
      threadTimestamp: posted.timestamp,
    });
  });

  test("refuses other chats, other channels, and a channel changed after preparing", async () => {
    if (!available) return;
    const slack = fakeSlack({ extraMemberChannels: [TASK_CHANNEL, "C0OTHER01"] });
    const { workspace, connection, task, session, grant } = await scheduledPostingFixture(slack);

    // An ordinary chat cannot borrow the scheduler's bot routing.
    const ordinary = await createSession(client.db, {
      ...workspace,
      initialMessage: "Post somewhere",
      resources: [],
      metadata: {
        scheduledTaskId: task.id,
        scheduledTaskRunId: crypto.randomUUID(),
        [OPENGENI_SLACK_BOT_SESSION_METADATA_KEY]: connection.id,
      },
      createdBy: { kind: "subject", subjectId: "subject-a" },
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await expect(
      prepareScheduledSlackBotPost({
        db: client.db,
        grant: { ...grant, metadata: { sessionId: ordinary.id } },
        sessionId: ordinary.id,
        text: "not allowed",
      }),
    ).rejects.toThrow("not a scheduled task run");
    await expect(
      prepareScheduledSlackBotPost({ db: client.db, grant, sessionId: null, text: "no run" }),
    ).rejects.toThrow("not a scheduled task run");

    const prepared = await prepareScheduledSlackBotPost({
      db: client.db,
      grant,
      sessionId: session.id,
      text: "Prepared before the channel moved",
    });
    // A person moves the task to another channel. The saved message is not
    // redirected, and new messages follow the person's new choice.
    await shared!.admin`UPDATE scheduled_tasks
      SET agent_config = agent_config || '{"slackBotChannelId":"C0OTHER01"}'::jsonb
      WHERE id = ${task.id}`;
    await expect(
      sendScheduledSlackBotPost({
        db: client.db,
        settings,
        grant,
        sessionId: session.id,
        messageId: prepared.messageId,
        slackFetch: slack.fetch,
      }),
    ).rejects.toThrow("channel changed");
    const moved = await prepareScheduledSlackBotPost({
      db: client.db,
      grant,
      sessionId: session.id,
      text: "After the move",
    });
    expect(moved.channelId).toBe("C0OTHER01");

    // Clearing the channel stops posting at once.
    await shared!.admin`UPDATE scheduled_tasks
      SET agent_config = agent_config - 'slackBotChannelId' WHERE id = ${task.id}`;
    await expect(
      prepareScheduledSlackBotPost({ db: client.db, grant, sessionId: session.id, text: "x" }),
    ).rejects.toThrow("no one has chosen a Slack channel");
    await expect(
      sendScheduledSlackBotPost({
        db: client.db,
        settings,
        grant,
        sessionId: session.id,
        messageId: moved.messageId,
        slackFetch: slack.fetch,
      }),
    ).rejects.toThrow("no one has chosen a Slack channel");
    // A message id from another chat is never readable here.
    await expect(
      sendScheduledSlackBotPost({
        db: client.db,
        settings,
        grant: { ...grant, metadata: { sessionId: ordinary.id } },
        sessionId: ordinary.id,
        messageId: moved.messageId,
        slackFetch: slack.fetch,
      }),
    ).rejects.toThrow("not a scheduled task run");
    expect(slack.calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(0);
  });

  test("a channel change never hides that a prepared message was already posted", async () => {
    if (!available) return;
    const slack = fakeSlack({
      extraMemberChannels: [TASK_CHANNEL, "C0OTHER01"],
      loseFirstPostResponse: true,
    });
    const { task, session, grant } = await scheduledPostingFixture(slack);
    const prepare = async (text: string) =>
      await prepareScheduledSlackBotPost({ db: client.db, grant, sessionId: session.id, text });
    const send = (messageId: string) =>
      sendScheduledSlackBotPost({
        db: client.db,
        settings,
        grant,
        sessionId: session.id,
        messageId,
        slackFetch: slack.fetch,
      });

    // Slack commits the first send but its response is lost; the second one
    // completes normally.
    const interrupted = await prepare("Posted, but the response was lost");
    await expect(send(interrupted.messageId)).rejects.toThrow();
    const completed = await prepare("Posted and confirmed");
    const posted = await send(completed.messageId);
    expect(slack.committedPosts).toHaveLength(2);

    await shared!.admin`UPDATE scheduled_tasks
      SET agent_config = agent_config || '{"slackBotChannelId":"C0OTHER01"}'::jsonb
      WHERE id = ${task.id}`;
    // Replaying a confirmed send returns its original result without posting.
    expect(await send(completed.messageId)).toMatchObject({
      channelId: TASK_CHANNEL,
      timestamp: posted.timestamp,
    });
    // An interrupted send is neither retried in the old channel nor reported
    // as unsent, so the agent does not assume nothing reached Slack.
    await expect(send(interrupted.messageId)).rejects.toThrow("may already have been posted");
    expect(slack.committedPosts).toHaveLength(2);
  });

  test("setup accepts only an active, unshared channel the bot belongs to", async () => {
    if (!available) return;
    const slack = fakeSlack({ extraMemberChannels: [TASK_CHANNEL] });
    const workspace = await freshWorkspace();
    const connected = await connectBot(workspace, slack.fetch);
    const verify = (channelId: string) =>
      verifyScheduledTaskSlackChannel(
        { db: client.db, settings, slackFetch: slack.fetch },
        {
          ...workspace,
          subjectId: "subject-a",
          connectionId: connected.body.connection.id,
          channelId,
        },
      );
    await verify(TASK_CHANNEL);
    await expect(verify("C0NOTIN01")).rejects.toThrow("Invite it to the channel first");
    slack.setMemberChannelState({ isExternallyShared: true });
    await expect(verify(TASK_CHANNEL)).rejects.toThrow("not shared with another organization");
    slack.setMemberChannelState({ isExternallyShared: false });

    const response = await app(slack.fetch).request(
      `/v1/workspaces/${workspace.workspaceId}/scheduled-task-slack-channels?connectionId=${connected.body.connection.id}`,
      {
        headers: {
          authorization: await bearer(workspace, "subject-a", [
            "scheduled_tasks:manage",
            "connections:read",
            "connections:write",
          ]),
        },
      },
    );
    expect(response.status).toBe(200);
    const listed = (await response.json()) as { channels: { id: string }[] };
    // Fixture IDs with underscores are not real Slack channel IDs.
    expect(listed.channels.map((channel) => channel.id)).toEqual([TASK_CHANNEL]);

    const readOnly = await app(slack.fetch).request(
      `/v1/workspaces/${workspace.workspaceId}/scheduled-task-slack-channels?connectionId=${connected.body.connection.id}`,
      {
        headers: {
          authorization: await bearer(workspace, "subject-a", [
            "scheduled_tasks:manage",
            "connections:read",
          ]),
        },
      },
    );
    expect(readOnly.status).toBe(403);
  });
});
