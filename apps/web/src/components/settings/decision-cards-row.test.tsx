import { beforeEach, expect, test } from "bun:test";
import type { AppContextValue } from "@opengeni/react/app/app-context";
import {
  actRun,
  registerDom,
  renderComponent,
} from "../../../../../packages/react/test/render-hook";

registerDom();
const { AppContext } = await import("@opengeni/react/app/app-context");
const { useInbox } = await import("@opengeni/react/app/lib/inbox");
const { DecisionCardsPreferenceRow } = await import("../../routes/workspace-settings");

const accountId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";

let on: boolean;
let saved: unknown[];
let cardReads: number;

beforeEach(() => {
  document.body.replaceChildren();
  on = true;
  saved = [];
  cardReads = 0;
});

const pass = (ms = 0) => actRun(() => new Promise((resolve) => setTimeout(resolve, ms)));

/** Each render is a person of its own, so nothing is remembered from the last. */
let people = 0;
function context(): AppContextValue {
  people += 1;
  return {
    client: {
      listDecisionCards: async () => {
        cardReads += 1;
        return { enabled: on, cards: [] };
      },
      listInbox: async () => ({ items: [], unreadCount: 0, needsYouCount: 0 }),
    },
    accessKeyVersion: 0,
    authSession: null,
    clientConfig: { mcpServers: [] },
    accessContext: {
      mode: "managed",
      subjectId: `user:${people}`,
      defaultAccountId: accountId,
      defaultWorkspaceId: workspaceId,
      workspaceGrants: [],
      accountGrants: [],
    },
    workspaces: [
      { id: workspaceId, accountId, name: "Personal", settings: { decisionCardsEnabled: on } },
    ],
    captureWorkspaceInvocation: () => ({}),
    ownsWorkspaceInvocation: () => true,
    updateWorkspaceSettings: async (_workspace: string, patch: Record<string, unknown>) => {
      saved.push(patch);
      on = patch.decisionCardsEnabled === true;
      return {};
    },
  } as unknown as AppContextValue;
}

/** The app's rail, which reads the Inbox and its cards for every page. */
function Rail() {
  useInbox();
  return null;
}

async function show(row: React.ReactNode) {
  const value = context();
  const view = await renderComponent(
    // oxlint-disable-next-line react/jsx-no-constructed-context-values -- one stable fixture created outside React rendering
    <AppContext.Provider value={value}>
      <Rail />
      {row}
    </AppContext.Provider>,
  );
  await pass(50);
  return view;
}

test("the workspace's switch turns cards on and refreshes the Inbox at once", async () => {
  on = false;
  await show(<DecisionCardsPreferenceRow workspaceId={workspaceId} canManage />);
  const before = cardReads;
  const toggle = document.querySelector<HTMLButtonElement>('[role="switch"]');
  expect(toggle?.getAttribute("aria-checked")).toBe("false");
  await actRun(() => toggle?.click());
  await pass(20);
  expect(saved).toEqual([{ decisionCardsEnabled: true }]);
  expect(cardReads).toBeGreaterThan(before);
});

test("someone who can't change the workspace sees the switch, locked", async () => {
  await show(<DecisionCardsPreferenceRow workspaceId={workspaceId} canManage={false} />);
  const toggle = document.querySelector<HTMLButtonElement>('[role="switch"]');
  // Still reachable, so the reason can be read.
  expect(toggle?.getAttribute("aria-disabled")).toBe("true");
  await actRun(() => toggle?.click());
  await pass(20);
  expect(saved).toEqual([]);
});
