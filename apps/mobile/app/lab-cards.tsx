// Decision cards lab: the person's stack over a shared fixture, without a
// server, for rendered review.
// Deep link: opengeni://lab-cards?scenario=stack&scheme=dark&top=20
// scenario: see DECISION_CARDS_FIXTURE_SCENARIOS. voice=on speaks a fixed
// answer without a microphone; top=<seconds> posts a new card on top then;
// change=<seconds> has the agent change the card on screen then;
// foryou=<seconds> has another agent answer it for the person;
// back=<seconds> brings an offline phone back online; more=1 says that an
// approval or question waits beside the cards; height=<points> gives the
// screen of a shorter phone; consent=1 is a person who hasn't allowed sharing
// with AI providers yet.
import {
  NativeDecisionDeck,
  useNativeDecisionStackStore,
  type UseDecisionCardVoice,
} from "@opengeni/react-native/decision-cards";
import { renderDecisionCardHtml } from "@opengeni/react-native/decision-cards/html";
import { useNativeTimelineTheme } from "@opengeni/react-native/timeline";
import { createWebMarkdownRenderer } from "@opengeni/react-native/timeline/markdown";
import {
  createDecisionCardsFixture,
  DECISION_CARDS_FIXTURE_CHANGE,
  DECISION_CARDS_FIXTURE_WORKSPACES,
  type DecisionCardsFixtureScenario,
} from "@opengeni/react/testing/decision-cards";
import { useLocalSearchParams } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useMemo, useRef, useState } from "react";
import { Image, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AiConsentLabGate } from "@/ai-consent";
import { aiConsentForCards } from "@/ai-consent-cards";
import { aiConsentLabGate } from "@/ai-consent-lab";
import { copyText } from "@/clipboard";
import { AppThemeProvider } from "@/theme";

/** The two sample pictures, by file id. */
const PICTURES: Record<string, number> = {
  "usage-a": require("../assets/lab/usage-a.webp"),
  "usage-b": require("../assets/lab/usage-b.webp"),
};

type Params = {
  scenario?: DecisionCardsFixtureScenario;
  scheme?: "light" | "dark";
  voice?: "on";
  top?: string;
  change?: string;
  foryou?: string;
  back?: string;
  more?: "1";
  height?: string;
  consent?: "1";
};

export default function CardsLab() {
  const params = useLocalSearchParams<Params>();
  return (
    <AppThemeProvider scheme={params.scheme ?? "light"}>
      {/* Each deep link is a fresh scenario, not an edit of the last one. */}
      <CardsLabBody key={JSON.stringify(params)} params={params} />
    </AppThemeProvider>
  );
}

function CardsLabBody({ params }: { params: Params }) {
  const insets = useSafeAreaInsets();
  const theme = useNativeTimelineTheme();
  // Each run of the lab is another person, so no unsent answer follows it.
  const [subjectId] = useState(() => `lab:${Date.now()}`);
  const window = useWindowDimensions();
  const under = Math.max(insets.bottom, params.height ? window.height - Number(params.height) : 0);
  const [fixture] = useState(() =>
    createDecisionCardsFixture({
      scenario: params.scenario,
      subjectId,
      pictures: Object.fromEntries(
        Object.entries(PICTURES).map(([id, asset]) => [id, Image.resolveAssetSource(asset).uri]),
      ),
    }),
  );
  const store = useNativeDecisionStackStore({ client: fixture.client, subjectId });
  const [gate] = useState(() => aiConsentLabGate({ allowed: params.consent !== "1" }));
  const permission = useMemo(() => aiConsentForCards(gate), [gate]);
  useEffect(() => void gate.refresh(), [gate]);
  const markdown = useMemo(() => createWebMarkdownRenderer({}), []);
  useEffect(() => {
    const later = (seconds: string | undefined, run: () => void) =>
      seconds ? setTimeout(run, Number(seconds) * 1000) : undefined;
    const top = later(params.top, () => {
      fixture.postOnTop();
      void store?.refresh();
    });
    const change = later(params.change, () => {
      const shown = store?.getSnapshot().current;
      if (shown) fixture.change(shown.id, DECISION_CARDS_FIXTURE_CHANGE);
      void store?.refresh();
    });
    const forYou = later(params.foryou, () => {
      const shown = store?.getSnapshot().current;
      if (shown) fixture.answerForThem(shown.id);
      void store?.refresh();
    });
    const back = later(params.back, () => {
      fixture.setOnline(true);
      store?.retry();
    });
    return () => {
      clearTimeout(top);
      clearTimeout(change);
      clearTimeout(forYou);
      clearTimeout(back);
    };
  }, [fixture, params.back, params.change, params.foryou, params.top, store]);
  if (!store) return null;
  return (
    <AiConsentLabGate gate={gate}>
      <View style={{ flex: 1, paddingTop: insets.top, backgroundColor: theme.colors.bg }}>
        <StatusBar style={params.scheme === "dark" ? "light" : "dark"} />
        <NativeDecisionDeck
          store={store}
          client={fixture.client}
          subjectId={subjectId}
          markdownFor={() => markdown}
          renderHtml={renderDecisionCardHtml}
          onOpenChat={() => undefined}
          workspaceName={workspaceName}
          onCopy={(text) => void copyText(text)}
          useVoice={params.voice === "on" ? useSpokenSample : useNoVoice}
          moreWaiting={params.more === "1"}
          also={ALSO}
          keyboardBottomOffset={under}
          permission={permission}
        />
        <View style={{ height: under }} />
      </View>
    </AiConsentLabGate>
  );
}

const ALSO = { label: "Also in your inbox", onPress: () => undefined };

const workspaceName = (id: string) =>
  DECISION_CARDS_FIXTURE_WORKSPACES.find((each) => each.id === id)?.name ?? null;

const SILENT = {
  available: false,
  status: "idle",
  error: null,
  durationSeconds: 0,
  level: null,
  maxDurationSeconds: null,
  hasSavedRecording: false,
  start: () => undefined,
  stop: () => undefined,
  cancel: () => undefined,
  retry: () => undefined,
  clearError: () => undefined,
} as const;

const useNoVoice: UseDecisionCardVoice = () => SILENT;

/** Dictation that hears the same sentence every time, without a microphone. */
const useSpokenSample: UseDecisionCardVoice = ({ setValue, scope }) => {
  const [status, setStatus] = useState<"idle" | "recording" | "transcribing">("idle");
  const [seconds, setSeconds] = useState(0);
  const write = useRef(setValue);
  write.current = setValue;
  useEffect(() => setStatus("idle"), [scope]);
  useEffect(() => {
    if (status === "idle") return;
    if (status === "transcribing") {
      const timer = setTimeout(() => {
        setStatus("idle");
        write.current("Merge it, but tell support first so they know what to answer.");
      }, 900);
      return () => clearTimeout(timer);
    }
    setSeconds(0);
    const timer = setInterval(() => setSeconds((now) => now + 0.1), 100);
    return () => clearInterval(timer);
  }, [status]);
  return {
    ...SILENT,
    available: true,
    status,
    durationSeconds: seconds,
    level: status === "recording" ? 0.35 + 0.3 * Math.sin(seconds * 9) : null,
    start: () => setStatus("recording"),
    stop: () => setStatus("transcribing"),
    cancel: () => setStatus("idle"),
  };
};
