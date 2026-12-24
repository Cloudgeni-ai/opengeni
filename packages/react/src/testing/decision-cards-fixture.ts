/*
 * A person's stack of decision cards without a server, for the labs of the
 * mobile and web apps and for rendered review. Every agent, name and number
 * here is invented.
 */
import {
  OpenGeniApiError,
  type AnswerDecisionCardRequest,
  type DecisionCard,
  type UpdateDecisionCardRequest,
} from "@opengeni/sdk";
import type { DecisionCardsClient } from "../decision-cards-model";

export const DECISION_CARDS_FIXTURE_SCENARIOS = [
  "stack",
  "one",
  // Two choices, and the agent suggests neither.
  "choose",
  "long",
  "empty",
  "loading",
  "error",
  "offline",
  "answered-elsewhere",
] as const;
export type DecisionCardsFixtureScenario = (typeof DECISION_CARDS_FIXTURE_SCENARIOS)[number];

export const DECISION_CARDS_FIXTURE_SUBJECT = "user:reader";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const day = (days: number): string =>
  new Date(Date.now() + days * DAY).toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
  });

type Sample = Partial<DecisionCard> & Pick<DecisionCard, "id" | "title" | "sessionTitle">;

let sequence = 0;

/** Tomorrow at this hour, as the texts say it. */
function tomorrowAt(hour: number): Date {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(hour, 0, 0, 0);
  return date;
}

function sample(over: Sample): DecisionCard {
  const at = new Date(Date.now() - 40 * 60_000).toISOString();
  return {
    workspaceId: "fixture",
    sessionId: `chat-${over.id}`,
    sessionAvatar: null,
    agentId: null,
    kind: "decision",
    body: "",
    ifYouWait: null,
    suggestion: null,
    facts: [],
    draft: null,
    pictures: [],
    choices: [],
    suggestedChoiceId: null,
    link: null,
    yesLabel: "Yes",
    noLabel: "No",
    changed: null,
    decideBy: null,
    state: "waiting",
    revision: 1,
    awayUntil: null,
    failed: false,
    answers: [],
    eventSequence: ++sequence,
    createdAt: at,
    updatedAt: at,
    ...over,
  };
}

const answered = (said: string, over: Partial<DecisionCard["answers"][number]> = {}) => ({
  id: `answer-${++sequence}`,
  revision: 1,
  by: { subjectId: DECISION_CARDS_FIXTURE_SUBJECT, label: "Ingrid Solberg" },
  agentSessionId: null,
  answer: "words" as const,
  choiceId: null,
  said,
  createdAt: new Date(Date.now() - 3 * HOUR).toISOString(),
  ...over,
});

function samples(): DecisionCard[] {
  return [
    sample({
      id: "merge",
      sessionTitle: "Release agent",
      sessionAvatar: { kind: "icon", icon: "rocket", hue: 255 },
      title: "Merge the fix for messages that vanish when a phone loses signal?",
      ifYouWait: "About 40 messages a day keep disappearing.",
      body: "If the signal drops while you send, the message is gone and nothing tells you. With the fix the phone keeps it and sends it when it is back online.",
      facts: [
        { label: "Before", value: "6 of 50 lost" },
        { label: "After", value: "0 of 50 lost" },
        { label: "Review", value: "Second agent, nothing open" },
      ],
      suggestion: {
        pick: "Merge now.",
        downside: "A message sent in a tunnel can arrive minutes late. It is marked as late.",
      },
      yesLabel: "Merge",
      noLabel: "Don't merge",
    }),
    sample({
      id: "usage",
      sessionTitle: "Design agent",
      sessionAvatar: { kind: "icon", icon: "pen-tool", hue: 330 },
      title: "Which Usage page should the phone get?",
      ifYouWait: "I have nothing else to build. The work stands still.",
      body: "Both are ready to build and take the same time. Press a picture to see it large.",
      choices: [
        {
          id: "a",
          label: "What's left",
          note: "One number",
          picture: { fileId: "usage-a", shows: "Usage page with one large number, 62% left" },
        },
        {
          id: "b",
          label: "Day by day",
          note: "A chart",
          picture: { fileId: "usage-b", shows: "Usage page with a bar for each day" },
        },
      ],
      suggestedChoiceId: "a",
      suggestion: {
        pick: "What's left. People open this page to see if they will run out.",
        downside: "You can't see which day used the most.",
      },
      yesLabel: "Choose it",
      noLabel: "Neither",
    }),
    sample({
      id: "email",
      sessionTitle: "Hosting offer",
      sessionAvatar: { kind: "icon", icon: "mail", hue: 45 },
      title: "Send this reply to Nordlys Hosting?",
      ifYouWait: "Their offer ends tomorrow at 17:00.",
      decideBy: tomorrowAt(17).toISOString(),
      body: "They dropped the price by 15% if we decide this week. This accepts the price and asks for a shorter notice period.",
      draft: {
        to: "Ida Berg, Nordlys Hosting",
        subject: "Re: Offer for next year",
        text: "Hi Ida,\n\nThe new price works for us. Could you change the notice period from six months to three? Then we can sign this week.",
      },
      suggestion: {
        pick: "Send it as it is.",
        downside: "If they say no to three months, we still have to decide on six.",
      },
      yesLabel: "Send it",
      noLabel: "Don't send",
    }),
    sample({
      id: "digest",
      sessionTitle: "Weekly summary email",
      sessionAvatar: { kind: "icon", icon: "megaphone", hue: 20 },
      title: "Stop the weekly email for people who never open it?",
      ifYouWait: "It goes out again on Monday at 08:00.",
      revision: 2,
      answers: [answered("How many is that, and can they get it back?")],
      changed: "It is 312 of 1,140 people. Each gets one last email with a button to keep it.",
      body: "Mail services have started putting our email in spam because so many never open it. Stopping it for those people helps it reach the rest.",
      suggestion: {
        pick: "Stop it for them.",
        downside: "Some read it without being counted. The last email catches most of those.",
      },
      yesLabel: "Stop it",
      noLabel: "Keep sending",
    }),
    sample({
      id: "move",
      sessionTitle: "Database move",
      sessionAvatar: { kind: "icon", icon: "database", hue: 100 },
      title: "When can everything be down for four minutes?",
      ifYouWait: "Nothing breaks. The old database costs $14 a day until we move.",
      body: "The new database is ready and tested. Nobody can use the product while we switch over.",
      choices: [
        { id: "sun", label: `${day(4)} at 06:00`, note: "2 people were online last time" },
        { id: "night", label: "Tonight at 03:00", note: "About 30 people online" },
      ],
      suggestedChoiceId: "sun",
      suggestion: {
        pick: "The quiet morning.",
        downside: "A few more days of paying for both.",
      },
      yesLabel: "Take it",
      noLabel: "Neither",
    }),
    sample({
      id: "terms",
      sessionTitle: "App releases",
      sessionAvatar: { kind: "icon", icon: "shield-check", hue: 285 },
      title: "Accept the app store's new developer terms",
      ifYouWait: `From ${day(9)} we can't send out app updates.`,
      decideBy: new Date(Date.now() + 7 * DAY).toISOString(),
      body: "Only the account holder can do this, and that is you. Sign in, read the notice at the top and press Accept. It takes about a minute.",
      link: { label: "Open the developer page", url: "https://example.com/account" },
      yesLabel: "Done",
      noLabel: "I can't",
    }),
    sample({
      id: "tests",
      kind: "fyi",
      sessionTitle: "Test runs",
      sessionAvatar: { kind: "icon", icon: "flask-conical", hue: 200 },
      title: "I turned off the long nightly test run",
      body: "In 60 nights it found nothing that the short run had missed, and it cost $11 a night. The short run still checks every change.",
      yesLabel: "Got it",
      noLabel: null,
    }),
    sample({
      id: "search",
      kind: "fyi",
      sessionTitle: "Slow search",
      sessionAvatar: { kind: "icon", icon: "search", hue: 220 },
      title: "Search was slow this morning and is fine again",
      body: "From 08:10 to 08:35 a search took about 6 seconds instead of under one. A rebuild ran at the wrong time. It now only runs at night.",
      yesLabel: "Got it",
      noLabel: null,
    }),
    sample({
      id: "import",
      sessionTitle: "Stuck import",
      sessionAvatar: { kind: "icon", icon: "headset", hue: 150 },
      title: "Restart the import that has been stuck since this morning?",
      state: "with_agent",
      answers: [answered("Restart it and tell the customer how long it takes.")],
    }),
    sample({
      id: "backup",
      sessionTitle: "Nightly backups",
      title: "Buy 4 TB more backup space for $96 a year?",
      ifYouWait: `The disk is full around ${day(11)}. Then backups stop.`,
      yesLabel: "Buy it",
      noLabel: "Don't buy",
      state: "away",
      awayUntil: new Date(Date.now() + 3 * DAY).toISOString(),
    }),
    sample({
      id: "names",
      sessionTitle: "Plan names",
      title: "Call the new plan “Team”?",
      state: "done",
      answers: [answered("Yes, Team", { answer: "yes" })],
    }),
    sample({
      id: "copy",
      sessionTitle: "Help pages",
      title: "Publish the new help pages?",
      state: "done",
      failed: true,
      answers: [answered("Publish", { answer: "yes" })],
    }),
  ];
}

const long = (): DecisionCard =>
  sample({
    id: "long",
    sessionTitle: "Moving every customer to the new storage without anyone noticing",
    title:
      "Move the last 1,400 customers to the new storage this week, although 12 of them have files we can't check in advance?",
    ifYouWait:
      "Both storages keep running, which costs about $310 a week. The old one is switched off for everybody on 31 March.",
    body: [
      "The first 9,800 customers have moved. Nothing was lost, and the slowest move took four minutes.",
      "**What is different about the 12.** Their files were saved by a very old version, so our check can't read them before the move. We can only compare them afterwards.",
      "- 9 of them have not signed in for a year\n- 2 are test accounts\n- 1 is a real customer with 214 files",
      "If a file differs, we restore it from the old storage, which takes about a minute. I have tried this on copies of all 12 and every file came out the same.",
      "The other choice is to ask the 12 first. That holds up the switch-off, because some of them never answer.",
    ].join("\n\n"),
    facts: [
      { label: "Moved so far", value: "9,800 of 11,200 customers" },
      { label: "Files that differed", value: "None" },
      { label: "Time without access", value: "Up to four minutes for each customer" },
    ],
    suggestion: {
      pick: "Move all of them, and the real customer last, while I watch it.",
      downside: "That one customer may have to wait a minute for a file on the first day.",
    },
    yesLabel: "Move all of them this week",
    noLabel: "Leave the 12 out for now",
  });

const offline = () => new TypeError("Network request failed");

export type DecisionCardsFixture = {
  client: DecisionCardsClient & {
    getFile: (workspaceId: string, fileId: string) => Promise<never>;
    createFileDownloadUrl: (
      workspaceId: string,
      fileId: string,
    ) => Promise<{ url: string; expiresAt: string }>;
    getAgent: () => Promise<never>;
    getRetainedArtifact: () => Promise<never>;
    createRetainedArtifactDownloadUrl: () => Promise<never>;
  };
  /** What the server got, oldest first. */
  answers: AnswerDecisionCardRequest[];
  /** Turns the connection off and on. */
  setOnline: (online: boolean) => void;
  /** The agent changes a card, which makes it another version. */
  change: (id: string, over: Partial<DecisionCard>) => void;
  /** An agent puts a new card on top, as when one is posted while you read. */
  postOnTop: () => void;
};

/** What an agent makes of the card on screen while the person is at it. */
export const DECISION_CARDS_FIXTURE_CHANGE: Partial<DecisionCard> = {
  title: "Merge the fix and restart the message service tonight?",
  changed: "It also needs a restart now, which takes about 20 seconds.",
};

/** A stack that answers, comes back and fails as the API's does. */
export function createDecisionCardsFixture(options: {
  scenario?: DecisionCardsFixtureScenario | undefined;
  /** Addresses of the two sample pictures, by file id. */
  pictures: Readonly<Record<string, string>>;
}): DecisionCardsFixture {
  const scenario = options.scenario ?? "stack";
  let online = scenario !== "offline";
  let cards =
    scenario === "empty"
      ? samples().filter((card) => card.state !== "waiting")
      : scenario === "one"
        ? samples().slice(0, 1)
        : scenario === "choose"
          ? samples().flatMap((card) =>
              card.id === "move" ? [{ ...card, suggestedChoiceId: null, suggestion: null }] : [],
            )
          : scenario === "long"
            ? [long(), ...samples()]
            : samples();
  let firstRead = true;
  let failures = scenario === "error" ? 1 : 0;
  const answers: AnswerDecisionCardRequest[] = [];

  const set = (id: string, over: Partial<DecisionCard>): DecisionCard => {
    cards = cards.map((card) => (card.id === id ? { ...card, ...over } : card));
    return cards.find((card) => card.id === id)!;
  };
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const refuse = async (): Promise<never> => {
    throw new Error("Not in the fixture");
  };

  const client: DecisionCardsFixture["client"] = {
    listDecisionCards: async () => {
      await wait(250);
      if (scenario === "loading") return await new Promise<never>(() => undefined);
      if (failures > 0) {
        failures -= 1;
        throw offline();
      }
      // The first read works, so there is something to answer without a connection.
      if (!online && !firstRead) throw offline();
      firstRead = false;
      return { enabled: true, cards };
    },
    answerDecisionCard: async (target, request) => {
      await wait(300);
      if (!online) throw offline();
      const card = cards.find((each) => each.id === target.id)!;
      if (card.answers.some((answer) => answer.id === request.answerId)) return card;
      if (scenario === "answered-elsewhere") {
        const now = set(card.id, {
          state: "with_agent",
          answers: [
            ...card.answers,
            answered("Not before Monday", {
              by: { subjectId: "user:other", label: "Jonas Lie" },
            }),
          ],
        });
        throw new OpenGeniApiError(409, JSON.stringify({ reason: "answered", card: now }));
      }
      answers.push(request);
      const choice = card.choices.find((each) => each.id === request.choiceId);
      const button =
        choice?.label ?? (request.answer === "no" ? (card.noLabel ?? "No") : card.yesLabel);
      const alone = request.answer === "words" || request.answer === "seen";
      // As the server writes it: the button, then what they added.
      const said = [alone ? null : button, request.text].filter(Boolean).join("\n\n");
      const settled = set(card.id, {
        state: "with_agent",
        answers: [
          ...card.answers,
          answered(said, {
            id: request.answerId,
            revision: card.revision,
            answer: request.answer,
            choiceId: request.choiceId ?? null,
            createdAt: new Date().toISOString(),
          }),
        ],
      });
      setTimeout(() => set(card.id, { state: "done" }), 20_000);
      return settled;
    },
    updateDecisionCard: async (target, request: UpdateDecisionCardRequest) => {
      await wait(300);
      if (!online) throw offline();
      const until = request.awayUntil ?? null;
      return set(target.id, { state: until ? "away" : "waiting", awayUntil: until });
    },
    getFile: refuse,
    getAgent: refuse,
    getRetainedArtifact: refuse,
    createRetainedArtifactDownloadUrl: refuse,
    createFileDownloadUrl: async (_workspaceId, fileId) => {
      const url = options.pictures[fileId];
      if (!url) throw new Error(`No picture ${fileId}`);
      return { url, expiresAt: new Date(Date.now() + DAY).toISOString() };
    },
  };
  return {
    client,
    answers,
    setOnline: (value) => {
      online = value;
    },
    change: (id, over) => {
      const card = cards.find((each) => each.id === id)!;
      set(id, { revision: card.revision + 1, ...over });
    },
    postOnTop: () => {
      cards = [
        sample({
          id: `new-${++sequence}`,
          sessionTitle: "Support agent",
          sessionAvatar: { kind: "icon", icon: "headset", hue: 150 },
          title: "Give the customer who waited two days their money back?",
          ifYouWait: "They leave tonight if they hear nothing.",
          suggestion: { pick: "Pay back this month.", downside: "It is $48." },
          yesLabel: "Pay it back",
          noLabel: "Don't",
        }),
        ...cards,
      ];
    },
  };
}
