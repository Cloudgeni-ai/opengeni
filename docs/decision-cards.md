# Decision cards

Owner doc for the person's one stack of things that need them: how agents post
cards, how a person answers them, and how the order is kept. The code is the
authority: `packages/contracts/src/notifications/decision-cards.ts`,
`packages/db/src/decision-cards/`, `packages/core/src/domain/decision-cards.ts`,
`apps/api/src/mcp/decision-card-tool.ts`,
`apps/api/src/routes/decision-cards.ts` and
`packages/react/src/decision-cards-model.ts`.

A workspace turns cards on with the `decisionCardsEnabled` setting. It is off
by default; while it is off, no agent has the tool and nobody has a stack.

## A card is a message

An agent posts a card in its own chat. Answering it sends an ordinary message
from the person into that chat, which wakes the agent, or joins the turn it is
working on (`add_or_send`). There is no other reply channel: whatever works for
messages (queueing, taking a queued message back, another device) works for
answers.

The message says what the person chose, in the button's own words, followed by
anything they added. Its `modelContext` names the card, so an agent with
several open cards knows which one was answered.

## States

| State | When |
| --- | --- |
| `waiting` | It needs the person. |
| `away` | The person put it away until a time they chose. The agent is not told. |
| `with_agent` | Answered; the turn that carries the answer has not ended. |
| `done` | Answered, and that turn ended. `failed` says when it stopped without finishing. |
| `withdrawn` | The agent took it back. |

`with_agent` and `done` are read from the turn, never stored, so they can't
disagree with the chat. A queued answer the person deletes, or takes back to
edit, puts its card back where it stood.

Posting a card again under the same key makes a new revision, which waits for
the person again and keeps every earlier answer. It has to say what changed
since the last one. An answer names the revision the person saw; if the card
changed, was answered or was withdrawn meanwhile, the answer is refused with
409 and the card as it now stands.

## Exactly one answer

The device makes the answer's id. The card settles inside the transaction that
accepts the message, under the card's row lock, so either both happen or
neither does. A phone that sends the same answer again gets the settled card
and adds no second message. The first answer wins when a card asks several
people. An id that already belongs to another answer is refused with 409 and the
code `DECISION_CARD_ANSWER_ID_USED`, and the card still waits: sending it again
can't help, answering again with a new id does.

A queued answer the person takes back is deleted, also when the agent has posted
the card again meanwhile.

## The order

Each person has one stack per organization, across its workspaces. Decisions
come first, then FYIs, each in one order. Agents place a card at the top, at
the bottom, or before or after another card; there are no scores. A change of
the order holds a lock on that person's stack, so agents placing cards at the
same moment are applied one after the other. Every write that touches places
takes the locks in one order: the chat, the cards by id, the stacks by person,
then the places. Deleting a chat or workspace takes no stack lock, so spacing the
order out again skips a place that is being deleted instead of waiting for it.

An agent places its own cards. A person can let one chat keep the whole stack
(`PUT /v1/workspaces/{id}/decision-card-settings`); only its agent moves other
chats' cards.

## Who sees a card

A card, its answers and its phone alerts follow the row security of its chat: a
private chat's card is visible to that chat's person alone. A card's place in
the stack holds ids, times and a sort key, never text, because one stack spans
workspaces.

A card keeps its place while its person can't reach it: they left the workspace,
it turned cards off, or its chat is closed to them. Such a card isn't listed,
isn't counted, and doesn't keep the next one from being first.

A host that decides which chats may be opened (`sessionAuthorization`) is asked
before a card is shown, put away, moved or answered, and answering also needs
`session.append`. When it refuses, the card is not found.

Only the people a card asks (its deciders) can answer it. Each must be able to
open the chat, and anyone other than the person the agent works for must have
allowed other members' agents to reach them.

A card has one key in its chat, whoever it asks. In a shared chat, a turn for one
person can't post on a card that asks only someone else, unless `deciders` names
who it is for; that moves the card to them. Calls at the same moment with one key
are applied one after the other, each on the card as the last one left it. A post
never covers an answer the agent hadn't seen when it posted.

An agent in a shared chat is told only of cards from its workspace's shared
chats, because others can read what it is told. It learns how many more there
are, not what they say. Behind such a host it is told of no other workspace's
cards, because the host can only be asked about chats of its own workspace.

## Alerts

A phone alerts when a decision lands first in the stack, once per revision, and
when a card the person put away returns. Moving a card, or posting an unchanged
one in another place, alerts nobody. Answering, withdrawing or putting the
card away drops an alert no phone has received, and rewording the card changes
what that alert says. Just before it is sent, the alert is checked once more as
its person: a deleted chat, a workspace they left, or one that turned cards off
sends nothing. An FYI never alerts. Something that can't wait for the person to
look needs a call.

The database routine that queues these alerts is installed without permission to
run it, because the release before it would not start next to one that can run.
Phones are alerted once a later release grants it; until then cards wait in the
stack without a phone alert.

## On the person's screens

`packages/react/src/decision-cards-model.ts` holds what every screen agrees on:
the stack store, what an answer says, how far a swipe goes and the words for
dates. Screens only draw it.

- An answer is held for five seconds so it can be undone, then sent. It is kept
  on the device until the server has it, so losing the connection or closing
  the app loses nothing; an id the device made keeps it from counting twice.
- Someone else's answer, or a card the agent changed, replaces what was on
  screen and says so. The store binds an answer, a pick and spoken words to the
  version of the card the person had in front of them, and sends none of them
  for another; what they wrote or said stays on the card, unsent.
- Unsent words belong to a card and stay on the device until the person sends or
  erases them, or the card is finished: also when the app is closed, the card is
  put away, or a button or somebody else answered it. Signing out of the phone
  app says how many cards have any, and deletes them.
- The stack is read with the inbox. Where nobody has cards on, a timer asks only
  every five minutes, and a hint that something changed asks at once.
- What isn't a card yet (tool approvals, questions, notifications) stays one tap
  away and says so above the cards.

The phone app's Inbox is the stack where cards are on
(`packages/react-native/src/decision-cards/`, `apps/mobile/app/inbox.tsx`). A
swipe right gives the card's suggested answer and left its refusal; the drag
runs on the UI thread. `react-native-gesture-handler` is a peer dependency of
that entry point alone. `opengeni://lab-cards` shows the stack over fixture
data, without a server.

The web Inbox is the same stack
(`packages/react/src/app/components/decision-cards/`,
`apps/web/src/routes/inbox.tsx`), with the list beside the cards where there is
room. It takes keys as well, but none while the person is writing or a dialog
is open. A finger can swipe, a mouse can't, so text can be selected. The
sidebar's Inbox count and the desktop app's Dock count are the decisions that
wait plus what isn't a card yet. The desktop app notifies on the same terms as
a phone; a click on the notification opens the card. The ui-kit's "Decision
cards" page shows every state over fixture data.

A chat says in its own timeline what its agent asked and what the person
answered (`packages/react/src/timeline/projection/decision-cards.ts`), on web and
phone. The line opens the card while it still waits for the person reading it.

Two settings: a workspace admin turns cards on under the workspace's General
settings, and each person picks who keeps their order under Preferences.

## The agent's tool

`decision_card` has five actions: `post`, `move`, `withdraw`, `list` and
`answer`. It belongs to the `notifications` capability. Sub-sessions don't have
it: their lead decides what a person is asked.

`post` and `move` return where the card now stands. When a new or changed card is
posted, `phoneAlerted` is true only if an alert is on its way to a phone of the
person the agent works for.
`list` returns the top of the stack and the chat's own latest cards with their
newest answers, long ones shortened, and counts what it leaves out. Every write
is held to the turn that made the call, so an attempt that was replaced changes
nothing.

`answer` records what the person told the agent in a message, for a card of its
own chat or of another chat in the workspace. The answer is kept as the
person's, with the chat it came through. Tool approvals are not cards and no
agent can answer them. Reading and answering cards are no app actions either
(`admin_action_call`), where an agent's answer would count as the person's own.
