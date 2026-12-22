// A small in-memory API behind the real browser client, for the chat list on
// its own: the panel's tests and the `demo/session-list` page both use it. It
// answers only the routes the list calls and records every one of them, so the
// tests also hold the route table in docs/embedding.md.
import {
  OPENGENI_API_CONTRACT_REVISION,
  type AccessContext,
  type Channel,
  type Session,
  type SessionEvent,
  type Workspace,
} from "@opengeni/sdk";
import { sessionListEntry } from "@opengeni/sdk/session-list-entries";

export const LIST_WORKSPACE = "7c1e0000-0000-4000-8000-000000000001";
export const LIST_ACCOUNT = "7c1e0000-0000-4000-8000-0000000000ac";
export const LIST_PERSON = "user:maria";
export const LIST_PROJECT = "7c1e0000-0000-4000-8000-0000000000c1";
const COLLEAGUE = "user:jonas";

/** The seeded chats, by what each one shows. */
export const LIST_CHATS = {
  open: "7c1e0000-0000-4000-8000-000000000101",
  running: "7c1e0000-0000-4000-8000-000000000102",
  question: "7c1e0000-0000-4000-8000-000000000103",
  unread: "7c1e0000-0000-4000-8000-000000000104",
  pinned: "7c1e0000-0000-4000-8000-000000000105",
  project: "7c1e0000-0000-4000-8000-000000000106",
  colleague: "7c1e0000-0000-4000-8000-000000000107",
  old: "7c1e0000-0000-4000-8000-000000000108",
  archived: "7c1e0000-0000-4000-8000-000000000109",
} as const;

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const ACTIVE = {
  state: "active",
  directState: "active",
  controlVersion: 1,
  controlEtag: "1",
  primaryBlocker: null,
  additionalBlockerCount: 0,
  blockers: [],
  resumeOptions: [],
  override: null,
  settlement: null,
} as const;

function chat(id: string, title: string, minutes: number, change: Partial<Session> = {}): Session {
  return {
    id,
    workspaceId: LIST_WORKSPACE,
    accountId: LIST_ACCOUNT,
    status: "idle",
    activeTurnId: null,
    title,
    titleSource: "agent",
    initialMessage: title,
    metadata: {},
    createdBy: { kind: "subject", subjectId: LIST_PERSON },
    createdByContext: {},
    model: "model-x",
    reasoningEffort: "medium",
    channelId: null,
    parentSessionId: null,
    rootSessionId: id,
    effectiveControl: ACTIVE,
    lastSequence: 2,
    pinned: false,
    pinnedAt: null,
    pinVersion: 0,
    unread: false,
    activelyWorking: false,
    attentionVersion: 1,
    archived: false,
    archivedAt: null,
    archiveVersion: 0,
    treeStats: {
      directChildren: 0,
      totalDescendants: 0,
      runningDescendants: 0,
      queuedDescendants: 0,
      attentionDescendants: 0,
      pausedDescendants: 0,
      failedDescendants: 0,
    },
    requiresActionSince: null,
    awaitingConnectionSince: null,
    createdAt: minutesAgo(minutes + 5),
    updatedAt: minutesAgo(minutes),
    ...change,
  } as unknown as Session;
}

function seedChats(): Session[] {
  return [
    chat(LIST_CHATS.open, "Double charge on an order", 1, { unread: true }),
    chat(LIST_CHATS.running, "Weekly sales summary", 3, {
      status: "running",
      activelyWorking: true,
      activeTurnId: "7c1e0000-0000-4000-8000-0000000000a1",
    }),
    chat(LIST_CHATS.question, "Reply to the late delivery complaint", 12, {
      status: "requires_action",
      requiresActionSince: minutesAgo(12),
    }),
    chat(LIST_CHATS.unread, "Stock check for the autumn range", 55, { unread: true }),
    chat(LIST_CHATS.pinned, "Supplier price list", 60 * 26, {
      pinned: true,
      pinnedAt: minutesAgo(60),
      pinVersion: 1,
    }),
    chat(LIST_CHATS.project, "Rewrite the product pages", 60 * 4, { channelId: LIST_PROJECT }),
    chat(LIST_CHATS.colleague, "Opening hours in December", 60 * 30, {
      createdBy: { kind: "subject", subjectId: COLLEAGUE } as Session["createdBy"],
    }),
    chat(LIST_CHATS.old, "Return policy in plain words", 60 * 24 * 6),
    chat(LIST_CHATS.archived, "Old newsletter ideas", 60 * 24 * 20, {
      archived: true,
      archivedAt: minutesAgo(60 * 24 * 10),
      archiveVersion: 1,
    }),
  ];
}

const ACCESS = {
  mode: "configured",
  subjectId: LIST_PERSON,
  subjectLabel: "Maria Berg",
  accountGrants: [],
  workspaceGrants: [
    {
      accountId: LIST_ACCOUNT,
      workspaceId: LIST_WORKSPACE,
      subjectId: LIST_PERSON,
      permissions: ["workspace:read", "sessions:read", "sessions:create", "sessions:control"],
    },
  ],
  defaultAccountId: LIST_ACCOUNT,
  defaultWorkspaceId: LIST_WORKSPACE,
} as unknown as AccessContext;

const WORKSPACE = {
  id: LIST_WORKSPACE,
  accountId: LIST_ACCOUNT,
  kind: "shared",
  name: "Corner Shop",
  slug: null,
  externalSource: null,
  externalId: null,
  agentInstructions: null,
  settings: {},
  inferenceControl: {
    state: "active",
    revision: 1,
    reason: null,
    changedBy: null,
    changedAt: null,
  },
  createdAt: minutesAgo(60 * 24 * 90),
  updatedAt: minutesAgo(60),
} as unknown as Workspace;

const PROJECT = {
  id: LIST_PROJECT,
  accountId: LIST_ACCOUNT,
  workspaceId: LIST_WORKSPACE,
  name: "New website",
  description: null,
  pinned: false,
  sortOrder: 0,
  visibility: "workspace",
  createdBy: LIST_PERSON,
  createdAt: minutesAgo(60 * 24 * 30),
  updatedAt: minutesAgo(60),
} as unknown as Channel;

const MEMBERS = [
  { subjectId: LIST_PERSON, subjectLabel: "Maria Berg", role: "owner", permissions: [] },
  { subjectId: COLLEAGUE, subjectLabel: "Jonas Lind", role: "member", permissions: [] },
];

export type SessionListApi = ReturnType<typeof createSessionListApi>;

/** `refuse` answers matching `METHOD /path` requests with 403, as a narrow host proxy would; `fail` with a 500. */
export function createSessionListApi(
  options: {
    refuse?: (request: string) => boolean;
    fail?: (request: string) => boolean;
    empty?: boolean;
    events?: (sessionId: string) => SessionEvent[];
  } = {},
) {
  let chats = options.empty ? [] : seedChats();
  let channels = options.empty ? [] : [PROJECT];
  /** `METHOD /route`, ids replaced by names, in call order. */
  const requests: string[] = [];
  const bodies: Array<{ route: string; body: Record<string, unknown> }> = [];
  const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();

  const hint = (sessionIds: string[] | null) => {
    const event = {
      type: "workspace.sessions.changed",
      workspaceId: LIST_WORKSPACE,
      available: true,
      sessionIds,
    };
    for (const stream of streams)
      stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
  };

  const update = (id: string, change: Partial<Session>) => {
    chats = chats.map((entry) => (entry.id === id ? { ...entry, ...change } : entry));
    return chats.find((entry) => entry.id === id)!;
  };

  function page(query: URLSearchParams) {
    const search = query.get("search")?.toLowerCase();
    const ids = query.getAll("sessionIds").flatMap((value) => value.split(","));
    const archive = query.get("archiveStatus") ?? "active";
    const parent = query.get("parentSessionId");
    const channel = query.get("channelId");
    const matching = chats
      .filter(
        (entry) =>
          (!search || (entry.title ?? "").toLowerCase().includes(search)) &&
          (ids.length === 0 || ids.includes(entry.id)) &&
          (archive === "all" || Boolean(entry.archived) === (archive === "archived")) &&
          (parent === null || (parent === "null" ? null : parent) === entry.parentSessionId) &&
          (channel === null || (channel === "null" ? null : channel) === entry.channelId) &&
          (query.get("needsYouOnly") !== "true" || entry.status === "requires_action"),
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const pinned = matching.filter((entry) => entry.pinned);
    const rest = matching.filter((entry) => !entry.pinned);
    const summary = query.get("projection") === "summary";
    const rows = (list: Session[]) => (summary ? list.map(sessionListEntry) : list);
    const groups = [null, ...channels.map((entry) => entry.id)].map((channelId) => {
      const count = chats.filter(
        (entry) => !entry.archived && entry.channelId === channelId,
      ).length;
      return { channelId, total: count, chats: count };
    });
    const echo = (key: string) => (query.has(key) ? { [key]: query.get(key) } : {});
    const applied = (key: string) => (query.get(key) === "true" ? { [key]: true } : {});
    return {
      ...(summary ? { projection: "summary" } : {}),
      // The client checks that the server applied what it asked for.
      filtersApplied: true,
      ...echo("sortBy"),
      ...echo("archiveStatus"),
      ...applied("needsYouOnly"),
      ...applied("mineOnly"),
      ...applied("contentArchivedOnly"),
      pinned: rows(pinned),
      sessions: query.get("pinsOnly") === "true" ? [] : rows(rest),
      nextCursor: null,
      ...(ids.length > 0 ? { sessionIdsApplied: true } : {}),
      ...(query.get("includeTotals") === "true"
        ? {
            totals: {
              needsYouCount: chats.filter((entry) => entry.status === "requires_action").length,
              groups,
            },
          }
        : {}),
    };
  }

  function messageSearch(query: URLSearchParams) {
    const text = query.get("query") ?? "";
    const at = "The order was charged twice.".toLowerCase().indexOf(text.toLowerCase());
    const matches =
      at < 0 || chats.length === 0
        ? []
        : [
            {
              sessionId: LIST_CHATS.open,
              sessionTitle: "Double charge on an order",
              eventId: "7c1e0000-0000-4000-8000-0000000000e2",
              sequence: 2,
              turnId: null,
              role: "assistant",
              messageId: null,
              messageMatchOffset: at,
              snippet: {
                text: "The order was charged twice.",
                matchStart: at,
                matchEnd: at + text.length,
              },
            },
          ];
    return {
      matches,
      nextCursor: null,
      hasMore: false,
      scannedMessages: 1,
      matchedMessageCount: matches.length,
      matchedOccurrenceCount: matches.length,
      countIsExact: true,
    };
  }

  function answer(method: string, route: string, url: URL, body: Record<string, unknown>): unknown {
    const sessionId = /\/sessions\/([^/]+)/u.exec(url.pathname)?.[1];
    const known = sessionId ? chats.find((entry) => entry.id === sessionId) : undefined;
    if (sessionId && !known) return undefined;
    switch (`${method} ${route}`) {
      case "GET /v1/access/me":
        return ACCESS;
      case "GET /v1/config/client":
        return { apiContractRevision: OPENGENI_API_CONTRACT_REVISION, deploymentRevision: "test" };
      case "GET /v1/workspaces/:workspace":
        return WORKSPACE;
      case "GET /v1/workspaces/:workspace/sessions":
        return page(url.searchParams);
      case "GET /v1/workspaces/:workspace/channels":
        return channels;
      case "POST /v1/workspaces/:workspace/channels": {
        const created = {
          ...PROJECT,
          ...body,
          id: "7c1e0000-0000-4000-8000-0000000000c2",
          sortOrder: channels.length,
        } as Channel;
        channels = [...channels, created];
        return created;
      }
      case "GET /v1/workspaces/:workspace/members":
        return { members: MEMBERS };
      case "GET /v1/workspaces/:workspace/session-message-search":
        return messageSearch(url.searchParams);
      case "GET /v1/workspaces/:workspace/sessions/:session":
        return known;
      case "GET /v1/workspaces/:workspace/sessions/:session/events":
        return options.events?.(sessionId!) ?? [];
      case "GET /v1/workspaces/:workspace/sessions/:session/events/:event/message-preview":
        return { status: "available", text: "The order was charged twice." };
      case "PATCH /v1/workspaces/:workspace/sessions/:session":
        return update(sessionId!, { ...(body as Partial<Session>), titleSource: "user" });
      case "DELETE /v1/workspaces/:workspace/sessions/:session":
        chats = chats.filter((entry) => entry.id !== sessionId);
        return { deletedSessionCount: 1 };
      case "PUT /v1/workspaces/:workspace/sessions/:session/pin":
        return update(sessionId!, {
          pinned: body.pinned === true,
          pinnedAt: body.pinned ? new Date().toISOString() : null,
          pinVersion: (known!.pinVersion ?? 0) + 1,
        });
      case "PUT /v1/workspaces/:workspace/sessions/:session/attention":
        return update(sessionId!, {
          unread: body.unread === true,
          attentionVersion: (known!.attentionVersion ?? 0) + 1,
        });
      case "PUT /v1/workspaces/:workspace/sessions/:session/archive":
        return update(sessionId!, {
          archived: body.archived === true,
          archivedAt: body.archived ? new Date().toISOString() : null,
          archiveVersion: (known!.archiveVersion ?? 0) + 1,
        });
      case "PUT /v1/workspaces/:workspace/sessions/:session/channel":
        return update(sessionId!, { channelId: (body.channelId as string | null) ?? null });
      default:
        return undefined;
    }
  }

  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url,
      "https://shop.example",
    );
    const method = init?.method ?? "GET";
    const route = url.pathname
      .replace(/^.*?(?=\/v1\/)/u, "")
      .replace(LIST_WORKSPACE, ":workspace")
      .replace(/\/sessions\/[^/]+/u, "/sessions/:session")
      .replace(/\/events\/[^/]+\/message-preview/u, "/events/:event/message-preview");
    const request = `${method} ${route}`;
    requests.push(request);
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (options.refuse?.(request)) return json({ error: "Forbidden", code: "FORBIDDEN" }, 403);
    if (options.fail?.(request)) return json({ error: "Failed", code: "INTERNAL_ERROR" }, 500);
    if (request === "GET /v1/workspaces/:workspace/live-events/stream") {
      let open: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          open = controller;
          streams.add(controller);
          controller.enqueue(new TextEncoder().encode(": open\n\n"));
        },
        cancel: () => void streams.delete(open),
      });
      init?.signal?.addEventListener("abort", () => {
        if (streams.delete(open)) open.close();
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    if (method !== "GET") bodies.push({ route: request, body });
    const value = answer(method, route, url, body);
    if (value === undefined) return json({ error: "Not found", code: "NOT_FOUND" }, 404);
    return json(value);
  };

  return {
    fetch: fetchImpl as typeof fetch,
    requests,
    bodies,
    hint,
    update,
    chat: (id: string) => chats.find((entry) => entry.id === id),
    openStreams: () => streams.size,
  };
}
