import { ACTION_CATALOG } from "./app-action-catalog.gen";
import type { ActionCatalogEntry } from "./app-action-catalog-types";
import { APP_ACTION_CALL_TOOL_NAME, appActionChangeKind, findAppAction } from "./app-actions";
import {
  applyWorkspaceSidebarChanges,
  mergeSidebarOptions,
  SIDEBAR_LAYOUT_VERSION,
  sidebarNavItemId,
  type SidebarLayoutChange,
  type SidebarLayoutOptions,
  type StoredSidebarItem,
} from "./sidebar-layout";
import type { ToolReviewCurrentValueRead, ToolReviewReadPlan } from "./tool-review-current-values";
import { toolReviewChangeLabel } from "./tool-review-changes";
import { secretFieldName, toolReviewFieldLabel } from "./tool-review-presentation";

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

type AppActionReadOverride = (
  body: Record<string, unknown>,
  path: Record<string, unknown>,
) => AppActionRead | undefined;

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

/** The rail's built-in entries, as the sidebar settings name them. */
const NAV_ENTRY_WORDS: Readonly<Record<string, string>> = {
  inbox: "Inbox",
  capabilities: "Capabilities",
  knowledge: "Knowledge",
  automations: "Automations",
  agents: "Agents",
  meetings: "Meetings",
  artifacts: "Artifacts",
  apps: "Apps",
  get_started: "Get started",
  new_session: "New session",
  setup: "More",
};

/** An id as words: "get_started" → "Get started", "workspace:general" → "Workspace › General". */
const idWords = (id: string) =>
  id
    .split(":")
    .map((part) => {
      const words = part.replace(/[_-]+/g, " ").trim();
      return words.charAt(0).toUpperCase() + words.slice(1);
    })
    .join(" › ");

/** The sidebar options a change can set, as a person reads them; the rest aren't shown. */
const SIDEBAR_OPTION_WORDS: Readonly<
  Record<string, (value: unknown, names: ReadonlyMap<string, string>) => unknown>
> = {
  // Coded values ("sessions") read in words where changes are worded.
  appsPlacement: (value) => value,
  sessionsShowApps: (value) => value,
  hiddenNavEntries: (value) =>
    Array.isArray(value)
      ? value.map((id) => (typeof id === "string" ? (NAV_ENTRY_WORDS[id] ?? idWords(id)) : id))
      : value,
  // Sidebar items placed among the entries (`item:<id>`) read by their names.
  navOrder: (value, names) =>
    Array.isArray(value)
      ? value.map((id) => {
          if (typeof id !== "string") return id;
          const item = sidebarNavItemId(id);
          if (item === null) return NAV_ENTRY_WORDS[id] ?? idWords(id);
          return names.get(item) ?? idWords(item);
        })
      : "Default",
  navSetup: (value) =>
    Array.isArray(value)
      ? value.map((id) => (typeof id === "string" ? (NAV_ENTRY_WORDS[id] ?? idWords(id)) : id))
      : "Default",
  settingsMore: (value) =>
    Array.isArray(value)
      ? value.map((id) => (typeof id === "string" ? idWords(id) : id))
      : "Default",
};

/**
 * Where an item a person hid comes back: its place in the workspace
 * default, after the nearest item before it that they still see. Undefined
 * when that place isn't known (only admins read the default's items).
 */
function shownAgain(
  items: StoredSidebarItem[],
  item: StoredSidebarItem,
  parentId: unknown,
  defaults: unknown,
): StoredSidebarItem[] | undefined {
  if (!Array.isArray(defaults)) return undefined;
  const parent =
    typeof parentId === "string"
      ? defaults.find((entry) => plainObject(entry) && entry.id === parentId)
      : undefined;
  const siblings: unknown[] =
    parentId === null || parentId === undefined
      ? defaults
      : plainObject(parent) && Array.isArray(parent.items)
        ? parent.items
        : [];
  const at = siblings.findIndex((entry) => plainObject(entry) && entry.id === item.id);
  if (at < 0) return undefined;
  const earlier = new Set(
    siblings
      .slice(0, at)
      .flatMap((entry) => (plainObject(entry) && typeof entry.id === "string" ? [entry.id] : [])),
  );
  const insert = (list: StoredSidebarItem[]) => {
    let index = 0;
    list.forEach((entry, position) => {
      if (earlier.has(entry.id)) index = position + 1;
    });
    return [...list.slice(0, index), item, ...list.slice(index)];
  };
  if (parentId === null || parentId === undefined) return insert(items);
  const group = items.find((entry) => entry.id === parentId);
  if (!group || !Array.isArray(group.items)) return undefined;
  group.items = insert(group.items as StoredSidebarItem[]) as typeof group.items;
  return items;
}

/**
 * The sidebar as the person sees it now and after the changes: the
 * workspace default for `workspace` (read by admins), their own view for
 * `personal`, where `show` brings back an item they hid at its place.
 * Each option it sets reads as what is in effect before and after, in the
 * sidebar settings' words. Undefined when a change can't be followed
 * exactly (a reset of their own view, a place not known), so nothing is
 * guessed.
 */
function sidebarDerive(scope: "personal" | "workspace") {
  return (record: Record<string, unknown>, sent: Record<string, unknown>) => {
    const changes = Array.isArray(sent.changes)
      ? (sent.changes.filter(plainObject) as SidebarLayoutChange[])
      : [];
    if (changes.length === 0) return undefined;
    const own = plainObject(record[scope]) ? record[scope] : {};
    const workspace = plainObject(record.workspace) ? record.workspace : {};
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
          const shown = item ? shownAgain(items, item, entry.parentId, workspace.items) : undefined;
          if (!shown) return undefined;
          items = shown;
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
      // Each option the changes set, as it is in effect now and after: a
      // person's own choice, else the workspace default's, else the
      // built-in one. A person who can't read the default (not an admin)
      // sees one set back to it as "Default".
      const ownNow = (plainObject(own.options) ? own.options : {}) as SidebarLayoutOptions;
      const ownNext = (applyWorkspaceSidebarChanges(
        { version: SIDEBAR_LAYOUT_VERSION, items: [], options: ownNow },
        optionChanges,
        () => "unused",
      ).options ?? {}) as SidebarLayoutOptions;
      const defaults = plainObject(workspace.options)
        ? (workspace.options as SidebarLayoutOptions)
        : undefined;
      const inEffect = (options: SidebarLayoutOptions): Record<string, unknown> =>
        scope === "workspace"
          ? mergeSidebarOptions(options, undefined)
          : mergeSidebarOptions(defaults, options);
      const nowInEffect =
        scope === "personal" && !defaults && plainObject(record.options)
          ? { ...inEffect(ownNow), ...record.options }
          : inEffect(ownNow);
      const nextInEffect = inEffect(ownNext);
      const setBack = (key: string) =>
        scope === "personal" &&
        !defaults &&
        (ownNext as Record<string, unknown>)[key] === undefined;
      // The items' names, for items navOrder places among the entries.
      const names = new Map<string, string>();
      for (const list of [record.items, own.items])
        if (Array.isArray(list))
          for (const item of list)
            if (plainObject(item) && typeof item.id === "string")
              names.set(item.id, sidebarItemName(item));
      for (const [key, words] of Object.entries(SIDEBAR_OPTION_WORDS)) {
        const set = (options: SidebarLayoutOptions) =>
          JSON.stringify((options as Record<string, unknown>)[key]);
        if (set(ownNow) === set(ownNext)) continue;
        const now = words(nowInEffect[key], names);
        const then = setBack(key) ? "Default" : words(nextInEffect[key], names);
        if (JSON.stringify(now) === JSON.stringify(then)) continue;
        before[key] = now;
        after[key] = then;
      }
      // Apps in the Sessions list follows where apps show: one line says it.
      if (Object.hasOwn(after, "appsPlacement")) {
        delete before.sessionsShowApps;
        delete after.sessionsShowApps;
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
  inherited: boolean;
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
            inherited: tool.inherited === true,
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
const permissionWord = (value: unknown): string | undefined =>
  typeof value === "string" && Object.hasOwn(PERMISSION_WORDS, value)
    ? PERMISSION_WORDS[value]!
    : undefined;
/** A permission that follows a default, as it is in effect: "Ask (default)". */
const byDefault = (value: unknown) => {
  const word = permissionWord(value);
  return word ? `${word} (default)` : "Default";
};

/** An action's own permission; undefined when it follows its tool's. */
function actionPermission(actions: unknown, action: string): unknown {
  if (!Array.isArray(actions)) return undefined;
  const entry = actions.find(
    (candidate) => plainObject(candidate) && candidate.actionName === action,
  );
  return plainObject(entry) ? entry.permission : undefined;
}

/** A connector permissions change names at most this many tools; more aren't compared. */
const PERMISSION_TOOLS_MAX = 64;
/** Up to this many, each tool is its own "Ask → Allow" row; more read as one list. */
const PERMISSION_ROWS_MAX = 24;

/**
 * A tool's own row key: its title as people see it, used as the row's label.
 * Undefined for a title that wouldn't read as itself there (a path-like dot,
 * an id-like or secret-like name, a field the call also sends, a name that
 * reads as another field's label).
 */
function permissionRowKey(title: string, sent: Record<string, unknown>): string | undefined {
  const key = title.trim();
  if (!key || key.length > 128 || key.includes(".") || Object.hasOwn(sent, key)) return undefined;
  if (/^(id|operationId|idempotencyKey)$|Ids?$/.test(key) || secretFieldName(key)) return undefined;
  // Read in sentence case like any row ("Create pull request"), but never
  // under another field's own label ("layout" → "Sidebar").
  return toolReviewChangeLabel(key) === toolReviewFieldLabel(key) ? key : undefined;
}

/**
 * A tool's permission now and after, each tool its own row ("Update deal:
 * Ask → Allow"), or "Tool: Ask" lines when there are many; the connector
 * default as its own. One that follows a default reads as what is in
 * effect, "Ask (default)"; one set back to it, as the default then. A tool
 * whose permission in effect stays the same isn't a change.
 */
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
      before: { defaultPermission: permissionWord(record.defaultPermission) ?? "Default" },
      after: { defaultPermission: permissionWord(sent.permission) ?? "Default" },
      replaces,
    };
  }
  const tools = permissionTools(record);
  // What a tool set back to the default gets: the connector's default, when
  // it has one; else each tool's own recommended one, known only while it
  // already follows it.
  const connectorDefault = permissionWord(record.defaultPermission);
  const rows: Array<{ label: string; now: string; next: string; pinned: string }> = [];
  const names =
    sent.target === "tools" && Array.isArray(sent.toolNames)
      ? sent.toolNames.filter((name): name is string => typeof name === "string")
      : sent.target === "action" && typeof sent.toolName === "string"
        ? [sent.toolName]
        : [];
  if (names.length === 0) return undefined;
  // Every tool it changes is shown, or none: a card never shows part of it.
  if (names.length > PERMISSION_TOOLS_MAX) return undefined;
  for (const name of names) {
    const tool = tools.find((entry) => entry.name === name);
    if (!tool) return undefined;
    const toolNow = tool.inherited ? byDefault(tool.permission) : permissionWord(tool.permission);
    if (!toolNow) return undefined;
    if (sent.target === "action") {
      if (typeof sent.actionName !== "string") return undefined;
      // An action without its own permission follows its tool's.
      const own = permissionWord(actionPermission(tool.actions, sent.actionName));
      const toolInEffect = permissionWord(tool.permission);
      const next = permissionWord(sent.permission);
      rows.push({
        label: `${tool.title} › ${sent.actionName}`,
        now:
          own ?? (next !== undefined && next === toolInEffect ? next : `${toolInEffect} (default)`),
        next: next ?? `${toolInEffect} (default)`,
        pinned: own ?? `${toolInEffect} (default)`,
      });
    } else {
      const word = permissionWord(sent.permission);
      const next =
        word ??
        (connectorDefault ? `${connectorDefault} (default)` : tool.inherited ? toolNow : "Default");
      // Following a default that already gives what it sets: in effect, the same.
      const same = tool.inherited && word !== undefined && word === permissionWord(tool.permission);
      rows.push({ label: tool.title, now: same ? next : toolNow, next, pinned: toolNow });
    }
  }
  // When nothing changes in effect, it still pins each one to what it gives
  // now: shown as that ("Ask (default) → Ask"), never as nothing at all.
  if (rows.every((row) => row.now === row.next)) for (const row of rows) row.now = row.pinned;
  const keys = rows.map((row) => permissionRowKey(row.label, sent));
  if (
    rows.length <= PERMISSION_ROWS_MAX &&
    keys.every((key) => key !== undefined) &&
    new Set(keys).size === keys.length
  ) {
    const before: Record<string, string> = {};
    const after: Record<string, string> = {};
    rows.forEach((row, index) => {
      before[keys[index]!] = row.now;
      after[keys[index]!] = row.next;
    });
    return { before, after, replaces };
  }
  return {
    before: { tools: rows.map((row) => `${row.label}: ${row.now}`) },
    after: { tools: rows.map((row) => `${row.label}: ${row.next}`) },
    replaces,
  };
}

/* --------------------------------- Overrides -------------------------------- */

const SITE_ARTIFACT: AppActionReadOverride = () => ({
  action: "getWorkspaceArtifact",
  read: { at: "artifact", revision: "currentVersion.id" },
});
/** A chat's own settings, read with the chat. */
const SESSION: AppActionReadOverride = () => ({ action: "getSession", read: {} });

/** A whole-record PUT that leaves `enabled` out turns a paused record back on. */
const pausedTurnsOn = (record: Record<string, unknown>, sent: Record<string, unknown>) =>
  !Object.hasOwn(sent, "enabled") && record.enabled === false
    ? { before: { enabled: false }, after: { enabled: true } }
    : undefined;
/** The optional fields of each cloud identity, cleared when a PUT leaves them out. */
const CLOUD_IDENTITY_OPTIONAL: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // An omitted durationSeconds keeps the saved lifetime here (unlike /aws-role).
  aws: { region: "region" },
  azure: { subscriptionId: "subscriptionId" },
  gcp: { serviceAccountEmail: "serviceAccountEmail", projectId: "projectId" },
};

const READ_OVERRIDES: Readonly<Record<string, AppActionReadOverride>> = {
  // Each cloud's identity is one record of the read. PUT writes the whole
  // identity, like the AWS role below.
  putWorkspaceCloudIdentity: (_body, path) => {
    const cloud = typeof path.cloud === "string" ? path.cloud : "";
    const fields = Object.hasOwn(CLOUD_IDENTITY_OPTIONAL, cloud)
      ? CLOUD_IDENTITY_OPTIONAL[cloud]
      : undefined;
    return {
      action: "getWorkspaceCloudIdentities",
      read: fields
        ? // An omitted `enabled` keeps a paused identity paused here.
          { at: cloud, fields, replacesAll: true }
        : { at: cloud },
    };
  },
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
  updateWorkspaceArtifactAvatar: SITE_ARTIFACT,
  setWorkspaceArtifactStatus: SITE_ARTIFACT,
  updateSiteSqlSettings: () => ({ action: "getSiteSql", read: {} }),
  updateGoal: () => ({ action: "getGoal", read: { revision: "objectiveRevision" } }),
  updateSessionPin: SESSION,
  updateSessionArchive: SESSION,
  updateSessionUnattended: SESSION,
  updateSessionAttention: SESSION,
  // The role is read beside the deployment's flag. PUT writes the whole role,
  // so a region or duration it leaves out is cleared, and an `enabled` it
  // leaves out turns a paused role back on.
  putWorkspaceAwsRole: () => ({
    action: "getWorkspaceAwsRole",
    read: {
      at: "awsRole",
      fields: { region: "region", durationSeconds: "durationSeconds" },
      replacesAll: true,
      derive: pausedTurnsOn,
    },
  }),
};

/**
 * Updates paired with the GET at their own path: each checked by a test
 * that compares the update's request fields with the read's answer, so a
 * field of the same name but another shape never shows a change that isn't.
 * An update is paired only when it's listed here or above, never by finding
 * a GET at its path.
 */
export const APP_ACTION_SAME_PATH_READS: ReadonlySet<string> = new Set<string>([
  "PATCH /v1/workspaces/:workspaceId/vaults/:vaultId",
  "PUT /v1/workspaces/external/:workspaceSource/:workspaceExternalId/allowance",
  "grantSessionAdminAccess",
  "saveOrganizationInstructionPolicy",
  "setAgentCallHostPhones",
  "setDecisionCardSettings",
  "setMyDefaultExecutionTarget",
  "setOpenGeniSlackAgentUpdateSettings",
  "setOpenGeniSlackBotOrganizationAccess",
  "setOwnResourceReach",
  "setSessionInboxMute",
  "setSessionModelAccount",
  "setWorkspaceAllowance",
  "updateBillingAlertSettings",
  "updateBillingAutoTopUp",
  "updateBrowserIdentity",
  "updateCompanyProfileAgentPolicy",
  "updateConsoleSettings",
  "updateInboxSettings",
  "updateKnowledgeEntryReach",
  "updateMemberNotifications",
  "updateMemorySlackPublicationConfiguration",
  "updateModelAccountPreferences",
  "updateNetworkRoute",
  "updateOrganizationAgentAdminAccess",
  "updateOrganizationApiKey",
  "updateOrganizationInferenceResidency",
  "updateOrganizationIntegrationPolicy",
  "updateOrganizationModelAccountSettings",
  "updateOrganizationPrivacySettings",
  "updateOrganizationPrivateSessionSettings",
  "updateOrganizationRetentionPolicy",
  "updateOrganizationServiceAccount",
  "updateOrganizationWebhook",
  "updateOrganizationWorkspace",
  "updateRig",
  "updateSession",
  "updateSessionAccessDefault",
  "updateSiteAuthConnection",
  "updateSiteLimitProfile",
  "updateWorkspace",
  "updateWorkspaceModelAccountSettings",
  "updateWorkspaceWebhook",
]);

/** A read that could carry a secret is never made for a review. */
const readable = (entry: ActionCatalogEntry | undefined): entry is ActionCatalogEntry =>
  entry !== undefined &&
  entry.method.toUpperCase() === "GET" &&
  entry.browserOnly === undefined &&
  (entry.secretFields?.length ?? 0) === 0;

let samePathReads: Map<string, ActionCatalogEntry> | undefined;
function samePathRead(entry: ActionCatalogEntry): ActionCatalogEntry | undefined {
  if (!APP_ACTION_SAME_PATH_READS.has(entry.id)) return undefined;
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

/** An admin_action_call answer's body: only a whole (never cut short), successful one. */
function appActionResultBody(result: unknown): unknown {
  if (!plainObject(result) || (result.truncated !== undefined && result.truncated !== false))
    return undefined;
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
  // Never one that carries a secret, nor one only a person in the app makes.
  if ((entry.secretFields?.length ?? 0) > 0 || entry.browserOnly !== undefined) return undefined;
  const sentPath = plainObject(call.pathParameters) ? call.pathParameters : {};
  const override = Object.hasOwn(READ_OVERRIDES, entry.id) ? READ_OVERRIDES[entry.id] : undefined;
  const planned: AppActionRead | undefined = override
    ? override(body, sentPath)
    : (() => {
        const read = samePathRead(entry);
        return read ? { action: read.id, read: {} } : undefined;
      })();
  if (!planned) return undefined;
  const readEntry = findAppAction(planned.action);
  if (!readable(readEntry)) return undefined;
  // The read names the same records: the call's own path ids, as sent; a
  // workspace it leaves out is the chat's, as for the update itself.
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
