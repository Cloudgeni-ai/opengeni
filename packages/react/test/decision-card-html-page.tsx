// The page `decision-card-html.browser.e2e.ts` opens: the production stack with
// one card, whose middle is the HTML in the address.
import { createRoot } from "react-dom/client";
import { AppContext } from "../src/app/app-context";
import { DecisionDeck } from "../src/app/components/decision-cards/deck";
import { configurePageAppHost } from "../src/app/lib/app-host";
import type { LinkProps, NavigationHost } from "../src/app/lib/navigation";
import { DecisionStackStore } from "../src/decision-cards-model";
import {
  createDecisionCardsFixture,
  DECISION_CARDS_FIXTURE_SUBJECT,
  DECISION_CARDS_FIXTURE_WORKSPACES,
} from "../src/testing/decision-cards-fixture";

configurePageAppHost({
  navigation: {
    useNavigate: () => async () => {},
    Link: ({ children, className }: LinkProps) => (
      <a href="#chat" className={className}>
        {children as never}
      </a>
    ),
  } as unknown as NavigationHost,
});

const asked = new URLSearchParams(location.search);
const fixture = createDecisionCardsFixture({
  scenario: "drawn-deposit",
  pictures: {},
  html: asked.get("html") ?? undefined,
});
if (asked.has("choices")) {
  fixture.change("deposit", {
    changed: null,
    choices: [
      { id: "once", label: "All of it at once" },
      { id: "parts", label: "In two parts" },
    ],
    suggestedChoiceId: "once",
  });
}
const store = new DecisionStackStore({
  client: fixture.client,
  subjectId: DECISION_CARDS_FIXTURE_SUBJECT,
  // Only where a test comes back to a card: the others start from nothing.
  storage: asked.has("choices") ? localStorage : null,
});
void store.start();
Object.assign(window, {
  decisionCardAnswers: fixture.answers,
  /** Has the agent, or another device, do something to the stack. */
  decisionCards: async (what: "change" | "answer" | "answerNext" | "post") => {
    const shown = store.getSnapshot().current!;
    if (what === "change") fixture.change(shown.id, { html: null });
    if (what === "answer") fixture.answerForThem(shown.id);
    if (what === "answerNext") fixture.answerForThem(store.getSnapshot().next!.id);
    if (what === "post") fixture.postOnTop();
    await store.refresh();
  },
});

const context = {
  client: fixture.client,
  clientConfig: { voiceInput: { available: false }, mcpServers: [] },
  accessContext: {
    subjectId: DECISION_CARDS_FIXTURE_SUBJECT,
    workspaceGrants: [],
    accountGrants: [],
  },
  workspaces: DECISION_CARDS_FIXTURE_WORKSPACES,
};

createRoot(document.querySelector("#root")!).render(
  <AppContext.Provider value={context as never}>
    <div className="fixed inset-0 flex flex-col">
      <DecisionDeck store={store} subjectId={DECISION_CARDS_FIXTURE_SUBJECT} />
    </div>
  </AppContext.Provider>,
);
