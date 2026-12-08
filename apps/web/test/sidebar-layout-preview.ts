// A stand-in for the sidebar layout API (docs/sidebar-layout.md) for the rail
// preview: the requests, merge and changes are the real ones from
// @opengeni/contracts, the person's changes are kept in localStorage so a
// reload shows what was saved, and `window.sidebarLayoutQa` reads them.
import type { OpenGeniClient, SidebarLayoutResponse } from "@opengeni/sdk";
import {
  applyPersonalSidebarChanges,
  EMPTY_SIDEBAR_PERSONAL_CHANGES,
  knownSidebarOptions,
  mergeSidebarLayout,
  mergeSidebarOptions,
  readStoredSidebarPersonalChanges,
  SIDEBAR_LAYOUT_VERSION,
  sidebarPersonalChangesCustomized,
  UpdateSidebarLayoutRequest,
  type ResolvedSidebarItem,
  type StoredSidebarLayout,
  type StoredSidebarPersonalChanges,
} from "@opengeni/contracts/sidebar-layout";

const APP_TITLES: Readonly<Record<string, string>> = {
  "4c52196e-3f59-4ba0-8b0e-b8b1dc168a45": "CRM",
  "3e4ba680-762c-4508-9dd6-c9ffa5af63d7": "Agent work",
  "afab43d6-a136-4c06-8ded-d8cc32d61897": "Incidents",
  "18f6cc27-43cc-43ec-b87b-27b552f4bfdb": "Abuse",
  "6a0e1a5e-8a3f-4b7e-9d6c-0b5e2f4a7c11": "Release notes",
};
const PINNED_APPS = [
  "6a0e1a5e-8a3f-4b7e-9d6c-0b5e2f4a7c11",
  "4c52196e-3f59-4ba0-8b0e-b8b1dc168a45",
];

/** The workspace default: two app links an admin added. */
const WORKSPACE: StoredSidebarLayout = {
  version: SIDEBAR_LAYOUT_VERSION,
  items: [
    {
      id: "app-agent-work",
      type: "app",
      appId: "3e4ba680-762c-4508-9dd6-c9ffa5af63d7",
      icon: "git-pull-request",
    },
    {
      id: "app-incidents",
      type: "app",
      appId: "afab43d6-a136-4c06-8ded-d8cc32d61897",
      icon: "bug",
    },
  ],
};

/**
 * `?layout=customized`: a person who already changed their sidebar before
 * routes and apps shared one order (their own apps, their rail order);
 * `?layout=default`: someone who never changed anything; `?layout=pinned`:
 * the default with a Pinned apps list as well; `?layout=ordered`: an admin
 * put Incidents above Inbox in the default, and the person, with no rail
 * order of their own, lists their CRM first.
 */
const SCENARIOS: Readonly<Record<string, StoredSidebarPersonalChanges>> = {
  default: EMPTY_SIDEBAR_PERSONAL_CHANGES,
  pinned: EMPTY_SIDEBAR_PERSONAL_CHANGES,
  ordered: {
    version: SIDEBAR_LAYOUT_VERSION,
    hidden: [],
    added: [
      {
        parentId: null,
        item: {
          id: "my-crm",
          type: "app",
          appId: "4c52196e-3f59-4ba0-8b0e-b8b1dc168a45",
          icon: "users",
        },
      },
    ],
    order: { root: ["my-crm", "app-agent-work", "app-incidents"] },
  },
  customized: {
    version: SIDEBAR_LAYOUT_VERSION,
    hidden: [],
    added: [
      {
        parentId: null,
        item: {
          id: "my-crm",
          type: "app",
          appId: "4c52196e-3f59-4ba0-8b0e-b8b1dc168a45",
          icon: "users",
        },
      },
      {
        parentId: null,
        item: {
          id: "my-abuse",
          type: "app",
          appId: "18f6cc27-43cc-43ec-b87b-27b552f4bfdb",
          icon: "shield-check",
        },
      },
    ],
    order: { root: ["my-crm", "app-agent-work", "app-incidents", "my-abuse"] },
    options: {
      sessionsShowApps: true,
      appsPlacement: "section",
      navOrder: ["new_session", "inbox", "agents", "apps", "meetings", "capabilities", "setup"],
      navSetup: ["get_started", "automations", "knowledge", "artifacts"],
    },
  },
};

const STORAGE_KEY = "opengeni.preview.sidebar-layout";

export type SidebarLayoutQa = {
  /** The person's stored changes, as the API keeps them. */
  personal: () => StoredSidebarPersonalChanges;
  /** Every update request, in order. */
  requests: unknown[];
};

declare global {
  interface Window {
    sidebarLayoutQa?: SidebarLayoutQa;
  }
}

/** The layout API for `scenario`, or null when the preview has no sidebar layout. */
export function sidebarLayoutPreviewClient(
  scenario: string | null,
): Pick<OpenGeniClient, "getSidebarLayout" | "updateSidebarLayout"> | null {
  if (!scenario || !(scenario in SCENARIOS)) return null;
  const workspace: StoredSidebarLayout =
    scenario === "pinned"
      ? {
          ...WORKSPACE,
          items: [
            ...WORKSPACE.items,
            { id: "pinned-apps", type: "live_list", list: "pinned_apps" },
          ],
        }
      : scenario === "ordered"
        ? {
            ...WORKSPACE,
            options: {
              navOrder: ["new_session", "item:app-incidents", "inbox", "agents", "apps", "setup"],
            },
          }
        : WORKSPACE;
  const saved = (() => {
    try {
      const raw = window.localStorage.getItem(`${STORAGE_KEY}:${scenario}`);
      return raw ? (JSON.parse(raw) as { personal: unknown; revision: number }) : null;
    } catch {
      return null;
    }
  })();
  let personal = readStoredSidebarPersonalChanges(saved?.personal ?? SCENARIOS[scenario]);
  let revision = saved?.revision ?? (scenario === "customized" ? 53 : 0);
  const requests: unknown[] = [];
  window.sidebarLayoutQa = { personal: () => structuredClone(personal), requests };

  const resolve = (): SidebarLayoutResponse => {
    const merged = mergeSidebarLayout(workspace, personal);
    const one = (item: (typeof merged.items)[number]): ResolvedSidebarItem | null => {
      switch (item.type) {
        case "app":
          return {
            id: item.id,
            origin: item.origin,
            type: "app",
            appId: item.appId,
            path: item.path ?? null,
            label: item.label ?? APP_TITLES[item.appId] ?? "App",
            ...(item.label ? { renamed: true } : {}),
            ...(item.icon ? { icon: item.icon } : {}),
          };
        case "live_list":
          return {
            id: item.id,
            origin: item.origin,
            type: "live_list",
            list: item.list,
            label: item.label ?? "Pinned apps",
            limit: item.limit ?? 5,
            apps: PINNED_APPS.map((appId) => ({ appId, title: APP_TITLES[appId]! })),
          };
        case "group":
          return {
            id: item.id,
            origin: item.origin,
            type: "group",
            label: item.label,
            collapsed: item.collapsed ?? false,
            items: item.items.flatMap((child) => {
              const resolved = one(child as (typeof merged.items)[number]);
              return resolved && resolved.type !== "group" ? [resolved] : [];
            }),
          };
        default:
          return null;
      }
    };
    const options = knownSidebarOptions(personal.options);
    return {
      items: merged.items.flatMap((item) => one(item) ?? []),
      hidden: merged.hidden.flatMap((entry) => {
        const item = one(entry.item);
        return item ? [{ parentId: entry.parentId, item }] : [];
      }),
      personal: {
        available: true,
        revision,
        customized: sidebarPersonalChangesCustomized(personal),
        ...(options ? { options } : {}),
      },
      workspace: { revision: 21, canEdit: false },
      options: mergeSidebarOptions(workspace.options, options),
    };
  };

  return {
    getSidebarLayout: async () => resolve(),
    updateSidebarLayout: async (_workspaceId, request) => {
      requests.push(structuredClone(request));
      // The API's own validation, so a request it would refuse fails here too.
      const parsed = UpdateSidebarLayoutRequest.parse(request);
      personal = applyPersonalSidebarChanges(workspace, personal, parsed.changes, () =>
        Math.random().toString(36).slice(2, 10),
      );
      revision += 1;
      window.localStorage.setItem(
        `${STORAGE_KEY}:${scenario}`,
        JSON.stringify({ personal, revision }),
      );
      return resolve();
    },
  } as Pick<OpenGeniClient, "getSidebarLayout" | "updateSidebarLayout">;
}
