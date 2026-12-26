import { useEffect, useState, type ReactNode } from "react";
import { DecisionDeck } from "@opengeni/react/app/components/decision-cards/deck";
import { AppContext } from "@opengeni/react/app/app-context";
import { DecisionStackStore } from "@opengeni/react/decision-cards-model";
import {
  createDecisionCardsFixture,
  DECISION_CARDS_FIXTURE_CHANGE,
  DECISION_CARDS_FIXTURE_SCENARIOS,
  DECISION_CARDS_FIXTURE_SUBJECT,
  DECISION_CARDS_FIXTURE_WORKSPACES,
  type DecisionCardsFixture,
  type DecisionCardsFixtureScenario,
} from "@opengeni/react/testing/decision-cards";
import { Button } from "@opengeni/react/ui/button";
import usageA from "../../../../../mobile/assets/lab/usage-a.webp";
import usageB from "../../../../../mobile/assets/lab/usage-b.webp";
import { AlsoInInbox } from "../../../components/inbox-also";
import { KitCanvas, KitSection } from "../kit";

/*
 * DEV only. The production stack of decision cards over the fixture the phone's
 * lab uses too. `?scenario=` opens one, `&fill=1` gives it the whole window as
 * the Inbox does, `&voice=1` hears the same sentence every time it records.
 * `&change=8` lets the agent change the card on screen after eight seconds,
 * `&back=8` brings the connection back in the offline scenario, `&news=4` posts
 * a new card after four seconds, and `&foryou=4` lets another agent answer the
 * card on screen.
 */

const SPOKEN = "Yes, but send it to me first and leave the prices out.";

function context(fixture: DecisionCardsFixture, voice: boolean) {
  return {
    client: { ...fixture.client, transcribeAudio: async () => ({ text: SPOKEN }) },
    clientConfig: {
      voiceInput: voice
        ? {
            available: true,
            maxDurationSeconds: 300,
            maxUploadBytes: 25_000_000,
            acceptedMimeTypes: ["audio/webm", "audio/webm;codecs=opus", "audio/mp4"],
          }
        : { available: false },
      mcpServers: [],
    },
    accessContext: {
      subjectId: DECISION_CARDS_FIXTURE_SUBJECT,
      workspaceGrants: [],
      accountGrants: [],
    },
    workspaces: DECISION_CARDS_FIXTURE_WORKSPACES,
  };
}

function Stage({ children, fill }: { children: ReactNode; fill: boolean }) {
  return fill ? (
    <div className="fixed inset-0 z-40 flex flex-col bg-bg">{children}</div>
  ) : (
    <KitCanvas padding={false} className="flex h-[800px] flex-col overflow-hidden">
      {children}
    </KitCanvas>
  );
}

function Deck(props: {
  scenario: DecisionCardsFixtureScenario;
  fill: boolean;
  voice: boolean;
  change: number;
  back: number;
  news: number;
  forYou: number;
}) {
  const [{ sample, store, value }] = useState(() => {
    const fixture = createDecisionCardsFixture({
      scenario: props.scenario,
      pictures: { "usage-a": usageA, "usage-b": usageB },
    });
    const started = new DecisionStackStore({
      client: fixture.client,
      subjectId: DECISION_CARDS_FIXTURE_SUBJECT,
    });
    void started.start();
    return { sample: fixture, store: started, value: context(fixture, props.voice) as never };
  });
  useEffect(() => {
    const later = (seconds: number, run: () => void) =>
      seconds > 0 ? setTimeout(run, seconds * 1000) : undefined;
    const change = later(props.change, () => {
      const shown = store.getSnapshot().current;
      if (shown) sample.change(shown.id, DECISION_CARDS_FIXTURE_CHANGE);
      void store.refresh();
    });
    const back = later(props.back, () => {
      sample.setOnline(true);
      store.retry();
    });
    const news = later(props.news, () => {
      sample.postOnTop();
      void store.refresh();
    });
    const forYou = later(props.forYou, () => {
      const shown = store.getSnapshot().current;
      if (shown) sample.answerForThem(shown.id);
      void store.refresh();
    });
    return () => {
      clearTimeout(forYou);
      clearTimeout(news);
      clearTimeout(change);
      clearTimeout(back);
    };
  }, [sample, props.back, props.change, props.forYou, props.news, store]);
  return (
    <AppContext.Provider value={value}>
      <Stage fill={props.fill}>
        <DecisionDeck
          store={store}
          subjectId={DECISION_CARDS_FIXTURE_SUBJECT}
          also={<AlsoInInbox workspaceId={DECISION_CARDS_FIXTURE_WORKSPACES[0]!.id} />}
        />
      </Stage>
    </AppContext.Provider>
  );
}

export default function DecisionCardsSection() {
  const [asked] = useState(() => new URLSearchParams(window.location.search));
  const [scenario, setScenario] = useState<DecisionCardsFixtureScenario>(
    () =>
      DECISION_CARDS_FIXTURE_SCENARIOS.find((each) => each === asked.get("scenario")) ?? "stack",
  );
  return (
    <KitSection sectionKey="page-decision-cards">
      <div className="flex flex-wrap items-center gap-2">
        {DECISION_CARDS_FIXTURE_SCENARIOS.map((each) => (
          <Button
            key={each}
            size="sm"
            variant={each === scenario ? "default" : "outline"}
            onClick={() => setScenario(each)}
          >
            {each}
          </Button>
        ))}
      </div>
      <Deck
        key={scenario}
        scenario={scenario}
        fill={asked.get("fill") === "1"}
        voice={asked.get("voice") === "1"}
        change={Number(asked.get("change"))}
        back={Number(asked.get("back"))}
        news={Number(asked.get("news"))}
        forYou={Number(asked.get("foryou"))}
      />
    </KitSection>
  );
}
