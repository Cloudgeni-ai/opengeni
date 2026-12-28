import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  UpdateSidebarLayoutRequest,
  type AccessGrant,
  type SidebarLayoutResponse,
} from "@opengeni/contracts";
import {
  readSidebarLayoutForGrant,
  updateSidebarLayoutForGrant,
  type ApiRouteDeps,
} from "@opengeni/core";
import { contractToolInput } from "./contract-input";

type JsonResult = (value: unknown) => {
  content: Array<{ type: "text"; text: string }>;
};

const sidebarLayoutUpdateInput = contractToolInput(UpdateSidebarLayoutRequest);

/**
 * Agents read and change the sidebar like any other setting
 * (docs/sidebar-layout.md): a person's own sidebar through these tools, and
 * the workspace default when the agent holds workspace admin; otherwise the
 * same change runs as the person through admin_action_call.
 */
export function registerSidebarLayoutTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  json: JsonResult,
): void {
  server.registerTool(
    "sidebar_layout_get",
    {
      description:
        "Show the sidebar (the navigation links and groups in the left rail) as the person sees it: groups, app links (optionally to a page inside the app), agent links (to an agent's page), outside https links and live lists such as pinned or recent apps, with each item's id, icon and whether it comes from the default everyone starts with or is their own. Also lists default items they hid, each scope's revision, and the navigation options in effect (options: where apps show, as appsPlacement sessions (rows in the Sessions list), section (an Apps section of their own below Sessions) or hidden; which built-in rail entries are hidden, which settings entries show at the top of the settings rail). Use it before sidebar_layout_update to find item ids.",
      inputSchema: {},
    },
    async () => json(withoutAppState(await readSidebarLayoutForGrant(deps, grant))),
  );
  server.registerTool(
    "sidebar_layout_update",
    {
      description:
        "Change the sidebar with a list of changes applied together. scope personal changes only this person's sidebar: add items, remove (hides a workspace item, deletes their own), show a hidden item, move to reorder, update their own items (rename a group with label), or reset to the workspace default. scope workspace changes everyone's default and needs workspace admin; when you lack it, run the same request as the person with admin_action_call (action 'PATCH /v1/workspaces/:workspaceId/sidebar-layout'). An app link takes the app's id and an optional page path such as /releases; an agent link (type agent) takes the agent's id and shows its name and avatar, only to people who can see the agent; outside links must be https. Groups hold links and lists but not other groups. Place items with beforeId or afterId (a neighbouring item's id in the target level) rather than index; if several are given, beforeId wins, then afterId, then index, and none means the end. In personal changes, workspace items stay in their group. Omit an item's id to have one made. A person's own item ids always start with my-: a given id without it is prefixed (docs becomes my-docs), so use the ids in the answer for later changes; workspace ids can't start with my-. App links, outside links and groups take an optional icon, a lucide icon name from a fixed set (such as rocket, chart-line, book-open; update with icon null to remove it); an outside link without one shows its site's icon. The options change sets navigation options for the scope, each optional and null to clear (personal back to the default's, workspace back to today's behaviour): appsPlacement (where apps show: sessions keeps them as rows in the Sessions list, section gives them their own Apps section below Sessions, hidden lists their chats as ordinary chats with no app rows; use it for requests such as 'give apps their own section' or 'I don't want apps in the sidebar'; the older sessionsShowApps false equals hidden and true equals sessions), hiddenNavEntries (built-in rail entries to hide: inbox, capabilities, knowledge, automations, agents, meetings, artifacts, apps, get_started), and navOrder and navSetup (the built-in rail entries in order: navOrder lists the top-level entry ids, with setup standing for the folded More group, and navSetup the ids inside that group; ids are the hiddenNavEntries ones plus new_session and page names such as insights or settings; new_session and inbox stay at the top level; entries left out keep their place; navOrder may also hold item:<id> to put that top-level sidebar item just after the entry before it, for example above inbox; items it leaves out follow the entries, and the layout's own item order follows navOrder, with a top-level move carrying the item's key along). A recent_apps live list holds the apps the person opened or edited last; put one in a group (for example Apps) and update its label or limit like any item. Pass expectedRevision from sidebar_layout_get to refuse a concurrent change instead of applying on top of it.",
      inputSchema: sidebarLayoutUpdateInput,
    },
    async (args) =>
      json(
        withoutAppState(
          await updateSidebarLayoutForGrant(deps, grant, UpdateSidebarLayoutRequest.parse(args)),
        ),
      ),
  );
}

/** `apps` is for the sidebar's own menus; the items already say what an agent needs. */
export function withoutAppState({ apps: _apps, ...layout }: SidebarLayoutResponse) {
  return layout;
}
