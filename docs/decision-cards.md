# Decision cards

Owner doc for the person's one stack of things that need them: how agents post
cards, how a person answers them, and how the order is kept. The code is the
authority: `packages/contracts/src/notifications/decision-cards.ts`,
`packages/db/src/decision-cards/`, `packages/core/src/domain/decision-cards.ts`,
`apps/api/src/mcp/decision-card-tool.ts` and
`apps/api/src/routes/decision-cards.ts`.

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

## One place to look

In a chat whose agent has `decision_card`, cards replace its notifications: a
request no longer offers `notify_user` or `notification_withdraw`, and
`call_user` points to cards. The person then has one stack instead of a stack and
an inbox. Such an agent keeps `inbox_tidy`, for the notifications that are still
open, and `request_human_input`, for secrets and for an answer the turn can't go
on without.

Two kinds of chats keep their notifications: a sub-session, which has no cards,
and a chat a key or a service started, which may work for no person and whose
notifications an integration can deliver (it has both). An agent whose own tool
list leaves out `decision_card` keeps them too. `decisionCardsReplaceNotices`
decides this for the API's tool list, the tools a chat shows, and the worker.

The model learns it from one line in a turn's operational notice, when cards
start or stop replacing notifications and after a compaction
(`decision-cards-line.ts` in the worker). The line is a new item; nothing an
earlier request sent changes, so a chat that had `notify_user` keeps its text in
the request until the next prompt epoch.

A call to either tool still runs, because earlier text or a Skill can name them.
The API registers them with `opengeni/unlisted` in `_meta`: the runtime neither
sends nor suggests such a tool, but finds it by its exact name. An agent without
tool search does list them, with a description that points to `decision_card`.

- `notify_user` posts an FYI card under the same key. Posting the key again
  updates the card; if they have read it, only changed content brings it back. A
  key that belongs to a waiting decision is refused, so news never replaces a
  question.
- In a shared chat, a notification for one person never touches a card that asks
  someone else under that key: that person gets a notification instead.
- With urgency `time_sensitive`, with another member as recipient, or while an
  older notification is still open under the key, it sends a notification as
  before. An FYI card never alerts a phone.
- `notification_withdraw` takes back the FYI card and the notification under the
  key, never a decision.

Every run of a schedule can be a new chat. An FYI from one run takes the place of
unread FYIs with the same key from earlier runs of that schedule, so a daily note
is one card. Decisions stay until they are answered or withdrawn. A run's cards
go to the schedule's owner. A turn that works for no person can't post a card,
and a schedule without an owner has neither tool in the chats it starts.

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
