/*
 * A person's stack of decision cards without a server, for the labs of the
 * mobile and web apps and for rendered review. Every agent, name and number
 * here is invented.
 */
import {
  OpenGeniApiError,
  toolReviewAction,
  toolReviewDetails,
  toolReviewFields,
  type AnswerDecisionCardRequest,
  type AnsweredDecisionCardRequest,
  type DecisionCard,
  type HumanInputQuestion,
  type OpenGeniClient,
  type SessionAdminAccess,
  type SessionEvent,
  type SessionHumanInputRequest,
  type SkillRecord,
  type SubmitHumanInputResponseRequest,
  type ToolActionReview,
  type UpdateDecisionCardRequest,
  type ToolReviewEditable,
} from "@opengeni/sdk";
import type { DecisionCardsClient } from "../decision-cards-model";
import { DECISION_CARD_HTML_SAMPLES } from "./decision-cards-html-fixture";

export const DECISION_CARDS_FIXTURE_SCENARIOS = [
  "stack",
  "one",
  // Two choices, and the agent suggests neither.
  "choose",
  // Yes or no, and the agent suggests no.
  "suggests-no",
  // Two that only the person's own words can answer; the second can be turned down.
  "words",
  "long",
  "empty",
  "loading",
  "error",
  "offline",
  "answered-elsewhere",
  // Agents have answered for the person, once since they were asked.
  "answered-for-you",
  // As above, but an agent answers anew just before the person takes an answer back.
  "answered-anew",
  // Everything that can stand in one stack, from three workspaces.
  "everything",
  "question",
  "confirm",
  // Three whole texts to choose between, more than the card can show at once.
  "texts",
  // Several may be picked, and none has to be.
  "several",
  "questions",
  "secret",
  "approval",
  // A card whose draft the person can change: a short one, a very long one, one
  // the agent changes just before the answer, and one answered by a choice.
  "draft",
  "draft-long",
  "draft-changed",
  "draft-choices",
  // An email somebody else sends, or whose text changes, while the person has it.
  "email-elsewhere",
  "email-edited-elsewhere",
  "email-changed",
  // Its account may not send yet, so the provider must allow that first.
  "email-access",
  // Two in a row, for a press that comes twice.
  "approvals",
  // Two changes in the workspace from one chat, which full access there would let run.
  "changes",
  "access",
  "paused",
  // A Skill change an agent made: to one in use, a new one, one for the whole
  // organization, and one that deletes it.
  "skill",
  "skill-new",
  "skill-organization",
  "skill-removal",
  "assumed",
  // The agent drew the middle in HTML: all of them, then one at a time.
  "drawn",
  "drawn-invite",
  "drawn-deposit",
  "drawn-storage",
  "drawn-wording",
  "drawn-desk",
  // One whose page never comes: its words stand instead.
  "drawn-broken",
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

/** Those with the agent's own HTML in the middle; `name` picks one of them. */
function drawn(name?: string): DecisionCard[] {
  const all = DECISION_CARD_HTML_SAMPLES.map((each) => sample(each));
  if (!name) return all;
  if (name !== "broken") return all.filter((card) => card.id === name);
  return [{ ...all[1]!, html: `<div id="deposit"></div><script>drawTheDeposit()</script>` }];
}

const READER = "Ingrid Solberg";

const answered = (said: string, over: Partial<DecisionCard["answers"][number]> = {}) => ({
  id: `answer-${++sequence}`,
  revision: 1,
  by: { subjectId: DECISION_CARDS_FIXTURE_SUBJECT, label: READER },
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
      draftEditable: true,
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

export const DECISION_CARDS_FIXTURE_WORKSPACES = [
  { id: "fixture", name: "Nordfjell" },
  { id: "fixture-home", name: "Home" },
  { id: "fixture-club", name: "Ski club" },
] as const;

const ask = (over: Partial<HumanInputQuestion> & Pick<HumanInputQuestion, "id" | "prompt">) => ({
  kind: "single_select" as const,
  options: [],
  required: true,
  allowOther: true,
  ...over,
});

const letter = (...body: string[]) =>
  ["Hi,", "", ...body, "", "See you soon,", "The board"].join("\n");

/** The questions behind the cards that are requests, by the card's id. */
const QUESTIONS: Record<string, { questions: HumanInputQuestion[]; allowSkip?: boolean }> = {
  question: {
    questions: [
      ask({
        id: "where",
        prompt: "Which server should the new site run on?",
        helpText: "Both are ready. You can move it later, which takes about ten minutes.",
        options: [
          {
            id: "small",
            label: "The small one",
            description: "$12 a month, and enough for today's visitors",
            recommended: true,
          },
          { id: "large", label: "The large one", description: "$48 a month, with room to grow" },
        ],
      }),
    ],
  },
  confirm: {
    questions: [
      ask({
        id: "restart",
        prompt: "Restart the message service now?",
        helpText: "12 people are online. They lose the connection for about 20 seconds.",
        confirm: true,
        options: [
          { id: "yes", label: "Restart now" },
          { id: "no", label: "Not now" },
        ],
      }),
    ],
  },
  texts: {
    questions: [
      ask({
        id: "text",
        prompt: "Which text should go to the members?",
        helpText: "I send the one you pick to all 214 of them.",
        options: [
          {
            id: "short",
            label: "Short and plain",
            recommended: true,
            preview: letter("The hall is closed from 4 to 8 January while the floor is laid."),
          },
          {
            id: "warm",
            label: "Warm",
            preview: letter(
              "We finally get the new floor! It means that the hall has to stay closed from 4 to 8 January, and we can't wait to show it to you.",
            ),
          },
          {
            id: "full",
            label: "With all the details",
            description: "Says where each group trains while the hall is closed",
            preview: letter(
              "The hall is closed from 4 to 8 January while the floor is laid.",
              "",
              "Children under 12: the school hall, at the usual times.",
              "Youth: the school hall, one hour later than usual.",
              "Adults: no training on Tuesday. On Thursday we run together from the clubhouse at 18:30.",
              "",
              "Lockers must be empty by 3 January. What is left is put in the clubhouse, where you can pick it up until the end of the month.",
            ),
          },
        ],
      }),
    ],
  },
  questions: {
    allowSkip: true,
    questions: [
      ask({
        id: "when",
        prompt: "When should the invitation go out?",
        options: [
          { id: "today", label: "Today", recommended: true },
          { id: "monday", label: "On Monday" },
        ],
      }),
      ask({
        id: "who",
        kind: "multi_select",
        prompt: "Who should get it?",
        options: [
          { id: "customers", label: "Customers" },
          { id: "partners", label: "Partners" },
          { id: "staff", label: "Everyone who works here" },
        ],
      }),
      ask({ id: "words", kind: "text", prompt: "What should the subject line say?" }),
    ],
  },
  several: {
    questions: [
      ask({
        id: "extras",
        kind: "multi_select",
        required: false,
        prompt: "Which of these should the new site have too?",
        helpText: "The site is ready without them. Each takes about a day.",
        options: [
          { id: "search", label: "Search", description: "Finds pages and documents" },
          { id: "news", label: "Newsletter", description: "Visitors can sign up at the bottom" },
          { id: "english", label: "The pages in English" },
        ],
      }),
    ],
  },
  secret: {
    questions: [
      ask({
        id: "key",
        kind: "secret",
        prompt: "The key for the weather service",
        helpText: "You find it on their account page, under Keys.",
        allowOther: false,
        secret: {
          item: "Weather service",
          field: "api key",
          fieldKind: "concealed",
          itemType: "api_key",
          saveTo: "task",
        } as HumanInputQuestion["secret"],
      }),
    ],
  },
};

const REPLY = [
  "Hi Ida,",
  "",
  "The new price works for us. Could you change the notice period from six months to three? Then we can sign this week.",
  "",
  "Best,",
  "Ingrid",
].join("\n");

const REPLY_CONTEXT: NonNullable<Parameters<typeof toolReviewAction>[2]> = {
  kind: "gmail",
  accountLabel: "Gmail · ingrid@example.com",
  email: {
    from: "ingrid@example.com",
    to: "ida.berg@example.org",
    cc: "",
    bcc: "",
    subject: "Re: Offer for next year",
    textBody: REPLY,
    htmlBody: "",
    contentSha256: "0".repeat(64),
    attachments: [{ name: "agreement.pdf", mediaType: "application/pdf", bytes: 248_000 }],
  },
};
const REPLY_ARGUMENTS = { raw: "…", expectedContentSha256: "0".repeat(64) };

const NEW_CHAT_CONTEXT: NonNullable<Parameters<typeof toolReviewAction>[2]> = {
  kind: "generic",
  title: "Start a new chat?",
};
/** What the agent asks to change, by the id of the call. */
const CHANGES: Record<string, unknown> = Object.fromEntries(
  [
    [
      "Go through the open pull requests and list the ones that wait for a review, oldest first.",
      "For each one, say who opened it, how long it has waited and what it changes, in one line. Leave out drafts and the ones that only update dependencies. If a check is red, say which one and whether it also fails on main.",
      "Then suggest which three to review first. Put the ones that hold up other work before the ones that have waited longest, and say why in a few words.",
      "Do this every weekday at eight, and only write to me when the list has changed since the day before.",
    ].join("\n\n"),
    "Read this week's support questions and sort them by what they are about.",
  ].map((initialMessage, index) => [
    `asked-change-${index + 1}`,
    {
      id: "createSession",
      pathParameters: { workspaceId: "fixture" },
      body: { initialMessage },
    },
  ]),
);

const REPLY_EDITABLE: ToolReviewEditable = {
  kind: "email",
  to: ["ida.berg@example.org"],
  cc: [],
  bcc: [],
  subject: [{ text: "Re: Offer for next year" }],
  body: [{ text: REPLY }],
};

const requestCard = (
  over: Sample,
  kind: NonNullable<DecisionCard["request"]>["kind"] = "question",
): DecisionCard =>
  sample({
    priority: 3,
    request: { kind, sourceKey: `asked-${over.id}`, round: null },
    ...over,
  });

const requests: Record<string, () => DecisionCard> = {
  question: () =>
    requestCard({
      id: "question",
      sessionTitle: "New website",
      sessionAvatar: { kind: "icon", icon: "globe", hue: 220 },
      title: "Which server should the new site run on?",
    }),
  confirm: () =>
    requestCard({
      id: "confirm",
      sessionTitle: "Release agent",
      sessionAvatar: { kind: "icon", icon: "rocket", hue: 255 },
      title: "Restart the message service now?",
    }),
  texts: () =>
    requestCard({
      id: "texts",
      workspaceId: "fixture-club",
      sessionTitle: "Letter to the members",
      sessionAvatar: { kind: "icon", icon: "mail", hue: 45 },
      title: "Which text should go to the members?",
    }),
  questions: () =>
    requestCard({
      id: "questions",
      workspaceId: "fixture-club",
      sessionTitle: "Spring race",
      sessionAvatar: { kind: "icon", icon: "megaphone", hue: 20 },
      title: "When should the invitation go out?",
    }),
  several: () =>
    requestCard({
      id: "several",
      sessionTitle: "New website",
      sessionAvatar: { kind: "icon", icon: "globe", hue: 220 },
      title: "Which of these should the new site have too?",
    }),
  secret: () =>
    requestCard({
      id: "secret",
      workspaceId: "fixture-home",
      sessionTitle: "Garden watering",
      sessionAvatar: { kind: "icon", icon: "wrench", hue: 150 },
      title: "The key for the weather service",
    }),
  approval: () =>
    requestCard(
      {
        id: "approval",
        sessionTitle: "Hosting offer",
        sessionAvatar: { kind: "icon", icon: "mail", hue: 45 },
        title: "Send email to ida.berg@example.org: Re: Offer for next year",
        body: "Gmail",
      },
      "approval",
    ),
  access: () =>
    requestCard(
      {
        id: "access",
        sessionTitle: "Monthly report",
        sessionAvatar: { kind: "icon", icon: "chart-line", hue: 200 },
        title: "Connect Google Drive",
        body: "The report is in your Drive, and I can't read it without access.",
      },
      "access",
    ),
  paused: () =>
    requestCard(
      {
        id: "paused",
        workspaceId: "fixture-home",
        sessionTitle: "Buy a used car",
        sessionAvatar: { kind: "icon", icon: "briefcase", hue: 100 },
        title: "Paused: the seller wants to meet you",
        body: "He can show the car on Saturday at 11:00 or 13:00. Tell me which one, and I book it and go on.",
      },
      "goal_paused",
    ),
  skill: () =>
    skillChange(
      "skill",
      "Letter to the members",
      "Save the changes to “write-to-members”?",
      SUGGESTED,
    ),
  "skill-new": () =>
    skillChange(
      "skill-new",
      "Hall calendar",
      "Save the new Skill “book-the-hall”?",
      "An agent made it. No agent uses it until you save it.",
    ),
  "skill-organization": () =>
    skillChange(
      "skill-organization",
      "Support agent",
      "Save the changes to “answer-customers”?",
      SUGGESTED,
    ),
  "skill-removal": () =>
    skillChange(
      "skill-removal",
      "Tidying up",
      "Permanently delete the Skill “order-paper”?",
      "An agent suggests it. It can't be undone.",
    ),
};

const skillFile = (name: string, description: string, ...body: string[]) => ({
  path: "SKILL.md",
  content: ["---", `name: ${name}`, `description: ${description}`, "---", "", ...body, ""].join(
    "\n",
  ),
});

/** The Skills behind the Skill changes: what agents use now, and what would replace it. */
const SKILLS: Record<
  string,
  {
    name: string;
    scope: SkillRecord["scope"];
    now?: SkillRecord["files"];
    next: SkillRecord["files"];
  }
> = {
  skill: {
    name: "write-to-members",
    scope: "workspace",
    now: [
      skillFile(
        "write-to-members",
        "Use when you write to the members of the club.",
        "# Writing to the members",
        "",
        "- Start with what they have to do, and by when.",
        "- Keep it under 200 words.",
        "- Sign as The board.",
      ),
    ],
    next: [
      skillFile(
        "write-to-members",
        "Use when you write to the members of the club.",
        "# Writing to the members",
        "",
        "- Start with what they have to do, and by when.",
        "- Keep it under 120 words. Many read it on a phone.",
        "- Never send on a Friday evening: few open it before Monday.",
        "- Sign as The board.",
      ),
    ],
  },
  "skill-new": {
    name: "book-the-hall",
    scope: "workspace",
    next: [
      skillFile(
        "book-the-hall",
        "Use when a group needs the hall outside its usual time.",
        "# Booking the hall",
        "",
        "1. Look in the calendar for the hall first.",
        "2. Leave 30 minutes between two groups.",
        "3. Tell the caretaker when it ends after 21:00.",
      ),
    ],
  },
  "skill-organization": {
    name: "answer-customers",
    scope: "organization",
    now: [
      skillFile(
        "answer-customers",
        "Use when you answer a customer.",
        "# Answering customers",
        "",
        "- Answer the question in the first sentence.",
        "- Offer to call them.",
      ),
    ],
    next: [
      skillFile(
        "answer-customers",
        "Use when you answer a customer.",
        "# Answering customers",
        "",
        "- Answer the question in the first sentence.",
        "- Say when they hear from us again.",
      ),
    ],
  },
  "skill-removal": {
    name: "order-paper",
    scope: "workspace",
    now: [
      skillFile(
        "order-paper",
        "Use when the printer needs paper.",
        "Order five boxes from the usual shop.",
      ),
    ],
    next: [],
  },
};

const skillChange = (id: string, sessionTitle: string, title: string, body: string) =>
  requestCard(
    {
      id,
      priority: 2,
      sessionTitle,
      sessionAvatar: { kind: "icon", icon: "book-open", hue: 150 },
      title,
      body,
      request: {
        kind: "skill_change",
        sourceKey: `${id}-next`,
        round: null,
        skill: {
          sourceOperationId: `${id}-saved`,
          skillId: id,
          revisionId: `${id}-next`,
          expectedRevisionId: SKILLS[id]!.now ? `${id}-now` : null,
          expectedScopeVersion: 1,
          ...(SKILLS[id]!.next.length === 0 ? { removalOperationId: `${id}-next` } : {}),
        },
      },
    },
    "skill_change",
  );

const SUGGESTED = "An agent suggests them. Until you save, agents use the Skill as it is now.";

/** What the person answered in chats before the app was opened. */
const answeredInChats = (): AnsweredDecisionCardRequest[] => [
  {
    workspaceId: "fixture-work",
    sessionId: "answered-mail",
    sessionTitle: "Hosting offer",
    sessionAvatar: { kind: "icon", icon: "mail", hue: 45 },
    agentId: null,
    kind: "approval",
    sourceKey: "call-mail",
    title: "Send email to Jonas Lie: Offer for the garage",
    answer: { decision: "approve" },
    createdAt: new Date(Date.now() - 2 * HOUR).toISOString(),
    answeredAt: new Date(Date.now() - HOUR).toISOString(),
  },
  {
    workspaceId: "fixture-work",
    sessionId: "answered-meeting",
    sessionTitle: "Supplier meeting",
    sessionAvatar: { kind: "icon", icon: "calendar-clock", hue: 200 },
    agentId: null,
    kind: "approval",
    sourceKey: "call-meeting",
    title: "Send email to Kari Moe and 2 others: Meeting on Wednesday",
    answer: { decision: "reject", words: "Say Thursday instead." },
    createdAt: new Date(Date.now() - 4 * HOUR).toISOString(),
    answeredAt: new Date(Date.now() - 3 * HOUR).toISOString(),
  },
  {
    workspaceId: "fixture-home",
    sessionId: "answered-room",
    sessionTitle: "Birthday on Saturday",
    sessionAvatar: { kind: "icon", icon: "calendar-clock", hue: 320 },
    agentId: null,
    kind: "question",
    sourceKey: "asked-room",
    title: "Which room should I book for the birthday?",
    answer: {
      questions: [
        {
          id: "room",
          kind: "single_select",
          required: true,
          validation: null,
          options: [
            { id: "garden", label: "The garden room, 24 people" },
            { id: "hall", label: "The hall, 60 people" },
          ],
        },
      ],
      response: {
        outcome: "answered",
        answers: [{ questionId: "room", values: ["garden"], other: "with a table for the cake" }],
      },
    },
    createdAt: new Date(Date.now() - 6 * HOUR).toISOString(),
    answeredAt: new Date(Date.now() - 5 * HOUR).toISOString(),
  },
];

const assumed = (): DecisionCard =>
  sample({
    id: "assumed",
    sessionTitle: "Help pages",
    sessionAvatar: { kind: "icon", icon: "book-open", hue: 150 },
    title: "Should the help pages say “chat” or “session”?",
    body: "Both words are used today, and people write to ask what the difference is.",
    choices: [
      { id: "chat", label: "Chat" },
      { id: "session", label: "Session" },
    ],
    suggestedChoiceId: "chat",
    yesLabel: "Choose it",
    noLabel: null,
    assume: { pick: "Chat", at: new Date(Date.now() - HOUR).toISOString() },
    assumed: {
      pick: "Chat",
      choiceId: "chat",
      at: new Date(Date.now() - HOUR).toISOString(),
      early: false,
      because: "The new help pages go out tonight, and most people already say “chat”.",
    },
    state: "assumed",
  });

const changes = (): DecisionCard[] =>
  (
    [
      [
        "change-1",
        "Go through the open pull requests and list the ones that wait for a review, oldest first. For each…",
      ],
      ["change-2", "Read this week's support questions and sort them by what they are about."],
    ] as const
  ).map(([id, body]) =>
    requestCard(
      {
        id,
        sessionId: "changes",
        sessionTitle: "Weekly planning",
        sessionAvatar: { kind: "icon", icon: "megaphone", hue: 260 },
        title: "Start a new chat?",
        body,
      },
      "approval",
    ),
  );

const secondApproval = (): DecisionCard =>
  requestCard(
    {
      id: "approval-2",
      workspaceId: "fixture-home",
      sessionTitle: "Offer for the cabin",
      sessionAvatar: { kind: "icon", icon: "mail", hue: 150 },
      title: "Send email to ida.berg@example.org: Re: Offer for next year",
      body: "Gmail",
    },
    "approval",
  );

function everything(): DecisionCard[] {
  const known = new Map(samples().map((card) => [card.id, card]));
  const at = (id: string, over: Partial<DecisionCard>) => ({ ...known.get(id)!, ...over });
  return [
    at("email", {
      priority: 5,
      priorityReason: {
        agentSessionId: "chat-planner",
        because: "Their offer ends tomorrow, and you asked to be told about deadlines.",
      },
    }),
    at("merge", { priority: 4 }),
    requests.approval!(),
    requests.confirm!(),
    requests.paused!(),
    requests.question!(),
    requests.questions!(),
    requests.access!(),
    requests.secret!(),
    requests.skill!(),
    at("usage", { priority: 2 }),
    at("move", { priority: 2, workspaceId: "fixture-home" }),
    at("tests", { priority: 1 }),
    at("search", { priority: 1 }),
    at("import", {}),
    at("backup", {}),
    assumed(),
    at("names", {}),
  ];
}

const forYou = (): DecisionCard[] => [
  sample({
    id: "domain",
    sessionTitle: "Renewals",
    sessionAvatar: { kind: "icon", icon: "globe", hue: 200 },
    title: "Renew nordfjell.com for two years instead of one?",
    ifYouWait: `The name lapses on ${day(9)}.`,
    yesLabel: "Two years",
    noLabel: "One year",
    state: "with_agent",
    answers: [
      answered("Two years\n\nDo that with all of them", {
        answer: "yes",
        agentSessionId: "chat-planner",
        createdAt: new Date(Date.now() - HOUR / 2).toISOString(),
      }),
    ],
  }),
  sample({
    id: "lunch",
    sessionTitle: "Office",
    title: "Order lunch for the team on Thursday?",
    yesLabel: "Order it",
    noLabel: "Skip it",
    state: "done",
    answers: [answered("Skip it", { answer: "no", agentSessionId: "chat-planner" })],
  }),
];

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

const words = (): DecisionCard[] => [
  sample({
    id: "address",
    sessionTitle: "Chairs for the office",
    sessionAvatar: { kind: "icon", icon: "receipt", hue: 45 },
    title: "Which address should the chairs go to?",
    body: "Everything else is filled in. The shop needs a street and a door it can carry them through.",
    ifYouWait: `The shop gives the chairs to the next customer on ${day(3)}.`,
    wordsOnly: true,
    noLabel: null,
  }),
  sample({
    id: "sign",
    sessionTitle: "The new entrance",
    sessionAvatar: { kind: "icon", icon: "pen-tool", hue: 200 },
    title: "What should the sign by the door say?",
    body: "There is room for 30 letters.",
    ifYouWait: `It is printed with only the logo on ${day(6)}.`,
    wordsOnly: true,
    noLabel: "Only the logo",
  }),
];

/** A yes/no card whose agent suggests the no. */
const suggestsNo = (): DecisionCard =>
  sample({
    id: "renew",
    sessionTitle: "Subscriptions",
    sessionAvatar: { kind: "icon", icon: "receipt", hue: 160 },
    title: "Renew the old booking tool for another year?",
    ifYouWait: "It renews by itself on 1 March for $480.",
    body: "Everyone moved to the new calendar in October. Two people have opened the old tool since, both to look up a past meeting.",
    facts: [
      { label: "Price", value: "$480 a year" },
      { label: "Used last month", value: "Once" },
    ],
    suggestedChoiceId: "no",
    suggestion: {
      pick: "Let it end. I have saved a copy of all past meetings.",
      downside: "Looking up an old meeting takes a minute longer.",
    },
    yesLabel: "Renew it",
    noLabel: "Let it end",
  });

const offline = () => new TypeError("Network request failed");

export type DecisionCardsFixture = {
  client: DecisionCardsClient &
    Pick<
      OpenGeniClient,
      "readWorkspaceSkill" | "approveWorkspaceSkill" | "rejectWorkspaceSkill"
    > & {
      getFile: (workspaceId: string, fileId: string) => Promise<never>;
      createFileDownloadUrl: (
        workspaceId: string,
        fileId: string,
      ) => Promise<{ url: string; expiresAt: string }>;
      getToolReviewDetails: OpenGeniClient["getToolReviewDetails"];
      getAgent: () => Promise<never>;
      getRetainedArtifact: () => Promise<never>;
      createRetainedArtifactDownloadUrl: () => Promise<never>;
    };
  /** What the server got, oldest first. */
  answers: AnswerDecisionCardRequest[];
  /** What the chats got for their questions and approvals, oldest first. */
  chatAnswers: (
    | SubmitHumanInputResponseRequest
    | Parameters<DecisionCardsClient["sendApprovalDecision"]>[2]
  )[];
  /** Whether the chat was given full access in its workspace. */
  accessGiven: () => boolean;
  /** What became of the Skill changes, oldest first. */
  skillDecisions: ({ save: boolean } & Parameters<OpenGeniClient["approveWorkspaceSkill"]>[2])[];
  /** Turns the connection off and on. */
  setOnline: (online: boolean) => void;
  /** The agent changes a card, which makes it another version. */
  change: (id: string, over: Partial<DecisionCard>) => void;
  /** An agent puts a new card on top, as when one is posted while you read. */
  postOnTop: () => void;
  /** Another chat's agent answers yes to a card for the person. */
  answerForThem: (id: string) => void;
};

/** What an agent makes of the card on screen while the person is at it. */
export const DECISION_CARDS_FIXTURE_CHANGE: Partial<DecisionCard> = {
  title: "Merge the fix and restart the message service tonight?",
  changed: "It also needs a restart now, which takes about 20 seconds.",
};

/** What the agent makes of the draft on a card while the person changes it. */
export const DECISION_CARDS_FIXTURE_NEW_DRAFT: Partial<DecisionCard> = {
  changed: "They wrote back: three months is fine, from March.",
  draft: {
    to: "Ida Berg, Nordlys Hosting",
    subject: "Re: Offer for next year",
    text: "Hi Ida,\n\nThree months from March works for us. Please send the contract and we'll sign it this week.",
  },
};

/** The card with a draft on top; `endless` gives it more text than any screen shows at once. */
function drafted(scenario: DecisionCardsFixtureScenario): DecisionCard[] {
  const all = samples();
  const email = all.find((card) => card.id === "email")!;
  const points = Array.from(
    { length: 24 },
    (_, index) =>
      `${index + 1}. The new servers take over one customer at a time, and each of them hears from us the day before. If something looks wrong, we move that customer back the same hour and tell you what we saw.`,
  );
  if (scenario === "draft-choices") {
    const choices = [
      { id: "now", label: "Send it now" },
      { id: "monday", label: "Send it on Monday" },
      { id: "no", label: "Don't send it" },
    ];
    return [{ ...email, choices, suggestedChoiceId: "now", suggestion: null }, ...all.slice(0, 1)];
  }
  const draft =
    scenario === "draft-long"
      ? { ...email.draft!, text: `${email.draft!.text}\n\n${points.join("\n\n")}` }
      : email.draft;
  return [{ ...email, draft }, ...all.slice(0, 1)];
}

/** A stack that answers, comes back and fails as the API's does. */
export function createDecisionCardsFixture(options: {
  scenario?: DecisionCardsFixtureScenario | undefined;
  /** Addresses of the two sample pictures, by file id. */
  pictures: Readonly<Record<string, string>>;
  /** Who reads the stack; {@link DECISION_CARDS_FIXTURE_SUBJECT} when absent. */
  subjectId?: string | undefined;
  /** Drawn in the middle of each card that has HTML, instead of the sample's own. */
  html?: string | undefined;
}): DecisionCardsFixture {
  const reader = {
    subjectId: options.subjectId ?? DECISION_CARDS_FIXTURE_SUBJECT,
    label: READER,
  };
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
          : scenario === "suggests-no"
            ? [suggestsNo(), ...samples().slice(0, 1)]
            : scenario === "words"
              ? [...words(), ...samples().slice(0, 1)]
              : scenario === "long"
                ? [long(), ...samples()]
                : scenario === "everything"
                  ? everything()
                  : scenario === "answered-for-you" || scenario === "answered-anew"
                    ? [...samples(), ...forYou()]
                    : scenario === "assumed"
                      ? [...samples().slice(0, 1), assumed()]
                      : scenario.startsWith("drawn")
                        ? drawn(scenario.split("-")[1]).map((card) => ({
                            ...card,
                            html: options.html ?? card.html,
                          }))
                        : scenario === "changes"
                          ? [...changes(), ...samples().slice(0, 1)]
                          : scenario === "approvals"
                            ? [requests.approval!(), secondApproval(), ...samples().slice(0, 1)]
                            : scenario.startsWith("draft")
                              ? drafted(scenario)
                              : scenario.startsWith("email-")
                                ? [requests.approval!(), ...samples().slice(0, 1)]
                                : requests[scenario]
                                  ? [requests[scenario](), ...samples().slice(0, 1)]
                                  : samples();
  cards = cards.map((card) => ({
    ...card,
    answers: card.answers.map((answer) =>
      answer.by.subjectId === DECISION_CARDS_FIXTURE_SUBJECT ? { ...answer, by: reader } : answer,
    ),
  }));
  let firstRead = true;
  let failures = scenario === "error" ? 1 : 0;
  const answers: AnswerDecisionCardRequest[] = [];
  const chatAnswers: DecisionCardsFixture["chatAnswers"] = [];
  const skillDecisions: DecisionCardsFixture["skillDecisions"] = [];

  const set = (id: string, over: Partial<DecisionCard>): DecisionCard => {
    cards = cards.map((card) => (card.id === id ? { ...card, ...over } : card));
    return cards.find((card) => card.id === id)!;
  };
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const refuse = async (): Promise<never> => {
    throw new Error("Not in the fixture");
  };

  /** A question or an approval as its chat has it, until it is answered. */
  const asked = (sourceKey: string) =>
    cards.find((card) => card.request?.sourceKey === sourceKey) ?? null;
  const settle = (sourceKey: string, answer: (typeof chatAnswers)[number]): void => {
    chatAnswers.push(answer);
    cards = cards.filter((card) => card.request?.sourceKey !== sourceKey);
  };
  const questionOf = (sourceKey: string): SessionHumanInputRequest => {
    const card = asked(sourceKey);
    const { questions, allowSkip } = QUESTIONS[sourceKey.slice("asked-".length)]!;
    return {
      id: sourceKey,
      workspaceId: card?.workspaceId ?? "fixture",
      sessionId: card?.sessionId ?? "chat",
      turnId: "turn",
      turnGeneration: 1,
      creationAttemptId: "attempt",
      toolCallId: "call",
      status: card ? "pending" : "cancelled",
      questions,
      allowSkip: allowSkip ?? false,
      response: null,
      respondedBy: null,
      respondedAt: null,
      expiresAt: null,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    };
  };
  /** Another one is another version of the email. */
  let digest = "digest";
  const event = (clientEventId: string | undefined) => ({ clientEventId }) as SessionEvent;
  let accessGiven = false;
  const access = (): SessionAdminAccess => ({
    active: false,
    grantedBy: null,
    grantedAt: null,
    expiresAt: null,
    allowed: true,
    canGrant: true,
    canRevoke: accessGiven,
    workspaceAccess: {
      active: accessGiven,
      grantedBy: null,
      grantedAt: null,
      expiresAt: null,
      withApproval: true,
    },
    ended: null,
  });
  const changeReview = (id: string): ToolActionReview =>
    ({
      version: 1,
      id,
      actionDigest: "digest",
      revision: "1",
      status: asked(id) ? "pending" : "approved",
      ...toolReviewAction("admin_action_call", CHANGES[id], NEW_CHAT_CONTEXT),
      samples: [],
      ...toolReviewFields(CHANGES[id], NEW_CHAT_CONTEXT, "admin_action_call"),
      reason: "",
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      availableActions: ["approve", "reject"],
      detailsAvailable: true,
    }) as ToolActionReview;
  const review = (id: string): ToolActionReview =>
    ({
      version: 1,
      id,
      actionDigest: digest,
      revision: "1",
      status: asked(id) ? "pending" : "approved",
      ...(!asked(id) && scenario === "email-edited-elsewhere" ? { edited: true } : {}),
      ...toolReviewAction("send_message", REPLY_ARGUMENTS, REPLY_CONTEXT),
      accountLabel: REPLY_CONTEXT.accountLabel,
      samples: [],
      ...toolReviewFields(REPLY_ARGUMENTS, REPLY_CONTEXT, "send_message"),
      ...(asked(id) ? { editable: REPLY_EDITABLE } : {}),
      ...(scenario === "email-access"
        ? {
            accessNeeded: {
              connectionId: "connection-1",
              providerDomain: "gmail.googleapis.com",
              scopes: ["https://www.googleapis.com/auth/gmail.compose"],
            },
          }
        : {}),
      reason: "",
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      availableActions: ["approve", "reject"],
      detailsAvailable: true,
    }) as ToolActionReview;

  const decideSkill =
    (save: boolean): OpenGeniClient["approveWorkspaceSkill"] =>
    async (_workspaceId, skillId, request) => {
      await wait(300);
      if (!online) throw offline();
      if (!asked(request.revisionId)) throw new OpenGeniApiError(409, "{}");
      skillDecisions.push({ save, ...request });
      cards = cards.filter((card) => card.request?.sourceKey !== request.revisionId);
      return {
        operationId: request.operationId,
        skillId,
        revisionId: request.revisionId,
        outcome: save ? "applied" : "preserved",
        ...(save ? {} : { decision: "rejected" as const }),
        replayed: false,
      };
    };

  const client: DecisionCardsFixture["client"] = {
    readWorkspaceSkill: async (_workspaceId, skillId, revisionId) => {
      await wait(250);
      if (!online) throw offline();
      const { name, next, now, scope } = SKILLS[skillId]!;
      const waits = asked(`${skillId}-next`) !== null;
      const saved = skillDecisions.some(
        (each) => each.save && each.revisionId === `${skillId}-next`,
      );
      return {
        id: skillId,
        stableKey: name,
        scope,
        scopeVersion: 1,
        status: "active",
        activationMode: "workspace_managed",
        activeRevisionId: saved ? `${skillId}-next` : now ? `${skillId}-now` : null,
        pendingRevisionIds: waits ? [`${skillId}-next`] : [],
        revisionId: revisionId ?? null,
        ...(next.length === 0 && revisionId === `${skillId}-next`
          ? { removalOperationId: revisionId }
          : {}),
        title: name,
        description: null,
        contentHash: null,
        // Deleting one shows what is lost.
        files: revisionId === `${skillId}-next` && next.length > 0 ? next : (now ?? next),
        source: null,
      };
    },
    approveWorkspaceSkill: decideSkill(true),
    rejectWorkspaceSkill: decideSkill(false),
    getHumanInputRequest: async (_workspaceId, _sessionId, id) => {
      await wait(250);
      if (!online) throw offline();
      return questionOf(id);
    },
    submitHumanInputResponse: async (_workspaceId, _sessionId, id, response, given) => {
      await wait(300);
      if (!online) throw offline();
      if (!asked(id)) throw new OpenGeniApiError(409, "{}");
      settle(id, response);
      return event(given?.clientEventId);
    },
    getToolActionReview: async (_workspaceId, _sessionId, id) => {
      await wait(250);
      if (!online) throw offline();
      return CHANGES[id] ? changeReview(id) : review(id);
    },
    getToolReviewDetails: async (_workspaceId, _sessionId, id, { path, offset = 0 }) => ({
      version: 1,
      id,
      actionDigest: "digest",
      ...toolReviewDetails(REPLY_ARGUMENTS, REPLY_CONTEXT, path ?? "", offset),
    }),
    sendApprovalDecision: async (_workspaceId, _sessionId, decision) => {
      await wait(300);
      if (!online) throw offline();
      if (scenario === "email-elsewhere" || scenario === "email-edited-elsewhere") {
        cards = cards.filter((card) => card.request?.sourceKey !== decision.approvalId);
      }
      if (scenario === "email-changed" && digest === "digest") digest = "digest-2";
      const stale = decision.edits !== undefined && decision.edits.actionDigest !== digest;
      if (!asked(decision.approvalId) || stale) throw new OpenGeniApiError(409, "{}");
      settle(decision.approvalId, decision);
      return event(decision.clientEventId);
    },
    getSessionAdminAccess: async () => {
      await wait(150);
      if (!online) throw offline();
      return access();
    },
    approveWithWorkspaceAccess: async (_workspaceId, _sessionId, { approvalId, clientEventId }) => {
      await wait(300);
      if (!online) throw offline();
      if (!asked(approvalId)) throw new OpenGeniApiError(409, "{}");
      settle(approvalId, { approvalId, decision: "approve", clientEventId });
      accessGiven = true;
      return { event: event(clientEventId), access: access() };
    },
    listEventPage: (async (_workspaceId: string, sessionId: string) => {
      await wait(250);
      if (!online) throw offline();
      const card = cards.find(
        (each) => each.sessionId === sessionId && each.request?.kind === "approval",
      );
      if (sessionId === "changes") {
        const approvals = cards.flatMap(({ request, title }) =>
          request && CHANGES[request.sourceKey]
            ? [
                {
                  id: request.sourceKey,
                  name: "opengeni__admin_action_call",
                  arguments: JSON.stringify(CHANGES[request.sourceKey]),
                  display: { toolName: "admin_action_call", title },
                  coveredByWorkspaceAccess: true,
                },
              ]
            : [],
        );
        const waits = { id: "event", sequence: 1, type: "session.requiresAction" };
        return { events: approvals.length > 0 ? [{ ...waits, payload: { approvals } }] : [] };
      }
      const waiting = card && {
        id: "event",
        sequence: 1,
        type: "session.requiresAction",
        payload: {
          approvals: [
            {
              id: card.request!.sourceKey,
              name: "send_message",
              arguments: JSON.stringify(REPLY_ARGUMENTS),
              display: {
                toolName: "send_message",
                connector: "Gmail",
                providerDomain: "gmail.com",
              },
            },
          ],
        },
      };
      return { events: waiting ? [waiting] : [] };
    }) as unknown as DecisionCardsFixture["client"]["listEventPage"],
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
      return {
        enabled: true,
        cards,
        ...(scenario === "everything" ? { answered: answeredInChats() } : {}),
      };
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
      if (scenario === "draft-changed" && card.id === "email" && card.revision === 1) {
        const now = set(card.id, { revision: 2, ...DECISION_CARDS_FIXTURE_NEW_DRAFT });
        throw new OpenGeniApiError(409, JSON.stringify({ reason: "changed", card: now }));
      }
      answers.push(request);
      const choice = card.choices.find((each) => each.id === request.choiceId);
      const button =
        choice?.label ?? (request.answer === "no" ? (card.noLabel ?? "No") : card.yesLabel);
      const alone = request.answer === "words" || request.answer === "seen";
      // As the server writes it: the button, then what they added.
      const dismissed = request.answer === "seen" && card.kind === "decision";
      const said = dismissed
        ? "Dismissed"
        : [alone ? null : button, request.text].filter(Boolean).join("\n\n");
      const settled = set(card.id, {
        state: "with_agent",
        answers: [
          ...card.answers,
          answered(said, {
            id: request.answerId,
            by: reader,
            revision: card.revision,
            answer: request.answer,
            choiceId: request.choiceId ?? null,
            ...(request.draft ? { draft: request.draft } : {}),
            createdAt: new Date().toISOString(),
          }),
        ],
      });
      setTimeout(() => set(card.id, { state: "done" }), 20_000);
      return settled;
    },
    takeBackDecisionCardAnswer: async (target, answerId) => {
      await wait(300);
      if (!online) throw offline();
      const card = cards.find((each) => each.id === target.id)!;
      if (scenario === "answered-anew") {
        const now = set(card.id, {
          state: "with_agent",
          answers: [
            ...card.answers,
            answered(card.noLabel ?? "No", {
              by: reader,
              answer: "no",
              agentSessionId: "chat-planner",
              createdAt: new Date().toISOString(),
            }),
          ],
        });
        throw new OpenGeniApiError(409, JSON.stringify({ reason: "answered", card: now }));
      }
      const takenBackAt = new Date().toISOString();
      return set(card.id, {
        state: card.assumed ? "assumed" : "waiting",
        answers: card.answers.map((answer) =>
          answer.id === answerId ? { ...answer, takenBackAt } : answer,
        ),
      });
    },
    updateDecisionCard: async (target, request: UpdateDecisionCardRequest) => {
      await wait(300);
      if (!online) throw offline();
      if (request.priority !== undefined) {
        return set(target.id, { priority: request.priority, priorityReason: null });
      }
      if (request.dismissed) return set(target.id, { state: "withdrawn" });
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
    chatAnswers,
    accessGiven: () => accessGiven,
    skillDecisions,
    setOnline: (value) => {
      online = value;
    },
    change: (id, over) => {
      const card = cards.find((each) => each.id === id)!;
      set(id, { revision: card.revision + 1, ...over });
    },
    answerForThem: (id) => {
      const card = cards.find((each) => each.id === id)!;
      const given = answered(card.yesLabel, {
        by: reader,
        answer: "yes",
        revision: card.revision,
        agentSessionId: "chat-planner",
        createdAt: new Date().toISOString(),
      });
      set(id, { state: "with_agent", answers: [...card.answers, given] });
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
          ...(scenario === "everything" ? { priority: 5 as const } : {}),
        }),
        ...cards,
      ];
    },
  };
}
