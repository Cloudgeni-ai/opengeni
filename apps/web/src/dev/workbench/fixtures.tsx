// DEV-only fixtures for the workbench preview (`/dev/workbench`): an in-memory
// app context for the production rail, header and dock. Only the SDK transport
// is replaced; every component on the page is the production one.
import type { SidebarLayoutResponse } from "@opengeni/sdk";
import type { GitFileDiff } from "@opengeni/sdk";

export const WB_WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";

const EMPTY_LAYOUT: SidebarLayoutResponse = {
  items: [],
  options: {},
  hidden: [],
  personal: { available: true, revision: 1, customized: false },
  workspace: { revision: 1, canEdit: false, items: [] },
} as unknown as SidebarLayoutResponse;

/** Methods the preview answers; anything else resolves to an empty page. */
const knownClient: Record<string, (...args: unknown[]) => Promise<unknown>> = {
  getSidebarLayout: async () => EMPTY_LAYOUT,
  getSidebarLinkIcon: async () => null,
  listAgents: async () => [],
  listArtifactCatalog: async () => ({ items: [] }),
  listInbox: async () => ({
    items: [],
    needsYouCount: 1,
    unreadCount: 1,
    billingNotifications: [],
  }),
};

const client = new Proxy(knownClient, {
  get(target, key) {
    if (typeof key !== "string") return undefined;
    if (key in target) return target[key];
    if (key === "then") return undefined;
    return async () => ({ items: [], sessions: [], data: [] });
  },
});

export const workbenchAppContext = {
  client,
  accessContext: {
    subjectId: "user:workbench-preview",
    accountId: "workbench-account",
    workspaceGrants: [],
    accountGrants: [],
  },
  workspaces: [
    {
      id: WB_WORKSPACE_ID,
      name: "Platform team",
      kind: "team",
    },
  ],
  resetSessionView: () => undefined,
};

/** The rail's chats, newest first. */
export const railChats = [
  { id: "c1", title: "Fix checkout 5xx after release 412", time: "now", selected: true },
  { id: "c2", title: "Weekly usage report", time: "12m" },
  { id: "c3", title: "Review PR #8672: usage speed", time: "1h" },
  { id: "c4", title: "Plan the Q1 roadmap", time: "3h" },
  { id: "c5", title: "Draft reply to Maja about pricing", time: "Mon" },
  { id: "c6", title: "Rotate the staging Azure key", time: "Sun" },
] as const;

export const WB_TITLE = railChats[0].title;

type Line = [type: "context" | "add" | "del", text: string];

function fileDiff(path: string, status: "added" | "modified", start: number, lines: Line[]): GitFileDiff {
  let oldNo = start;
  let newNo = start;
  const rows = lines.map(([type, text]) => ({
    type,
    text,
    oldNo: type === "add" ? null : oldNo++,
    newNo: type === "del" ? null : newNo++,
  }));
  const additions = lines.filter(([type]) => type === "add").length;
  const deletions = lines.filter(([type]) => type === "del").length;
  return {
    path,
    oldPath: null,
    status,
    isBinary: false,
    isImage: false,
    additions,
    deletions,
    truncated: false,
    hunks: [
      {
        oldStart: status === "added" ? 0 : start,
        oldLines: lines.length - additions,
        newStart: start,
        newLines: lines.length - deletions,
        header: "",
        lines: rows,
      },
    ],
  };
}

export const changesFixture: GitFileDiff[] = [
  fileDiff("packages/db/migrations/0412_orders_customer_idx.sql", "added", 1, [
    ["add", "-- Restore the index release 412 dropped."],
    ["add", "CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_customer_id_idx"],
    ["add", "  ON orders (customer_id);"],
  ]),
  fileDiff("apps/api/src/checkout/orders.ts", "modified", 18, [
    ["context", "  return db.query("],
    ["del", "    `SELECT * FROM orders WHERE customer_id = $1`,"],
    ["add", "    `SELECT * FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 50`,"],
    ["context", "    [customerId],"],
    ["add", "    { timeoutMs: 2_000 },"],
    ["context", "  );"],
    ["context", "}"],
  ]),
];
