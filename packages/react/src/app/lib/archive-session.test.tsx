import { beforeEach, expect, mock, test } from "bun:test";
import { OpenGeniApiError } from "@opengeni/sdk";

type Shown = {
  kind: "plain" | "success" | "error" | "warning";
  title: string;
  options?:
    | {
        toasterId?: string;
        duration?: number;
        description?: string;
        action?: { label: string; onClick: () => void };
        cancel?: { label: string };
      }
    | undefined;
};
// Every notice shown, with the options it was shown with.
const shown: Shown[] = [];
mock.module("sonner", () => ({
  toast: Object.assign(
    (title: string, options: Shown["options"]) => {
      shown.push({ kind: "plain", title, options });
      return shown.length;
    },
    {
      success: (title: string, options: Shown["options"]) => {
        shown.push({ kind: "success", title, options });
        return shown.length;
      },
      error: (title: string, options: Shown["options"]) => {
        shown.push({ kind: "error", title, options });
        return shown.length;
      },
      warning: (title: string, options: Shown["options"]) => {
        shown.push({ kind: "warning", title, options });
        return shown.length;
      },
      dismiss: () => {},
    },
  ),
}));

const {
  ARCHIVE_UNDO_MS,
  archiveActionLabel,
  neverArchiveChoice,
  neverArchivedAutomatically,
  quotedChatName,
  requestSessionArchive,
  saveNeverArchive,
} = await import("./archive-session");
const { subscribeToSessionListChanges } = await import("./session-list-invalidation");

const requests: Array<{ sessionId: string; body: unknown }> = [];
const retention: Array<{ sessionId: string; keepLive: boolean }> = [];
// Archive answers queued by a test; an empty queue archives.
const archiveAnswers: Array<Error> = [];
// False once the person has moved to another workspace.
let ownsWorkspace = true;
function appContext(permissions: string[] = ["sessions:control"]) {
  return {
    accessContext: {
      workspaceGrants: [{ workspaceId: "ws", permissions, permissionMode: "explicit" }],
    },
    captureWorkspaceInvocation: () => 1,
    ownsWorkspaceInvocation: () => ownsWorkspace,
    client: {
      updateSessionArchive: async (_workspaceId: string, sessionId: string, body: unknown) => {
        requests.push({ sessionId, body });
        const refusal = archiveAnswers.shift();
        if (refusal) throw refusal;
        return {
          id: sessionId,
          workspaceId: "ws",
          archived: (body as { archived: boolean }).archived,
        };
      },
      updateSessionRetention: async (
        _workspaceId: string,
        sessionId: string,
        body: { keepLive: boolean },
      ) => {
        retention.push({ sessionId, keepLive: body.keepLive });
        return {
          id: sessionId,
          workspaceId: "ws",
          retention: { keepLive: body.keepLive },
        };
      },
    },
  } as unknown as Parameters<typeof requestSessionArchive>[0];
}

const REFERENCE = "163bc913-264d-4d38-a0b5-2e4e955eecdb";
const KEPT_SENTENCE = 'This chat can\'t be archived. "Never archive automatically" is on.';
function blocked(
  blockers: Array<{ kind: string; sessionId: string; title?: string; reason?: string }>,
  message = KEPT_SENTENCE,
) {
  return new OpenGeniApiError(
    409,
    JSON.stringify({ code: "session_archive_blocked", message, blockers }),
    { mutation: true, correlationId: REFERENCE },
  );
}
beforeEach(() => {
  shown.length = 0;
  requests.length = 0;
  retention.length = 0;
  archiveAnswers.length = 0;
  ownsWorkspace = true;
});

/**
 * A caller like the app's: its rerun archives again straight away. Each
 * rerun's outcome (the updated chat, or what it threw) lands in `runs`.
 */
let workspaces = 0;
function caller(
  // A fresh workspace each time: what an earlier test's archive remembers
  // stays with that test.
  chat = { id: "chat", workspaceId: `ws-${++workspaces}` },
) {
  const reruns: boolean[] = [];
  const runs: Array<Promise<unknown>> = [];
  const archive = (archived: boolean): Promise<unknown> =>
    requestSessionArchive(appContext(), chat, archived, "Plan", (next) => {
      reruns.push(next);
      runs.push(archive(next).catch((error: unknown) => error));
    });
  return { reruns, runs, archive };
}

test("Archive is offered only to people who can control a chat that is not archived yet", () => {
  const chat = { workspaceId: "ws", archived: false };
  expect(archiveActionLabel(appContext(), chat)).toBe("Archive");
  expect(archiveActionLabel(appContext(), { ...chat, archived: true })).toBeNull();
  expect(archiveActionLabel(appContext(["sessions:read"]), chat)).toBeNull();
});

test("archiving shows Undo for a few seconds, says where to restore it, and Undo is the caller's", async () => {
  let undone = 0;
  const updated = await requestSessionArchive(
    appContext(),
    { id: "chat", workspaceId: "ws" },
    true,
    "Quarterly plan",
    () => (undone += 1),
  );
  expect(updated).toMatchObject({ archived: true });
  expect(requests).toEqual([{ sessionId: "chat", body: { archived: true } }]);
  expect(shown).toHaveLength(1);
  expect(shown[0]!.title).toBe("Archived “Quarterly plan”");
  expect(shown[0]!.options?.duration).toBe(ARCHIVE_UNDO_MS);
  expect(shown[0]!.options?.description).not.toContain("can't be restored");
  expect(shown[0]!.options?.description).toContain("restore it from there");
  expect(shown[0]!.options?.action?.label).toBe("Undo");
  shown[0]!.options!.action!.onClick();
  expect(undone).toBe(1);
});

test("undoing sends archived false and confirms it", async () => {
  await requestSessionArchive(appContext(), { id: "chat", workspaceId: "ws" }, false, "Plan");
  expect(requests).toEqual([{ sessionId: "chat", body: { archived: false } }]);
  expect(shown.map((notice) => [notice.kind, notice.title])).toEqual([
    ["success", "Archive undone."],
  ]);
});

test("restoring a stored chat says its content is coming back", async () => {
  const context = appContext();
  const client = (context as unknown as { client: Record<string, unknown> }).client;
  client.updateSessionArchive = async (_workspaceId: string, sessionId: string, body: unknown) => {
    requests.push({ sessionId, body });
    return {
      id: sessionId,
      workspaceId: "ws",
      archived: true,
      retention: {
        keepLive: false,
        archive: { state: "archived", archivedAt: null, restoring: true },
      },
    };
  };
  await requestSessionArchive(context, { id: "chat", workspaceId: "ws" }, false, "Plan");
  expect(requests).toEqual([{ sessionId: "chat", body: { archived: false } }]);
  expect(shown.map((notice) => [notice.kind, notice.title])).toEqual([
    ["success", "Restoring “Plan”"],
  ]);
  expect(shown[0]!.options?.description).toContain("coming back from long-term storage");
});

test("sub-chats in use are counted and named, and only Archive all archives them", async () => {
  const { reruns, runs, archive } = caller();
  archiveAnswers.push(
    blocked(
      [
        {
          kind: "active_sub_chat",
          sessionId: "owner",
          title: "Owner",
          reason: "messaged",
        },
        {
          kind: "active_sub_chat",
          sessionId: "worker",
          title: "Worker",
          reason: "running",
        },
        { kind: "active_sub_chat", sessionId: "goal", title: "", reason: "goal" },
        { kind: "active_sub_chat", sessionId: "wait", title: "Waiter", reason: "waiting" },
      ],
      "This chat can't be archived. 4 sub-chats are still in use.",
    ),
  );
  expect(await archive(true)).toBeNull();
  expect(requests).toHaveLength(1);
  expect(shown).toHaveLength(1);
  expect(shown[0]!.kind).toBe("warning");
  expect(shown[0]!.title).toBe("4 sub-chats are still in use.");
  expect(shown[0]!.options?.description).toBe(
    "“Owner” (in use), “Worker” (running), An untitled chat (working on a goal) and 1 more. Archiving “Plan” stops them too.",
  );
  // It stays until the person decides.
  expect(shown[0]!.options?.duration).toBe(Number.POSITIVE_INFINITY);
  expect(shown[0]!.options?.action?.label).toBe("Archive all");

  shown[0]!.options!.action!.onClick();
  shown[0]!.options!.action!.onClick();
  await Promise.all(runs);
  expect(reruns).toEqual([true]);
  expect(requests.map((request) => request.body)).toEqual([
    { archived: true },
    { archived: true, confirmActiveSubChats: ["owner", "worker", "goal", "wait"] },
  ]);
  expect(shown.at(-1)!.title).toBe("Archived “Plan”");

  // A later Archive of the same chat confirms nothing on its own.
  await archive(true);
  expect(requests.at(-1)!.body).toEqual({ archived: true });
});

test("a long chat name is shortened without breaking a character", () => {
  const title = `${"a".repeat(58)}😀 and more`;
  expect(quotedChatName(title)).toBe(`“${"a".repeat(58)}😀…”`);
});

test("a chat's own Never archive automatically is confirmed in one step, and Undo only asks the server", async () => {
  const { runs, archive } = caller();
  archiveAnswers.push(blocked([{ kind: "keep_live", sessionId: "chat" }]));
  expect(await archive(true)).toMatchObject({ archived: true });
  expect(requests.map((request) => request.body)).toEqual([
    { archived: true },
    { archived: true, confirmKeepLive: ["chat"] },
  ]);
  expect(shown.map((notice) => notice.title)).toEqual(["Archived “Plan”"]);
  shown[0]!.options!.action!.onClick();
  await Promise.all(runs);
  // The server kept the mark, so nothing turns it back on from here.
  expect(requests.at(-1)!.body).toEqual({ archived: false });
  expect(retention).toEqual([]);
  expect(shown.at(-1)!.title).toBe("Archive undone.");
});

test("a server that does not take the confirmation says to turn it off first", async () => {
  const { archive } = caller();
  archiveAnswers.push(
    blocked([{ kind: "keep_live", sessionId: "chat" }]),
    blocked([{ kind: "keep_live", sessionId: "chat" }]),
  );
  const refusal = await archive(true).catch((error: unknown) => error);
  expect((refusal as Error).message).toBe(
    "This chat can't be archived. “Never archive automatically” is on. Turn it off first.",
  );
  expect(requests).toHaveLength(2);
  expect(shown).toEqual([]);
});

test("sub-chats kept or in use are asked about once, together with the chat's own mark", async () => {
  const { reruns, runs, archive } = caller();
  archiveAnswers.push(
    blocked([
      { kind: "keep_live", sessionId: "chat", title: "Plan" },
      { kind: "keep_live", sessionId: "kept", title: "Notes" },
      { kind: "active_sub_chat", sessionId: "busy", title: "Worker", reason: "running" },
    ]),
  );
  expect(await archive(true)).toBeNull();
  expect(shown[0]!.title).toBe("2 sub-chats are still in use or never archived automatically.");
  expect(shown[0]!.options?.description).toBe(
    "“Notes” (never archived automatically) and “Worker” (running). Archiving “Plan” stops them too.",
  );
  shown[0]!.options!.action!.onClick();
  shown[0]!.options!.action!.onClick();
  await Promise.all(runs);
  expect(reruns).toEqual([true]);
  expect(requests.at(-1)!.body).toEqual({
    archived: true,
    confirmActiveSubChats: ["busy"],
    confirmKeepLive: ["chat", "kept"],
  });
  expect(shown.at(-1)!.title).toBe("Archived “Plan”");
});

test("a sub-chat that starts work after Archive all is asked about, and earlier answers stay", async () => {
  const { runs, archive } = caller();
  archiveAnswers.push(
    blocked([{ kind: "keep_live", sessionId: "kept", title: "Notes" }]),
    blocked([{ kind: "active_sub_chat", sessionId: "busy", title: "Worker", reason: "running" }]),
  );
  await archive(true);
  expect(shown[0]!.title).toBe("A sub-chat is never archived automatically.");
  expect(shown[0]!.options?.description).toEndWith("Archiving “Plan” archives it too.");
  // One chat and its one sub-chat: "both", not "all".
  expect(shown[0]!.options?.action?.label).toBe("Archive both");
  expect(shown[0]!.options?.cancel?.label).toBe("Keep both");
  shown[0]!.options!.action!.onClick();
  await Promise.all(runs);
  expect(shown[1]!.title).toBe("A sub-chat is still in use.");
  shown[1]!.options!.action!.onClick();
  await Promise.all(runs);
  expect(requests.at(-1)!.body).toEqual({
    archived: true,
    confirmActiveSubChats: ["busy"],
    confirmKeepLive: ["kept"],
  });
});

test("other refusals are the server's plain sentence", async () => {
  const { archive } = caller();
  const sentence = "This chat can't be archived. A scheduled task runs in this chat.";
  const refused = blocked([{ kind: "scheduled_task", sessionId: "chat" }], sentence);
  archiveAnswers.push(refused);
  const refusal = await archive(true).catch((error: unknown) => error);
  expect((refusal as Error).message).toBe(sentence);
  expect((refusal as Error).cause).toBe(refused);
  expect(shown).toEqual([]);
});

test("a kept chat that something else keeps live says only that, without words for agents", async () => {
  const { archive } = caller();
  const forAgents = `"Never archive automatically" is on for "Plan" (${REFERENCE}). Repeat the request with confirmKeepLive.`;
  for (const [kind, reason] of [
    [
      "scheduled_task",
      "A scheduled task runs in this chat. Delete the task or let it start new chats first.",
    ],
    ["site_sign_in", "A site sign-in keeps itself signed in through this chat. Remove it first."],
  ] as const) {
    for (const kept of ["chat", "kept-sub-chat"]) {
      archiveAnswers.push(
        blocked(
          [
            { kind: "keep_live", sessionId: kept, title: "Plan" },
            { kind, sessionId: "chat" },
          ],
          forAgents,
        ),
      );
      const refusal = await archive(true).catch((error: unknown) => error);
      expect((refusal as Error).message).toBe(`This chat can't be archived. ${reason}`);
    }
  }
  expect(shown).toEqual([]);
  expect(retention).toEqual([]);
});

test("after moving to another workspace, Archive all does nothing", async () => {
  const { reruns, archive } = caller();
  archiveAnswers.push(blocked([{ kind: "keep_live", sessionId: "kept", title: "Notes" }]));
  await archive(true);
  ownsWorkspace = false;
  shown[0]!.options!.action!.onClick();
  expect(reruns).toEqual([]);
});

test("Never archive automatically is offered only where it means something and may be changed", () => {
  const chat = {
    workspaceId: "ws",
    archived: false,
    retention: { keepLive: true, archive: null },
  } as Parameters<typeof neverArchiveChoice>[1];
  const archives = { sessionArchive: { enabled: true, idleDays: 14 } };
  const context = (config: object, permissions?: string[]) =>
    ({ ...appContext(permissions), clientConfig: config }) as unknown as Parameters<
      typeof neverArchiveChoice
    >[0];
  expect(neverArchiveChoice(context(archives), chat)).toBe(true);
  expect(
    neverArchiveChoice(context(archives), {
      ...chat,
      retention: { keepLive: false, archive: null },
    }),
  ).toBe(false);
  // No automatic archiving, no permission, or archived already.
  expect(neverArchiveChoice(context({}), chat)).toBeNull();
  expect(neverArchiveChoice(context(archives, ["sessions:read"]), chat)).toBeNull();
  expect(neverArchiveChoice(context(archives), { ...chat, archived: true })).toBeNull();
  // A reader still sees that it is on.
  expect(neverArchivedAutomatically(context(archives, ["sessions:read"]), chat)).toBe(true);
  expect(neverArchivedAutomatically(context({}), chat)).toBe(false);
});

test("saving the choice updates every view of the chat and says what it means", async () => {
  const heard: unknown[] = [];
  const stop = subscribeToSessionListChanges((change) => heard.push(change));
  const context = { ...appContext(), setSession: () => {} } as unknown as Parameters<
    typeof saveNeverArchive
  >[0];
  expect(await saveNeverArchive(context, { id: "chat", workspaceId: "ws" }, true)).toBe(true);
  stop();
  expect(retention).toEqual([{ sessionId: "chat", keepLive: true }]);
  expect(heard).toEqual([{ workspaceId: "ws", sessionId: "chat", retention: { keepLive: true } }]);
  expect(shown.at(-1)!.title).toBe("This chat is never archived automatically");
});
