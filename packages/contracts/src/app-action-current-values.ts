import { ACTION_CATALOG } from "./app-action-catalog.gen";
import type { ActionCatalogEntry } from "./app-action-catalog-types";
import { APP_ACTION_CALL_TOOL_NAME, appActionChangeKind, findAppAction } from "./app-actions";
import {
  applyWorkspaceSidebarChanges,
  SIDEBAR_LAYOUT_VERSION,
  type SidebarLayoutChange,
  type StoredSidebarItem,
} from "./sidebar-layout";
import type { ToolReviewCurrentValueRead, ToolReviewReadPlan } from "./tool-review-current-values";

/**
 * The paired read of an app action update: the GET action that reads what
 * it changes, run as the same person before they are asked, so the
 * approval shows what changes. By default the GET at the update's own path;
 * below, the updates whose record is read elsewhere or whose result the
 * sent fields alone don't show (a list of sidebar changes, a permission for
 * some tools). Reads that could return a secret are never paired.
 */

const plainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function callArguments(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") return plainObject(value) ? value : undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return plainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** One update's read: the GET action, its query, and how its answer reads. */
type AppActionRead = {
  action: string;
  query?: Record<string, string>;
  read: Omit<ToolReviewCurrentValueRead, "tool" | "arguments">;
};

type AppActionReadOverride = (body: Record<string, unknown>) => AppActionRead | undefined;

/* --------------------------------- Sidebar -------------------------------- */

const SIDEBAR_TYPE_NAMES: Readonly<Record<string, string>> = {
  group: "Group",
  app: "App",
  link: "Link",
  live_list: "List",
  agent: "Agent",
};

function sidebarItemName(item: Record<string, unknown>): string {
  if (typeof item.label === "string" && item.label.trim()) return item.label.trim();
  if (typeof item.list === "string") {
    const words = item.list.replace(/_/g, " ");
    return words.charAt(0).toUpperCase() + words.slice(1);
  }
  if (typeof item.url === "string") return item.url;
  return (typeof item.type === "string" && SIDEBAR_TYPE_NAMES[item.type]) || "Item";
}

/** A sidebar as lines a person reads: each item, a group's own as "Group › Item". */
export function sidebarLayoutLines(items: readonly unknown[]): string[] {
  const lines: string[] = [];
  for (const item of items) {
    if (!plainObject(item)) continue;
    const name = sidebarItemName(item);
    lines.push(name);
    if (item.type === "group" && Array.isArray(item.items))
      for (const child of item.items)
        if (plainObject(child)) lines.push(`${name} › ${sidebarItemName(child)}`);
  }
  return lines;
}

const sidebarItems = (value: unknown): StoredSidebarItem[] =>
  Array.isArray(value)
    ? (structuredClone(value).filter(
        (item: unknown) =>
          plainObject(item) && typeof item.id === "string" && typeof item.type === "string",
      ) as StoredSidebarItem[])
    : [];

/**
 * The sidebar as the person sees it now and after the changes: the
 * workspace default for `workspace` (read by admins), their own view for
 * `personal`, where `show` brings back an item they hid. Undefined when
 * a change can't be followed exactly (a reset of their own view), so
 * nothing is guessed.
 */
function sidebarDerive(scope: "personal" | "workspace") {
  return (record: Record<string, unknown>, sent: Record<string, unknown>) => {
    const changes = Array.isArray(sent.changes)
      ? (sent.changes.filter(plainObject) as SidebarLayoutChange[])
      : [];
    if (changes.length === 0) return undefined;
    const own = plainObject(record[scope]) ? record[scope] : {};
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const itemChanges = changes.filter((change) => change.op !== "options");
    if (itemChanges.length > 0) {
      const current = scope === "workspace" ? own.items : record.items;
      if (!Array.isArray(current)) return undefined;
      let items = sidebarItems(current);
      const hidden = Array.isArray(record.hidden) ? record.hidden.filter(plainObject) : [];
      let next = 0;
      const randomId = () => `new-${++next}`;
      for (const change of itemChanges) {
        if (scope === "personal" && change.op === "reset") return undefined;
        if (change.op === "show") {
          const entry = hidden.find(
            (candidate) => plainObject(candidate.item) && candidate.item.id === change.itemId,
          );
          if (!entry || !plainObject(entry.item)) return undefined;
          const [item] = sidebarItems([entry.item]);
          const group =
            typeof entry.parentId === "string"
              ? items.find((candidate) => candidate.id === entry.parentId)
              : undefined;
          if (group && Array.isArray(group.items)) group.items = [...group.items, item];
          else items = [...items, item!];
          continue;
        }
        items = applyWorkspaceSidebarChanges(
          { version: SIDEBAR_LAYOUT_VERSION, items },
          [change],
          randomId,
        ).items;
      }
      before.layout = sidebarLayoutLines(current);
      after.layout = sidebarLayoutLines(items);
    }
    const optionChanges = changes.filter((change) => change.op === "options");
    if (optionChanges.length > 0) {
      // Each option the changes set, as it reads now (the person's own view
      // shows the options in effect for them) and after; one set back to
      // its default reads "Default".
      const typedOptions = plainObject(own.options) ? own.options : {};
      const options: Record<string, unknown> = typedOptions;
      const inEffect: Record<string, unknown> =
        scope === "personal" && plainObject(record.options) ? record.options : options;
      const next: Record<string, unknown> =
        applyWorkspaceSidebarChanges(
          { version: SIDEBAR_LAYOUT_VERSION, items: [], options: typedOptions },
          optionChanges,
          () => "unused",
        ).options ?? {};
      const nowOptions: Record<string, unknown> = {};
      const nextOptions: Record<string, unknown> = {};
      const set = (value: unknown) => (value === undefined || value === null ? "Default" : value);
      for (const key of new Set([...Object.keys(options), ...Object.keys(next)])) {
        if (JSON.stringify(options[key]) === JSON.stringify(next[key])) continue;
        const now = set(inEffect[key] ?? options[key]);
        const then = set(next[key]);
        if (JSON.stringify(now) === JSON.stringify(then)) continue;
        nowOptions[key] = now;
        nextOptions[key] = then;
      }
      if (Object.keys(nextOptions).length > 0) {
        before.navigation = nowOptions;
        after.navigation = nextOptions;
      }
    }
    if (Object.keys(after).length === 0) return undefined;
    return { before, after, replaces: ["changes", "scope"] };
  };
}

/* --------------------------- Connector permissions -------------------------- */

type PermissionTool = {
  name: string;
  title: string;
  permission: unknown;
  actions: unknown;
};

function permissionTools(record: Record<string, unknown>): PermissionTool[] {
  if (!Array.isArray(record.tools)) return [];
  return record.tools.filter(plainObject).flatMap((tool) =>
    typeof tool.name === "string"
      ? [
          {
            name: tool.name,
            title: typeof tool.title === "string" && tool.title ? tool.title : tool.name,
            permission: tool.permission,
            actions: tool.actionPermissions,
          },
        ]
      : [],
  );
}

const PERMISSION_WORDS: Readonly<Record<string, string>> = {
  allow: "Allow",
  ask: "Ask",
  block: "Block",
};
const permissionWord = (value: unknown) =>
  typeof value === "string" && Object.hasOwn(PERMISSION_WORDS, value)
    ? PERMISSION_WORDS[value]!
    : "Default";

function actionPermission(actions: unknown, action: string): unknown {
  if (plainObject(actions)) return actions[action];
  if (Array.isArray(actions))
    return actions.find((entry) => plainObject(entry) && entry.name === action)?.permission;
  return undefined;
}

/** A tool's permission now and after, as "Tool: Ask" lines; the connector default as its own. */
function connectorPermissionsDerive(
  record: Record<string, unknown>,
  sent: Record<string, unknown>,
) {
  const replaces = [
    "target",
    "permission",
    "toolNames",
    "toolName",
    "actionName",
    "connectionId",
    "instanceKey",
  ];
  if (sent.target === "default") {
    if (!Object.hasOwn(record, "defaultPermission")) return undefined;
    return {
      before: { defaultPermission: record.defaultPermission ?? null },
      after: { defaultPermission: sent.permission ?? null },
      replaces,
    };
  }
  const tools = permissionTools(record);
  const before: string[] = [];
  const after: string[] = [];
  const names =
    sent.target === "tools" && Array.isArray(sent.toolNames)
      ? sent.toolNames.filter((name): name is string => typeof name === "string")
      : sent.target === "action" && typeof sent.toolName === "string"
        ? [sent.toolName]
        : [];
  if (names.length === 0) return undefined;
  for (const name of names.slice(0, 64)) {
    const tool = tools.find((entry) => entry.name === name);
    if (!tool) return undefined;
    if (sent.target === "action") {
      if (typeof sent.actionName !== "string") return undefined;
      const line = `${tool.title} › ${sent.actionName}`;
      before.push(`${line}: ${permissionWord(actionPermission(tool.actions, sent.actionName))}`);
      after.push(`${line}: ${permissionWord(sent.permission)}`);
    } else {
      before.push(`${tool.title}: ${permissionWord(tool.permission)}`);
      after.push(`${tool.title}: ${permissionWord(sent.permission)}`);
    }
  }
  return { before: { tools: before }, after: { tools: after }, replaces };
}

/* --------------------------------- Overrides -------------------------------- */

const SITE_ARTIFACT: AppActionReadOverride = () => ({
  action: "getWorkspaceArtifact",
  read: { at: "artifact" },
});

const READ_OVERRIDES: Readonly<Record<string, AppActionReadOverride>> = {
  // Settings are read with the workspace; these merge one level down.
  updateWorkspaceSettings: () => ({
    action: "getWorkspace",
    read: {
      at: "settings",
      merge: ["sessionToolDefaults", "modelCompactionThresholds", "realtimeVoice"],
    },
  }),
  updateOrganizationModelDefaults: () => ({
    action: "getOrganizationModelDefaults",
    read: { merge: ["modelCompactionThresholds", "realtimeVoice"] },
  }),
  updateSidebarLayout: (body) =>
    body.scope === "personal" || body.scope === "workspace"
      ? {
          action: "getSidebarLayout",
          read: {
            revision: `${body.scope}.revision`,
            derive: sidebarDerive(body.scope),
          },
        }
      : undefined,
  updateConnectorToolPermissions: (body) =>
    typeof body.connectionId === "string"
      ? {
          action: "getConnectorToolPermissions",
          query: {
            connectionId: body.connectionId,
            ...(typeof body.instanceKey === "string" ? { instanceKey: body.instanceKey } : {}),
          },
          read: { revision: "revision", derive: connectorPermissionsDerive },
        }
      : undefined,
  updateWorkspaceArtifactVisibility: SITE_ARTIFACT,
  setWorkspaceArtifactStatus: SITE_ARTIFACT,
  updateSiteSqlSettings: () => ({ action: "getSiteSql", read: {} }),
};

/**
 * Updates not paired with their same-path GET: the server reads their
 * current values from its own records when it words the card (agents, bot
 * templates, schedules), so a second read would only repeat it; or the GET
 * answers with fields of the same names but another shape (every route or
 * repository, where the update sends some), so pairing would show changes
 * that aren't. Found by comparing each pair's request and response schemas.
 */
export const APP_ACTION_UNPAIRED_UPDATES: ReadonlySet<string> = new Set<string>([
  "updateAgent",
  "updateBotTemplate",
  "updateScheduledTask",
  "updateOpenGeniSlackChannelRoutes",
  "replacePersonalGitHubRepositorySelections",
  "updateGitHubActionPolicy",
  "updateCompanyProfile",
]);
const UNPAIRED = APP_ACTION_UNPAIRED_UPDATES;

/** A read that could carry a secret is never made for a review. */
const readable = (entry: ActionCatalogEntry | undefined): entry is ActionCatalogEntry =>
  entry !== undefined &&
  entry.method.toUpperCase() === "GET" &&
  entry.browserOnly === undefined &&
  (entry.secretFields?.length ?? 0) === 0;

let samePathReads: Map<string, ActionCatalogEntry> | undefined;
function samePathRead(entry: ActionCatalogEntry): ActionCatalogEntry | undefined {
  samePathReads ??= new Map(
    ACTION_CATALOG.filter((candidate) => candidate.method.toUpperCase() === "GET").map(
      (candidate) => [candidate.path, candidate],
    ),
  );
  const read = samePathReads.get(entry.path);
  return readable(read) ? read : undefined;
}

const pathParameterNames = (path: string) =>
  [...path.matchAll(/:([A-Za-z][A-Za-z0-9]*)/g)].map((match) => match[1]!);

/** An admin_action_call answer's body: only a whole, successful one. */
function appActionResultBody(result: unknown): unknown {
  if (!plainObject(result) || result.truncated === true) return undefined;
  const status = result.status;
  if (typeof status !== "number" || status < 200 || status > 299) return undefined;
  return result.body;
}

/**
 * The read to make before an app action update is approved, or undefined
 * when there is none: not an update, nothing it sets, no read paired.
 */
export function appActionCurrentValueReadPlan(args: unknown): ToolReviewReadPlan | undefined {
  const call = callArguments(args);
  if (!call || typeof call.id !== "string" || appActionChangeKind(call) !== "update")
    return undefined;
  const entry = findAppAction(call.id);
  const body = call.body;
  if (!entry || !plainObject(body) || Object.keys(body).length === 0) return undefined;
  if ((entry.secretFields?.length ?? 0) > 0 || UNPAIRED.has(entry.id)) return undefined;
  const override = Object.hasOwn(READ_OVERRIDES, entry.id) ? READ_OVERRIDES[entry.id] : undefined;
  const planned: AppActionRead | undefined = override
    ? override(body)
    : (() => {
        const read = samePathRead(entry);
        return read ? { action: read.id, read: {} } : undefined;
      })();
  if (!planned) return undefined;
  const readEntry = findAppAction(planned.action);
  if (!readable(readEntry)) return undefined;
  // The read names the same records: the call's own path ids, as sent; a
  // workspace it leaves out is the chat's, as for the update itself.
  const sentPath = plainObject(call.pathParameters) ? call.pathParameters : {};
  const pathParameters: Record<string, string> = {};
  for (const name of pathParameterNames(readEntry.path)) {
    const value = sentPath[name];
    if (typeof value === "string" && value) pathParameters[name] = value;
    else if (name !== "workspaceId") return undefined;
  }
  const read: ToolReviewCurrentValueRead = {
    tool: APP_ACTION_CALL_TOOL_NAME,
    arguments: {},
    ...planned.read,
  };
  return {
    tool: APP_ACTION_CALL_TOOL_NAME,
    arguments: {
      id: readEntry.id,
      ...(Object.keys(pathParameters).length > 0 ? { pathParameters } : {}),
      ...(planned.query ? { query: planned.query } : {}),
    },
    sent: body,
    read,
    record: (result) => {
      let found = appActionResultBody(result);
      if (read.at !== undefined) {
        for (const step of read.at.split(".")) found = plainObject(found) ? found[step] : undefined;
      } else if (
        read.derive === undefined &&
        plainObject(found) &&
        !Object.keys(body).some((key) => Object.hasOwn(found as object, key))
      ) {
        // A read that answers with its record under one name ({ webhook: {...} }).
        const inner = Object.values(found).filter(plainObject);
        if (inner.length === 1 && Object.keys(found).length === 1) found = inner[0];
      }
      return plainObject(found) ? found : undefined;
    },
  };
}
