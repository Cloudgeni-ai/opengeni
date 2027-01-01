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
| `assumed` | Nobody answered, and the agent went on with what the card said it would. |
| `withdrawn` | The agent took it back; `withdrawnBecause` says why. |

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

## Only words can answer

An agent posts `yesLabel: null` when no button can hold the answer, such as an
address. The card then has no yes button, a swipe to the right does nothing, and
the field for the person's own words is how they answer. A no-button may stand
beside it. A card with a `draft` can't leave the yes button out, since its text
goes out on a yes. On an FYI and on a card with choices, null changes nothing.

The server keeps such a card as `wordsOnly`, with `yesLabel` still a string. An
app from before this draws that button, and pressing it is refused with 422 and
words that say to answer in words.

## Changing the draft

Where a card has a `draft` and can be answered, the person can change it first, in
the editor that email approvals have. The recipient is plain text, since the agent
may name a person, a channel or an address. The card says `draftEditable`; a client
offers no Edit without it, so an older server is never sent a version it would
refuse.

- **Their version goes with a yes, a choice or their own words** as `draft`: every
  part the agent's draft has, whole. A no takes none. Undo within the five seconds
  brings the card back with their version still in it.
- **The server checks it** with the answer: against the card's revision, the parts
  it has, their lengths, and that the recipient and the message aren't empty. One
  that says the same as the agent's is no change. What they wrote is stored on the
  answer, beside the agent's own on the card.
- **The agent gets it exactly.** The message in the chat shows the version after
  the button. Its `modelContext` holds the same as JSON and says that they changed
  it and that this version is to be used as it is. With a choice, which may be not
  to send, it says to do what the choice says and to use their version where that
  uses the draft. With only words it says that their version replaces the agent's
  but isn't a yes. `list` tells which answers
  changed the draft, and gives the version whole while the agent has yet to finish
  the card.
- **Looking back,** Earlier, "Answered for you" and a card that comes back show the
  text that was approved.
- **When something else came first,** nothing is lost. If the agent changed the
  card, it waits again and offers their changes. If it was answered or withdrawn,
  the person hears that their version wasn't sent and can copy it.

What they write is kept while the app is open, also when they look at other cards.
It isn't stored on the device until they answer. In an app that holds several
accounts, each has its own version, and signing out forgets it.

## Going on without an answer

An agent that can carry on says so on the card: `assume` holds what it goes with
(`pick`, and `choiceId` when that is one of the choices) and, when it wants, the
time (`at`). A decision has to say what happens without an answer, in
`ifYouWait` or `assume`.

At `at` the server closes the card as `assumed` and wakes the agent with an
update that repeats what to go with. Both happen in one transaction under the
card's row lock, so an answer in the same second either comes first, and nothing
is assumed, or is a correction. An agent that goes on earlier closes the card
itself: `withdraw` with `chose`, and with `because` when there is a reason worth
reading. The card then keeps `assumed`: what it went with, when, whether that was
`early`, and that reason, which the closed card shows under "Why".

The person can still answer an assumed card. Their answer reaches the chat as an
ordinary message whose `modelContext` also says what the agent had gone on with.

Time never gives permission. A card with a `draft` can't have `assume`, and the
agent can't pass `chose` for one. An archived chat's cards wait until it is
restored; a cancelled chat's close without waking anything. When the person has
stopped the chat, the update waits and reaches the agent with its next turn.

Where a workspace turns cards off, nobody can see, answer or withdraw one any
more. Every decision that still waits there is then taken back at the worker's
next look, with or without a time, and its agent is told once per chat that
nothing was decided and to ask in the chat before it goes on. Turning cards on
again before that leaves them waiting; afterwards they don't come back.

The worker asks for the cards that are due every ten seconds
(`decision-card-assumptions`). The routine that lists them is installed without
permission to run it, because the release before it would not start next to one
that can run. Until a later release grants it, `post` refuses a card with `at`,
so none promises a time that nothing keeps. The agent then leaves `at` out and
closes the card itself.

## The order

Each person has one stack per organization, across its workspaces. Every card
has a priority, from what waiting costs the person:

| Priority | Meaning |
| --- | --- |
| 5 | Something is being lost or is broken right now. |
| 4 | After today it costs money, a deadline or a promise. |
| 3 | Someone, or an agent, stands still until they answer. |
| 2 | No hurry. What a decision has unless its agent says otherwise. |
| 1 | Good to know. What an FYI has unless its agent says otherwise. |

The highest priority comes first, then the nearest `decideBy`, then the oldest
card. So the order follows from the cards alone: no agent places a card next to
another, and none has to look at the others first. An FYI the person must know
soon may stand above a decision.

An agent sets the priority of its own cards, when it posts them or later. It can
also change another chat's card in its workspace for the person it works for, as
they have agreed: in that person's stack only, and with a reason they see
(`priorityReason`). That holds while the card waits, until the card's own agent
gives it another number. So one agent can look after the whole stack without the
others undoing it.

The person can set any card's (`PATCH /v1/workspaces/{id}/decision-cards/{cardId}`
with `priority`); theirs then stays for that card, also when it comes back. A
card that asks several people keeps each one's own choice apart. An updated card
keeps its priority unless its agent gives another, and its age.

Every write that touches places takes the locks in one order: the chat, the
cards by id, the stacks by person, then the places.

Until migration 2231 agents placed cards by a sort key, and one chat could keep
the whole stack. `place` in that `PATCH` is still accepted from older clients and
sets the priority the place now means. `decision-card-settings` still stores its
keeper, which does nothing.

## Who sees a card

A card, its answers and its phone alerts follow the row security of its chat: a
private chat's card is visible to that chat's person alone. A card's place in
the stack holds ids, times and its priority, never text, because one stack spans
workspaces. Why an agent changed a priority is therefore kept on the card, and
only the person it was changed for gets to read it.

A card keeps its place while its person can't reach it: they left the workspace,
it turned cards off, or its chat is closed to them. Such a card isn't listed
and isn't counted.

A host that decides which chats may be opened (`sessionAuthorization`) is asked
before a card is shown, changed or answered, and answering also needs
`session.append`. When it refuses, the card is not found.

Only the people a card asks (its deciders) can answer it. Each must be able to
open the chat, and anyone other than the person the agent works for must have
allowed other members' agents to reach them.

A card has one key in its chat, whoever it asks. In a shared chat, a turn for one
person can't post on a card that asks only someone else, unless `deciders` names
who it is for; that moves the card to them. Calls at the same moment with one key
are applied one after the other, each on the card as the last one left it. A post
never covers an answer the agent hadn't seen when it posted.

An agent is told only of the person's cards from its own workspace, never that
others wait elsewhere. In a shared chat it is told only of cards from shared
chats, because others can read what it is told; it learns how many more there are
in the workspace, not what they say. For the same reason it gets the reason for a
changed priority only when that was written in a shared chat too.

A private chat with full access reaches the person's cards in their other
workspaces of the organization too, when it passes `workspaceId`. It acts there as
the person who gave that access, who must be the one the turn works for: it reaches
only workspaces they belong to that have cards on, and only chats they can open
there. EU-only content stays in EU-only workspaces, as for the session tools
([organization tenancy](organization-tenancy.md)); a list of every workspace names
those it leaves out for that reason. Without `workspaceId` nothing
changes: `list` shows this workspace's cards and doesn't mention others.

## Alerts

A phone alerts for a decision with priority 5 or 4 when it is new, when it comes
back, and when a new version of it has a higher priority: once per revision
(`decisionCardAlerts`). Everything else waits quietly in the stack, also when it
lands first. A card the person put away alerts when it returns, whatever its
priority. Changing only the priority alerts nobody. Answering, withdrawing or putting the
card away drops an alert no phone has received. So does a priority that no longer
calls for one, but not the alert of a card the person put away. Rewording the
card changes what the alert says. Just before it is sent, the alert is checked once more as
its person: a deleted chat, a workspace they left, or one that turned cards off
sends nothing. An FYI never alerts. Something that can't wait for the person to
look needs a call.

The database routine that queues these alerts is installed without permission to
run it, because the release before it would not start next to one that can run.
Phones are alerted once a later release grants it; until then cards wait in the
stack without a phone alert.

## Archiving

Archiving a chat takes its cards out of every stack, and restoring it brings the
waiting ones back. A chat with a waiting decision is never archived for being
idle: it stays until the card is answered or withdrawn, like a chat with a
pending question. An FYI asks nothing and holds nothing back, and neither does a
card where cards are turned off.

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
- Dismiss, beside Later, closes a decision without an answer. It is the answer
  `seen`: the chat reads "Dismissed", and the agent is told that it is neither a
  yes nor a no, and not to ask again unless something important changes. On an
  account to connect and a paused goal it is `dismissed: true` in the `PATCH`,
  which tells no agent. A question is skipped and an approval declined instead
  (422), since a chat stands still until they are settled.
- An answer that didn't count is always told: which card, what the person
  answered, what happened instead, and their own words to copy. It stays until
  they dismiss it. Where both don't fit, the next card waits behind it.
- A press, a swipe or a key counts only on a card that had been in its place for
  600 ms when it began. The second half of a double press answers nothing.
- A swipe to the right sends a choice only once that choice has been on screen.
  Until then it brings the choices into view. The button may answer at once,
  because it names the choice (`decisionCardSwipeShows`). When the agent changes
  the card, its choices have to be on screen anew.
- No key answers a card. The left and right arrows did once, and one pressed by
  accident said yes. On web and desktop the digits 1 to 9 pick a choice, and a
  button or a swipe sends it.
- Under a card that only words can answer, the hint names only the ways it has.
- On a phone and in a narrow window the agent's suggestion and its downside stand
  right under the title, before the text, so they are seen without scrolling. When
  it needs an answer and what waiting does stay at the end. A wide window has room
  for all of it, in the old order.
- Where a card goes on below its edge, a line above the buttons says so: "2 more
  choices below", or "More below" for text. The choice the button names isn't
  counted. A press scrolls down, and the line goes for good once the end has been
  on screen, until the agent changes the card. Where large text leaves the card
  little room, the line is left out and the text keeps it (`decisionCardGoesOn`).
- On a question's card, "Send answer" is off until something is picked or written.
  Where several may be picked and none has to be, it says "None of these" until
  then, and sends an answer with nothing picked (`humanInputSaysNone`).
- Words written on a card go along with whatever button answers it, and the line
  with Undo says both. A person who has written "only after the backup" and
  presses yes must not have said yes without it.
- Until then they belong to the card and stay on the device until the person
  erases them or the card is finished: also when the app is closed, the card is
  put away, or somebody else answered it. Signing out of the phone
  app says how many cards have any, and deletes them.
- The stack is read with the inbox. Where nobody has cards on, a timer asks only
  every five minutes, and a hint that something changed asks at once.
- An agent's question, an approval, access it needs and a paused chat stand in the
  stack in their chat's own form, with that form's buttons. An answer in either
  place settles both. Approvals take buttons only, never a swipe or a key.
- An email that waits for approval can be edited on its card. The person's version
  goes out exactly as written, when the five seconds to undo are over. Until then
  it is only in that window: closed before, nothing is sent and the card still
  waits. If somebody else decided first, or the agent changed the email, the
  person is told and keeps their words.
- What isn't a card (finished replies, billing, notifications) stays one tap away:
  above the cards while something is new or needs the person, and always at the
  foot of the list. Where the list isn't beside the cards, the way there also
  stands on the page itself when there is no card, or when the cards couldn't
  load. Nothing counts twice. An unread note an agent
  called `time_sensitive` shows its title there, since it can't wait to be found.
- A choice's `preview` stands in full on a question's card, and the card scrolls.
  In a chat a long one scrolls in a box of its own, as before.

The phone app's Inbox is the stack where cards are on
(`packages/react-native/src/decision-cards/`, `apps/mobile/app/inbox.tsx`). A
swipe right presses the yes button and left the no button, whichever of them the
agent suggests (`suggestedChoiceId: "no"` only makes the no button stand out); the drag
runs on the UI thread. `react-native-gesture-handler` is a peer dependency of
that entry point alone. `opengeni://lab-cards` shows the stack over fixture
data, without a server.

An answer goes to an agent, so the iPhone app has it refused (403) until the person
has allowed sharing with AI providers. The app asks before the answer leaves
(the deck's `permission`). Not now leaves the card and the words as they were;
Allow sends the answer as it was pressed, whatever the card says since. Until
then the card takes no touches. Later asks for nothing.

The web Inbox is the same stack
(`packages/react/src/app/components/decision-cards/`,
`apps/web/src/routes/inbox.tsx`), with the list beside the cards where there is
room. It takes keys as well, to look through the cards, pick a choice, speak, put
a card away and undo, but none while the person is writing or a dialog is open. A
finger can swipe, a mouse can't, so text can be selected. The desktop app notifies
on the same terms as a phone; a click on the notification opens the card. The
ui-kit's "Decision cards" page shows every state over fixture data.

The phone app's Inbox opens on every workspace. The web Inbox, and so the desktop
app's, opens on the workspace the person is in, and follows them to the next one:

- One menu beside the title picks that workspace, another, or all of them. It is
  there whenever cards are on, or something waits, in more than one of the
  person's workspaces, also when none wait in this one.
- "All workspaces" is remembered on that device, for that person, until they pick
  the workspace they are in again. Any other pick is only for now: it ends when
  they leave the page, go to another workspace, or press Inbox in the sidebar.
- A quiet line says how many wait in the other workspaces and leads to them, for
  now. A card there at priority 4 or 5 is shown by its title and its workspace,
  and opens at once. An empty workspace says that nothing waits in it, and how
  many do elsewhere. Where the page is narrow, the pressing card takes the place
  of the quiet line.
- A card opened by its address (a notification, a link, its line in a chat)
  always shows, among the workspace's own and with its workspace's name. The
  choice stays as it was.
- What isn't a card follows the same choice. An urgent note from another workspace
  still shows its title, with the workspace's name. Billing belongs to the
  organization and shows in all of them.
- The list, its count, the keys and the sidebar's Inbox count are all about what
  the page shows. The sidebar counts the decisions that wait, requests included,
  plus what isn't a card and needs the person; a card that is only good to know is
  in the list but not in that count. Where only something pressing in another
  workspace waits, the sidebar shows a dot. The desktop app's Dock count is for
  every workspace, as on a phone.

A chat says in its own timeline what its agent asked and what the person
answered (`packages/react/src/timeline/projection/decision-cards.ts`), on web and
phone. The line opens the card while it still waits for the person reading it.

A chat also shows how much of the person's stack comes from it: a chip leads the
row above the message box, such as "3 cards", while something waits from that chat
or from any chat started from it, at any depth. A press shows the same stack with
those cards alone, over the chat, which stays as it was underneath
(`DecisionStackStore.enterChat`, `decisionCardsInChat`). It never opens by itself,
and closes by itself once the last answer has gone out and nothing is left to tell,
such as that an answer didn't count or a question ran out of time. Its close button stands
beside Undo; an answer they close on goes out all the same. The count comes from
the stack the app holds already, so opening a chat asks for nothing more. Which chat
stands under which is read with the stack (`sessionParents`), as the person: a chat
they can't open ends the way up, so a card below somebody else's private chat isn't
counted above it. Without cards there is no chip. Chats embedded in another product,
and first-party side panes, have none either (`waitingCards` in `SessionUiFeatures`).

One setting: a workspace admin turns cards on under the workspace's General
settings.

## A middle the agent draws itself

`html` on a card is the agent's own HTML fragment, shown in place of `body`:
picking several of many, setting an amount, reading a chart, changing a text,
comparing drawings. **Nothing that comes from it can answer the card.** A yes, a
no and Later come only from what the system draws around it, by the person's own
hand: who asks, the title, the buttons, the swipe, speech, Later and Undo. `body`
has to say the same in words; it shows where the HTML can't be drawn or breaks.

- **The page** is the one an inline visualization gets (`inlineHtmlDocument`), in
  the same sandbox and without site tools. `decisionCardHtmlDocument` adds the
  card's colors, text size and one script. The next card's page loads before it
  is reached.
- **What the page tells** is how high it is and what its controls say. In the phone
  app also where a finger holds a control, which can only keep the card from
  moving, and which line the person writes on. The agent's scripts run in the same
  page and can tell all of it too, so no message may ever answer, not even one
  that says what a finger or a key did.
- **Controls only fill in the answer.** Each named control's value goes with a yes
  or a choice as `fields`, and in words as `fieldsSaid`, which the person reads
  above the buttons first. A control is called what its label says, without the
  small text after its name, unless that tells two apart. One without words of its
  own shows its name and value. A list too long for three lines says how many
  there are and opens. What goes is what stood there when the press or swipe
  began: a press takes the keyboard from the page, which may then change a value.
  The agent gets the words the person read and the values, always both. With their
  own words the values go only when the person changed something, and the panel
  says so. A no takes none. A yes waits until the page has said what its controls
  are and they are valid. A page that hasn't said so in eight seconds gives way to
  `body`.
- **A finger** beside the page moves the card. On the page it moves the card only
  in the phone app, where the app's own gesture recognizer sees it; a browser
  gives the frame its fingers, so there it does nothing.
- **The stack's keys** are off on such a card, also when it shows `body` instead: a
  page can hand its keys on or go away while the person types, and no browser says
  for certain which page a key was meant for. The person presses the buttons, or
  reaches them with Tab and Enter. When the card goes away by itself, the keys stay
  off until the person presses something in the app, so that a key meant for the
  page doesn't answer the next card either.
- **Links** open from the person's own touch only.
- **What the person set** stays on the device until the card is finished, like
  words they wrote, and belongs to that version of the card. A page the phone
  ended to save memory is drawn again with it.
- **The phone app** needs `react-native-webview` for it: pass
  `renderDecisionCardHtml` from `@opengeni/react-native/decision-cards/html` to
  the deck as `renderHtml`. Without it, the words show.

## The agent's tool

`decision_card` has five actions: `post`, `priority`, `withdraw`, `list` and
`answer`. It belongs to the `notifications` capability. Sub-sessions don't have
it: their lead decides what a person is asked.

The `priority` and `deciders` of a `post` belong beside the card. Written inside
`card` they count the same when there are none beside it; the published schema
doesn't mention it. Any other name the card doesn't have is ignored, and the
result says which, such as `card.key` or `card.suggestion.risk`.

`post` and `priority` return the card's priority and where it now stands among the
person's cards from this workspace; `theySetPriority` says the priority is the
person's own, and `list` gives the reason another agent changed it for. When a
new or changed card is posted, `phoneAlerted` is true only if an alert is on its way to a phone of the
person the agent works for.
`list` returns the top of their cards from this workspace and the chat's own latest cards with their
newest answers, long ones shortened, and counts what it leaves out. Questions,
approvals, access and paused goals stand in the same list; `kind` tells them
apart. `priority` moves one of them by its `cardId`, with a reason.
`answer` refuses them: only the person answers those. With `workspaceId`, `list`
shows another workspace, or with `all` every one in the person's one order, and
`priority` and `answer` reach a card there. The person's own Personal workspace is one
of them. In every workspace, a write is held to the
turn that made the call, so an attempt that was replaced changes nothing.

`answer` records what the person told the agent in a message, for a card of its
own chat or of another chat in the workspace. The answer is kept as the
person's, with the chat it came through. In another workspace, where agents can't
message each other, the answer reaches the card's chat as a message from the
person that says an agent passed it on. The turn it starts works for the person,
as when they write there themselves, but gets no app action grant and no full
access. Later turns in a chat they gave full access, such as a goal's, may have it.
Tool approvals are not cards and no agent can answer them. Reading and answering cards are no app actions either
(`admin_action_call`), where an agent's answer would count as the person's own.

## One stack for everything that needs the person

Status: cards an agent can go on without (`assume`) are built, and so are the
list of everything that waits, its order and its alerts (`packages/db/src/decision-cards/requests.ts`)
and what agents are told about it. Edited approvals and the apps are designed only.
Everything here applies only where
`decisionCardsEnabled` is on. Where it is off, the tools, instructions, model
requests, events, API answers and packaged chat stay as they are. An embedding
product that wants the stack asks for it in its own code; the packaged chat never
shows it by itself.

**The rule.** Whatever needs the person is in the stack once and stays where it
belongs in its chat. An answer in either place settles both, and nothing is
asked twice.

### What is in the stack

| What | Stored as | Answered with |
| --- | --- | --- |
| A question the agent can work past | a decision card | a message into the chat |
| A question the turn waits on (`request_human_input`), also a secret | the request, as today | `user.humanInputResponse` |
| A tool call that needs approval, also an email | the approval, as today | `user.approvalDecision` |
| Access an agent asked for, or a call lacked | its connection card, as today | connecting |
| A goal paused for the person | the inbox item, as today, for people who show paused goals | the chat |
| A Skill change an agent made for the person | the pending Skill revision, as today | approving or declining that revision |

Finished replies, notes from schedules and billing notices stay in the inbox
list below the stack.

Only the first row is a decision card. The others are already inbox items
(`needsYou`), except a Skill change, and stay the only record of themselves: the stack reads them and
shows them as cards. `GET /v1/decision-cards` returns them in the same list and
order as cards, with `request` set. Only a client that asks for them gets them
(`?requests=true`), since an older one would answer a request as if it were a
card:

```ts
request: {
  kind: "question" | "approval" | "access" | "goal_paused" | "skill_change";
  /** The request or approval to answer, through the chat's own route. */
  sourceKey: string;
  /** Which of the call's questions this is, when an MCP server asks. */
  round: number | null;
  /** On a Skill change: the exact version to read, approve or decline. */
  skill?: SkillReviewReference;
} | null
```

A Skill change that waits (`docs/skills-lifecycle.md`) has no inbox item and
alerts nobody: the agent went on without it. It starts at priority 2. Only a client
that also asks for `skillChanges=true` gets it, since an older one has no way to
show what changes. It is there for the person the agent worked for, while they may
approve it, with the change itself on the card, and Save is off until the exact
files have been read. The Skill's own history says whether it still waits
(`packages/db/src/decision-cards/skill-changes.ts`), so the stack, the card in
its chat and Knowledge > Review are settled together, and one that is replaced
leaves. So does one nobody could answer any more: its Skill was replaced by
another, or it is a deletion and the Skill was moved or turned off since. An edit
of a Skill that is turned off says that saving turns it on. It stays when its chat is archived, as it does under Review. Not there: one
its agent already asks about in the chat, one whose chat was deleted, and one
uploaded from outside Opengeni, which has no chat. Agents don't see any of them in
`list`, and an agent never approves one.

Access says why the agent asked, in the reason it gave on its connection card. A call
that merely failed gives none; the card then names what was tried, "The agent needs
it for “Send message”, which it tried in this chat", which holds whether the agent
waits or has finished (`packages/db/src/decision-cards/requests.ts`).

An approval's line says whom it reaches and what it is about: "Send email to Kari
Berg: Offer for the garage". The server puts it together from the saved review, for
the person's stack and "Earlier" alone (`packages/db/src/decision-cards/approval-titles.ts`).
Agents' `list`, phone alerts and the inbox without cards keep the action's name. In
the lists the answer is "Approved" or "Declined" on every device; only the bar with
Undo says the button that was pressed.

Access to the person's own browser or computer reads "Connect your Chrome" or "Connect
your computer" in the stack, not the catalogue's "Connected Machine". One that is
connected already, and waits only for its owner's permission, reads "Let agents use
your computer".

An action whose account lacks access says so before the press. In the stack the button
opens the chat, because only the chat asks the provider: "Google must allow Opengeni to
write and send email from your Gmail first. “Send email” opens the chat, where you allow
it." In Opengeni's own chat the press asks the provider and the action then goes ahead,
which the line says too ("The email is sent as soon as you allow it."). A product that
embeds the chat keeps the shorter line unless it sets `accessAllowedIn`.

An app action that full access in the workspace would have let run (`docs/mcp-surfaces.md`)
has a second choice under its buttons, as in the chat: "Allow, and don't ask again in this
chat". It is pressed, never swiped, and it is one move with the approval. Nothing is
sent before the seconds to undo are over, so Undo leaves neither. Then one request does
both on the server, or neither. The chat's other cards then no longer show the choice, but
still wait for their own answer. Where the window is short, the choice scrolls with the
text, so that what is asked keeps its room.

The app reads the rest where the chat reads it: the question from
`getHumanInputRequest`, the approval from `getToolActionReview`. The stack draws
the frame, the order and Undo; the middle and the buttons are the same component
as in the chat, so the two never say different things. An item leaves the stack
when its record settles, whoever settled it and wherever: app, chat, Slack, a
phone notification, voice or expiry.

What the person answered themselves stays under Earlier for 48 hours, as cards do,
also after the app starts again and wherever they answered: the response has it in
`answered`, a list of its own that nothing can be answered from
(`packages/db/src/decision-cards/answered.ts`). It carries the answer, and the app
words it, so it reads the same in every language. An approval is there only when
the chat records who decided it, which it does for tool calls through a connection,
such as those of connected apps; the rest are under Earlier until the app is closed.

Words written on an approval, with "Say what to change", are a no with a reason. When a
signed-in person declines that way in a workspace with cards, the server marks the words
as theirs on the decision (`messageBy: "person"`,
`packages/db/src/sessions/approvals.ts`). Only then does the agent read "This tool call
was not executed. The person declined it and said: …", and only then do the chat and
Earlier repeat the words. A key, a chat integration or an agent that declines with a
message never gets that mark, also where the deployment lets it confirm changes for the
person, and neither does a workspace without cards: there the agent and the chat say
what they said before.

A chat that has another item in the stack doesn't show its paused goal as well.

### Which question to use

The agent chooses, and both tools say when:

- **It can go on:** a card with `assume` (see "Going on without an answer"). It
  shows "Otherwise: A, today at 15:00".
- **It must wait:** `request_human_input`. The turn stands still, as today. Where
  the chat's agent has `decision_card`, the question tool also says so and takes a
  `priority` with a reason. A chat keeps the question tool its prompt epoch began
  with (`question-tool-cards.ts` in the worker), so turning cards on or off never
  costs a running chat its prompt cache.
- **It is a password, key or code:** `request_human_input` with a secret question,
  whether or not the agent can go on. A card's answer is a message in the chat.
- **It no longer matters:** `withdraw` with `because`, one line the person can
  read under Earlier.

A card its agent went on without moves to Earlier with "Went with A" and a Change
button.

Time never gives permission here either: a tool call that needs approval still
asks when the agent makes it, and an approval that runs out of time is a no.

### Approvals and email

The approval is the card. The agent makes the call and posts no card about it,
so the person is asked once, about the exact content. Where they set the tool to
Allow nothing asks: they chose that, and an agent that still wants a yes posts a
card with the draft, which the person can change on the card (see "Changing the
draft").

- Only the person approves: with a button that says what happens ("Send"), never
  by swiping, by expiry or through another agent.
- After the button the app holds the decision for five seconds and shows Undo.
  Nothing has been released until then. Leaving the app sends it at once. If the
  app is killed within the five seconds, nothing was sent and the card still waits.
  An approval that didn't get through is not kept for later, because the world
  may have changed: the card waits again and says so.
- A message into the waiting chat replaces the turn, which lets go of its
  approvals and questions, as today. They leave the stack at the same moment.
  An email that waits on its own (below) stays.

**An email doesn't hold the agent.** Where the workspace has decision cards, a
Gmail call that sends an email returns at once: it isn't sent, it waits for the
person, and the agent goes on. `connector_action_waits` marks such a request, and
`session.approval.waiting` puts it in the stack and on the phone. The chat does
not pause, so there is no `session.requiresAction` and no webhook of that type;
automations in the workspace that listen for approvals still run.

- The decision and the update that wakes the chat commit together. The worker
  then sends the stored email, with the person's edits, before the next model
  request of that chat, and tells the agent what happened. The model never writes
  the email again.
- One attempt takes the email before Gmail is called. If that attempt disappears,
  the email counts as unknown and is never sent again by itself.
- An approved email goes out when the chat can run: not while the chat is paused,
  waits on another question, or can't start a turn.
- Stopping the chat leaves the email waiting, like a card. Approving it after
  the Stop starts a turn that sends it, since that is a new choice by the person.
  One approved before the Stop and not yet sent goes out with the chat's next
  turn. An archived chat offers no decision until it is restored.
- The agent takes an undecided email back with `withdraw` and its `cardId`
  (`session.approval.withdrawn`). After that an approval is refused.
- With cards off, in a chat that lives in Slack or Teams or works for no person,
  and for a tool that sends nothing, the approval holds the turn as before. An
  email approved before cards were turned off is still sent.

**Edited text.** A review names the fields the person may edit. The decision
carries the edits and the review's `actionDigest`. In the transaction that
accepts it, the server checks both, writes the new arguments and their
fingerprint on the stored action and keeps the original beside them. The gateway
runs the stored arguments, so what the person saw is what goes out, character for
character. The tool result tells the agent that the text was changed and what was
sent. The call the model wrote is never rewritten. A decision with edits for a
field that isn't named, or for an older digest, is refused.

What the person types is literal: a secret reference they write goes out as
written and is never looked up. A reference the agent wrote stays one, and the
card shows it as a reference, never the value behind it.

### Answered in the chat

A person may just write their answer in the chat. When a message of theirs starts
a turn in a chat with waiting cards, the agent is told which they are (key and
title only, at most five, after everything already sent to the model, and once for
the same cards; `waiting-cards-line.ts` in the worker). A card's own answer doesn't
count as such a message, and an FYI, another person's card and one posted after the
message are not named. It records the answer with their own words (`answer`,
`theirWords`). The card then stands under "Answered for you", with the quote and
Take back. No model reads replies to find questions: the tool text says that a
decision belongs on a card, with a short mention in the reply.

**Take back** (`POST …/decision-cards/{cardId}/answers/{answerId}/take-back`) is for
the person the agent answered for, and only for an answer an agent gave. In one
transaction the card waits for them again where it stood, and its own chat gets a
message that says to stop, undo what it did where that is safe and tell them what
stays done. The answer stays on the card with `takenBackAt`, and `list` shows agents
`theyTookBack`, so none records it again.

- When the agent had gone on without an answer first, the card is back at what it
  chose, and the person can change that.
- When the time in `assume.at` passed meanwhile, the card waits without a time. The
  agent has just been told to stop, so nothing goes on by itself.
- The card alerts no phone: the person is looking at it.
- Doing it again changes nothing. A card that has moved on since is refused with a
  409 and the card as it is now. The apps then say what stands on it: a newer
  answer, or that the agent changed the card or no longer needs it.
- The message can be removed from the chat's queue before the agent reads it
  (`taken_back_turn_id`). Nothing was taken back then: the card is answered again,
  unless it was asked anew, answered or gone on with since. Taking it back once
  more sends a new message.

### Order, alerts and the count

Approvals, waiting questions and access start at priority 3: work stands still. The
person can choose another. An agent can too, with a reason they see: on the
question itself, and with `action priority` for another chat's item. The number is
kept beside the request (`decision_request_priorities`), one for everyone it asks
and one for each person who chose their own. The choice ends with the request, so the next
paused goal, or an approval whose call id comes back, starts at 3 again; for an
account to connect it lasts until the account is connected, since every turn takes
that card back and posts it again. The person puts a request away with the inbox's
own snooze, through the same `PATCH` as a card.

One rule alerts phones for all of them: priority 5 or 4 when it is new. An
approval, a question the turn waits on or an account to connect also alerts at 3
when the person wrote, answered or approved something in that chat, or in the one
that started it, during the last 30 minutes: they are working with it, and it
stands still (`decisionRequestAlerts`). The alert is
queued as before cards and checked against this rule just before it is sent. When
one event asks several things, the most pressing decides. One item alerts once,
whichever way it is shown.

The badge counts what waits in the stack and needs an answer.

### What the person sees when something else happens

| What happens | On the card | The agent |
| --- | --- | --- |
| Two places answer at the same moment | The first counts. The other shows what was answered, and by whom | gets one answer |
| Someone else it asks answers first | "Bea answered: Ship it" | gets one answer |
| A question expires | It leaves, with "It went on without an answer" | gets `expired`, as today |
| The chat is stopped, or a message replaces the turn | The items leave | gets nothing more |
| The chat is archived | Its items leave, except a Skill change; restoring brings cards back, not a turn's questions | |
| A newer version of a Skill change is suggested | The newer one takes its place | |
| The agent takes a card back | "No longer needed", with the reason | |
| The turn moves to another machine | Nothing changes | keeps the same request |
| Offline | Answers to cards and questions are kept and sent later; an approval can't be decided | |

### How each part is proven

- **One item, two places:** the same request answered from the stack and the chat
  at once, 20 rounds on real PostgreSQL: one decision, one wake, no item left.
- **Assume:** the time passes with the app closed; an answer in the same second;
  a correction afterwards; the server restarted across the moment.
- **Approval:** Undo within five seconds sends nothing; an agent's token, a swipe
  and expiry can't approve; the same decision twice releases once.
- **Edited text:** the bytes the provider got equal what the card showed.
- **Off means unchanged:** tool definitions, instructions, a whole model request,
  the events and API answers of a chat with a question and an approval, and the
  packaged chat's markup, compared byte for byte with the version before cards.

