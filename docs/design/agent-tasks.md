<!-- docs-refs: record -->

> **Design, 27 December 2026.** It is being built in steps, off by default. Paths and names may move. Code wins.

# Tasks for agents

## The problem

What is the smallest thing that lets any number of agents, in any structure,
over weeks, finish work together without losing any of it, doing it twice, or
talking about it more than needed?

Today a chat has one goal, and everything else it has promised lives in
messages it has read. Compaction replaces those messages with a summary. The
chat that asked for work learns how it ended from a message the other agent
must remember to write, or, for a child, from the child's last answer. When the
other chat can't go on, only a parent is told.

## The answer in short

- **A task is its own record**: what is wanted, one owner, and who asked. It
  can be part of another task and wait for others.
- **Agents set three states**: open, done, dropped. Opengeni works out the rest,
  such as "waits for #128" or "owner has no model capacity".
- **One rule says who acts when work stands still**: the nearest chat, from the owner up
  through those who asked, that can go on and hasn't been told of it. If none is left, the
  person sees it.
- **News is worked out from the records and never queued**, so it can't be lost.
  A chat is woken only when there is something it can act on.
- **Goals stay as they are and remain the engine.** A chat that owns tasks keeps
  going through the same continuation as a chat with a goal.
- **After compaction a chat gets its open tasks back**, word for word.
- **A chat started by another chat gets its task by itself**, so nothing depends on
  agents remembering to make one.
- Two tools. Off by default, with no change for anyone who doesn't turn it on.

## What real work showed

Before drawing any tables we read messages, tracker calls and waits in three
large groups of chats that had worked together for weeks. The figures are
private. What they say about the design:

| What we saw | What it means here |
| --- | --- |
| Agents almost never ask each other for status by message | A visible list alone saves little. It must not be the main point. |
| The most common exchange is a loop: check this, here is what's wrong, fixed, check again | One task has to live through all the rounds, so it can be opened again |
| Some messages only tell something and need no answer, but still wake the reader | A note on a task wakes nobody |
| Many messages change work already under way | A change must reach the owner, and a result for the old wording must not count |
| Chats that lead work read their own orders and their own history again in most of the stretches between two compactions | Giving a chat its tasks back after compaction matters more than any list |
| A large share of messages between chats go outside the sender's own tree | Tasks can't be tied to parent and child |
| Most waits are for something outside: a build, a test run, a merge, a time | Tasks don't replace `wait_for_input` |
| One capacity shortage sent the same chat many notices within minutes | News to one chat is gathered into one message |
| Messages were never lost, but some waited many hours for a busy chat | Delivery works. What is missing is knowing that something is still owed. |

So tasks are worth building, but mostly for memory and for knowing what is
owed. By our own sorting they remove only a small part of the messages between
chats. Handing over work, results and changes still wake someone, as they
should.

## What we have, and what happens to it

| Today | With tasks on |
| --- | --- |
| Goal | **Stays.** It is still what a person or a chat sets for the chat itself. Its continuation also drives owned tasks. |
| Goal continuation | **Used.** One engine, one more reason to run. |
| Child result | **Stays, and settles the task the child was started with.** For a child started on a task that already existed, the task's result is the news, and the answer that settles it isn't sent a second time. |
| `wait_for_input` | **Stays** for everything outside Opengeni. A chat that waits only for tasks just ends its turn. |
| Queued message | **Stays** for questions and talk. Tasks replace the ones that hand over work, give a result or change what is wanted. |
| Steer | **Stays** for "stop what you are doing now". A changed or dropped task reaches a running owner when its turn ends. |
| Task notes | **Left alone now.** A note on a task does the same job where the work is a task. If the comparison goes well, stop offering task notes where tasks are on. |
| Work claims | **Left alone.** They are advisory, about outside things such as a pull request, and may overlap. An owner of a task may not. |
| Decision cards | **Used.** A person's answer is always a card, never a task given to a person. |
| Projects | **Left alone.** A task shows under the project of its owner's chat. |
| Child notices (paused, no capacity, needs an answer) | **Used as facts.** The same facts now also reach a chat that isn't the parent. |

## Two designs, and a smaller one

**A. A record of its own beside goals (recommended).** Tasks have their own
tables. The goal engine reads them.

**B. The goal becomes a task.** `session_goals` turns into rows in one table, and
a chat's goal is the task it gave itself. One idea instead of two in the end.

**C. An open request.** No task at all: a queued message can ask for a result,
stays open until the other chat closes it, and the close carries the result.

| | A. Own record | B. Goal becomes task | C. Open request |
| --- | --- | --- | --- |
| Several pieces of work per chat | Yes | Yes | Yes |
| Work that waits for other work | Yes | Yes | No |
| Owner replaced, work and history kept | Yes | Yes | No, the request belongs to that chat |
| Survives compaction | Yes | Yes | Only by reading the message again |
| Change for products that use goals | None | Large: API, events, revisions, reports and approvals all hang on goals | None |
| New concepts for an agent | One | One, and the old one means something new | None |
| Way back if it doesn't help | Drop the tables | A migration of every goal | Drop a column |

C is the closest rival. It covers the review loop, which is the most common
case, with almost nothing new. It fails at the point tasks are for: when the
other chat can't go on, there is nothing to hand to somebody else.

B may be where this ends. A does not block it: when a chat's goal and its tasks
turn out to be the same in practice, a goal can become a task without touching
the tasks. Doing it first would risk every running goal for a gain we haven't
measured.

## Data model

Six tables in one migration, all under workspace row-level security.

**`agent_tasks`**

| Column | Meaning |
| --- | --- |
| `id`, `workspace_id`, `number` | The number is per workspace |
| `key` | Optional name chosen by the chat that asked. The same key from the same chat is the same task |
| `title`, `text`, `text_revision` | What is wanted. The revision rises when the text changes |
| `state` | `open`, `done`, `dropped` |
| `settled_revision` | Rises each time the task is settled or opened again |
| `owner_session_id`, `owner_epoch` | One owner or none. The epoch rises with every handover |
| `open_needs`, `open_under` | How many open tasks it needs, and how many are under it |
| `needs_revision` | Rises each time the last thing it needs is settled |
| `ready_revision` | Rises each time the last thing it waits for is settled, needed or under it |
| `settled_by_answer` | The owner was started with this task by `session_create`, so its final answer settles it |
| `group_id` | The call that created it |

**`agent_task_groups`**: `under_task_id` (the task they are all part of),
`asked_by_session_id`, `asked_by_subject_id` (the chat that asked, and the person
its turn ran for), `asked_by_chat` (still says that a chat asked when that chat is gone, so
a person's own task isn't taken for one) and `asker_session_id` (the chat that is the asker now,
see below).

**`agent_task_needs`** (`task_id`, `needs_task_id`): this one can start when that one
is settled, which means done or dropped.

**`agent_task_log`**: created, given, handed back, changed, moved, note, done, dropped,
opened again. Only added to. It holds the text of notes and results, who wrote them and in
which turn. That turn has the person it ran for, its limits, and the accounts and connections it
could use, so none of them is copied.

**`agent_task_told`**: one row each time a chat is told something about a task: which chat, in which
turn, what (an assignment, a result, a standstill, a text it read, a note), and in which place,
which is the task above and its owner epoch. **A row counts only if its turn wasn't cut off.** How
the turn ended is read from the turn and its events, and never copied. A turn that reached a limit
counts as cut off. The rows outlive the chat, so that a deletion can tell what it had read from what
it hadn't.

**`agent_task_counters`**: one row per workspace. It gives the numbers, and every write to
tasks locks it.

**A group is the tasks created in one call under the same task.** So every group
has exactly one asker, and groups form a tree. A task moved to another place
becomes a group of its own.

**Who asked is a task, not a chat, whenever there is one.** For a task under
#120 the asker is whoever owns #120 now. When #120 gets a new owner, everything
below follows without a word to anyone.

**What has been told counts for one asker in one place.** A new owner of #120 has heard
nothing, so it gets all results and problems under #120, also those the earlier owner has
read.

**The two counts, the two revisions and a group's present asker are the only things stored that
could be worked out.** They change in the same transaction as the task that is settled, opened
again, handed on, created or linked. The asker is stored so that the database can decide who may see
a task without following the tasks above it. The test program compares them with the links after
every step.

### Writes

- A call is one transaction: all items or none. It locks the chats first, in order of ID,
  and then the workspace's counter row. Everything that touches both, such as a chat being
  deleted, uses the same order. A deletion already holds its chats, so it waits only half a
  second for the counter row and is then tried again. Deleting a chat that no task names takes
  no such lock. So task writes in one workspace happen one after the other, and a check for
  circles can't be overtaken.
- Every write that could be repeated is safe to repeat. The operation's identity
  is made from the turn's attempt and the tool call, so agents don't send one, and a repeated call
  gets the first answer again, also when that was a refusal. A call from a turn that has been
  replaced changes nothing.
- **What a chat may see is asked before the call takes its locks**, because an embedding host may be
  the one to answer. If the call then meets a chat nobody asked about, it is taken back, the question
  is asked, and it starts again.
- **New tasks come first, then the changes in the order given.** A circle is looked for once, when all
  items are written. A call creates up to 1,000 tasks and changes up to 100 that exist, because
  every other task write in the workspace waits for it. That includes the end of a turn whose final
  answer settles a task. In the extreme case that was measured, 1,000 new tasks with 48,725 needs in
  all, the wait was 4.8 s.
- **A refusal tells of every fault in the call at once**, up to 20 of them and how many more there are,
  so that one more call is enough. An item that builds on one with a fault isn't judged. A new task
  is named by its key or title, because its number is gone with the call.
- What is left empty counts as not given, since some models fill every field. NUL characters are
  taken out, because PostgreSQL can't store them.
- **A task is settled only by an owner that knows what it settles.** What an owner has been
  told has a name, made of the owner epoch, the text revision, the settled revision and the
  needs revision. If the task has another name now, the call is refused. That covers an
  earlier owner, an old text, a "done" from before the task was opened again, and work
  that built on something since redone.
- **Handing a task on, opening it again and changing part of its text are refused if the caller
  hasn't read what goes with it**: the text as it is now, what was said when it was last opened,
  and the notes that are sent along. It has read them when it was told them, read them with
  `task_read` or wrote them. Notes the owner wrote itself aren't sent to it, so they don't count.
  The answer says to read the task first. In a change of text, the part
  that isn't given counts as the caller's words too.
  A person's request carries what their page showed. Otherwise the words of one
  could start a turn with the access of another who never saw them.
- **A chat that is private to one person can't be given a task in another person's words**, and such a
  task's text can't be changed or opened again by another person's turn. The chat would refuse the
  words as a message, too.
- **Only notes from the task's owners and askers are sent along** to an owner or an asker. Anyone
  who can see the task may write one, and theirs are read with `task_read`.
- **A note by another person isn't sent along either if it was written after what decides whom the
  turn runs for**: the text, the reopening or the handover. Otherwise words that person never saw
  would be acted on with their access. It is read with `task_read` too.
- **How much is sent along:** a new owner gets the notes with the text, oldest first: the newest 20 of a
  task, at most 2,000 characters of each and 8,000 in all. Whoever hears that a task stands still
  gets the latest one. If any is left out or cut, the text says so and names `task_read`, and they count
  as unread until the task is read there.
- The refusal of a settle says only which of these it was. A changed text isn't shown in it, because it
  may come from another person or a turn with other limits. It comes with the owner's
  next turn.
- **Done is refused while the task waits**: for tasks under it or tasks it needs. The refusal
  names them.
- **Done is refused while the owner has unread results under it.** The answer holds
  them, if the person the turn runs for may see them. Otherwise it says that they come
  with the next turn. Without this rule, an owner that is already running can close its
  task without having seen what came in a moment before. A child's final answer counts as read
  when a turn of the owner has taken it in, not when it was sent.
- `done` and `dropped` without `say` are refused, so there is always a result or a
  reason.
- **Only the owner or the asker of a task can create tasks under it.** Under a settled task
  it is refused, and the answer says to open that one first.
- A task created without `under` by a chat that owns one open task becomes part of that one, unless
  it can only come after it. By a chat that owns several it gets no parent, and the answer says so
  and names the ones it could belong to.
- **A task doesn't go back to a chat that is archived or cancelled.** The answer says to give it to
  another one.
- A link that would make a circle is refused, counting both "part of" and "needs".

## The rule

> For every open task that stands still, exactly one chat is responsible for the next step:
> the nearest one, starting with the owner and going up through the askers, that can go on
> and hasn't been told of this standstill in a turn that ended normally. If no chat is left,
> the task is shown to the person who asked.

There is no list of cases for when to tell someone. The rule is worked out from the
records each time, by one function. It runs for one chat when its turn starts, and for a whole
workspace in the search described under "The search".

### When a task stands still

An open task stands still when nothing is in its way and

- nobody owns it,
- or its owner has stopped,
- or its owner has given up on it.

A task that waits for others doesn't stand still. At the end of what it waits for there is
always a task that moves or one that stands still, because circles are refused. That one has
a chat responsible for it. So an owner that stops is no news while its task waits, and
becomes news when the last thing in its way is settled.

| The owner's chat | Counts as |
| --- | --- |
| Works, has a turn waiting, or will be continued by the goal engine | Goes on |
| Waits for a person's answer or approval, or with `wait_for_input` | Goes on |
| Archived, cancelled, paused, failed with nothing that starts another turn, stopped by a limit, its budget, credits or a model it may not use, or without model capacity for as long as today's `child_waiting_capacity` notice takes | Stopped |
| Can still be told things and has heard of the task as it is now, but the engine doesn't continue it: a person stopped it, its goal is paused for another reason, or the engine stopped continuing it | Has given up |
| Deleted | Nobody owns the task |

These are known facts. Silence is not one, and no timer ever takes a task from its owner.
Pausing a whole workspace is not a stop, since everything resumes together.

**A standstill has a name**, made of the owner epoch, the settled and ready revisions, and the
stop itself: that pause, that failure, that shortage. When the same chat stops or gives up a second
time, that is a new standstill, and nobody has been told of it. A shortage that is only checked again
keeps its name. A limit counts until a turn has worked again, even if the goal it paused still is.

### Who is responsible

Go up from the task: who asked for it, who asked for the task above, and so on. A chat is
passed over when it

- can't go on or is deleted,
- owns the task itself and gave up on it, since it knows,
- or was told of this standstill, as the owner of the same task above, in a turn that
  ended normally, without a wait and without a question to a person that is still open.

The first one left is responsible. What follows from this without further rules:

- **Cut off means not told.** A chat that was stopped right after it got the news gets it
  again when it can go on. Until then the next one up is responsible.
- **Told and did nothing passes it one level up**, when that turn ends.
- **A chat that wants to let it wait says so with `wait_for_input`, in the turn it was told.** It
  then stays responsible until the engine counts that wait as over: when a turn starts that a
  person's message didn't start. A person who asks how it goes doesn't end it. If the task still
  stands still, the turn that ends the wait tells it again. A wait it makes in another turn is for
  something else and changes nothing.
- **A decision card or a question to a person from the turn it was told is such a wait too.** It
  holds the task until it is answered, and then the chat is told again. So the person doesn't get
  both the card and the task.
- **A new owner above has been told nothing**, so it is responsible again.
- **Any chat on the way up can act**, whether or not it is its turn: hand the task on, drop
  it, or take it. The next look at the records finds that nothing stands still.

When no chat is left, the task is shown to the person the first request ran for: in the card
stack where decision cards are on, and otherwise as one line in their Inbox. It is
shown, not sent, so nothing is lost if they look a week later. If that person has left the
workspace, it is on the page for whoever may see the chats. The same goes for the result of a top
task while the chat that asked for it can't go on or is deleted: the person sees what that chat
hadn't been told, and the chat is told if it comes back. A result leaves the Inbox when the
person has opened it, like any other line there, and a task when it no longer stands still. For a
task that a person made without a chat, the person is the asker and sees every result.

### What is shown

| Shown as | When |
| --- | --- |
| Waits for #n | Something it needs, or something under it, is open |
| With its owner | The owner goes on. Shown with when it last wrote on the task, since the chat may be busy with something else |
| Waits for a person | The owner's chat waits for an answer or an approval |
| Stands still | As above, with why, and which chat is responsible now |

### When a chat is woken

| What | Who is told | When |
| --- | --- | --- |
| A task to work on: given, changed, opened again, or free to go on after what it needs was settled | The owner | When nothing is in the task's way |
| Results | The asker | Once, when the last task in the group is settled. If the rest of the group is at rest, at the latest an hour after the asker last heard of the group |
| Problems: a task was dropped, or stands still and this chat is responsible | The asker, or the chat the rule finds | At the 1st, 2nd, 4th, 8th… in the group, and at the latest an hour after the chat last heard of the group |
| A task was handed on or dropped by somebody else | The earlier owner | With its next turn, whatever starts it |
| A note | Nobody | It shows in the task |

- **Problems don't wait for the group.** If the instructions are wrong, the asker hears it
  after the first failure and not after a thousand. When 1,000 fail in quick succession it
  is told ten times. The hour keeps a lone problem from being forgotten.
- **Results don't wait for what stands still.** A group is at rest when nothing its open tasks
  wait for can be worked on: the tasks themselves, what is under them and what they need, also in
  other groups. Then the results so far are told within the hour. While work goes on they wait.
- **Today's notice to a parent and the task's news come in one turn.** When a child with a task fails or
  runs out of capacity, its parent gets today's notice at once. The turn that starts works out what is
  news and tells that too, so there is no second wake. As with
  any messages, that takes the same person, limits and accounts. Otherwise each gets a turn.
- **What a chat did itself is not news to it.** It counts as told in that turn.
- **What is untold comes along.** Either kind of news brings everything in the group the
  chat hasn't heard.
- **One message for each turn whose words it is.** Messages with the same person, limits and
  accounts come in the same turn, like any messages. Others get a turn of their own afterwards.
  They are never mixed.
- **A person's Stop holds what the chat asked for.** Results and problems don't start a chat after
  it, but come along with its next turn. A new task from another chat starts it, as a message does.
  A task it had been sent or told before the Stop doesn't, also when the turn that heard it was stopped.
- **One call, one group.** A lead with four separate jobs makes four calls and hears
  about each. A lead with 1,000 of the same makes one, and hears once when all is well.
- **A dropped need** no longer holds the task that waited for it. The news to the
  owner says that it was dropped and why, and the owner decides whether the task
  still makes sense.
- **A chat that is running hears with its next turn.** The way a message is added to a running
  turn takes only a person's own message, with the same limits, so tasks would need a rule of
  their own. The first version leaves that out. Until its turn ends an owner may work on an
  old text, and its `done` is then refused. Whoever can't wait uses steer, as today.

### At most this many wakes

> wakes ≤ times a task was given to an owner + groups finished + times problems were told
> + times results were told of a group at rest

"Given" includes changed, opened again and free to go on. Problems are told at most
1 + log2(problems) times per group and asker, plus once an hour while new ones come or a
wait for one ends. The last kind also comes at most once an hour per group. For N
tasks given in one call that all go well, the sum is N + 1, where child results give 2N
today. Nothing is told twice to the same chat, unless the turn was cut off or its own wait
for that task is over. A continuation
of an owner is not a wake in this sense. The goal engine paces it as it does today.

### A task for every started chat

Agents forget to register things. So with tasks on, `session_create` without `task`
makes the task itself, with no extra call for either chat:

- The first message is its text (up to the 16,000 characters a task holds; the child has the
  whole message anyway), the parent asked, and the child owns it. The answer
  to the call holds its number. Its title is the title the chat was given, or else the first line of
  the message. A chat started without a parent gets no task, because nobody
  waits for its answer.
- **It is made in the transaction that queues the child's first turn.** So there is never a chat
  without its task, or a task without its chat, and a repeated call makes neither twice. The task is
  part of the one the parent owns, if that is just one.
- **The child's final answer settles it**, in the transaction that already freezes that
  answer for the parent. The parent gets the same message as today, once, and the result
  counts as told by it.
- **`done` comes only from the answer.** `task_set` from the child with `done` on this task is
  refused, and the refusal says so. Otherwise the parent would hear twice, from the task and
  from the answer.
- **A child that can't do it drops the task** with `task_set` and the reason. It finds the number with
  `task_read`. Then tasks that need
  it don't start as if it had gone well. While that turn runs the parent isn't told by the task. The
  answer that ends the turn tells it, as today, and counts as told. If the turn is cut off or
  ends without an answer, for example with `wait_for_input`, the task tells the parent as any
  dropped task does. The same goes when no answer has been sent a minute after the turn ended.
- **Every answer that is delivered today is still delivered**, unchanged and at the same time.
- **On a task that already exists** (`task` on `session_create`) the child's first message is
  "Do task #128: " and its title. The text and the notes come in the same turn, as for any new
  owner. If the parent can't give that task away, no chat is started, and the refusal says why.
- **A child started on a task that already existed** settles or drops
  it by the same rules. When the parent is the chat that gets the task's news, the result is
  told with the group, and an answer that settles the task, or comes in the turn that
  dropped it, isn't sent on its own. So a lead can
  make 20 tasks in one call, start 20 workers on them, and hear once, but of a dropped one early.
  A task alone in its group is told by the answer itself, which holds more than the news would.
  When somebody else asked for the task, that chat gets its news, and the parent also gets the answer
  as today. An answer that leaves the task open is always sent.
- **A long answer settles it too.** The task keeps up to 16,000 characters of it, and what is cut
  ends with where the whole answer is. The parent gets the cut copy it gets today.
- If tasks are turned off before the group is told, an answer that was to be told with it isn't
  sent on its own afterwards. The parent finds it with `session_events`.
- When its task is settled and the parent writes to the child again, later answers
  arrive as they do today. To have a new round counted, the parent opens the task again.
- A final answer that is really a question also settles the task. The parent reads it, as
  today, and opens the task again with the answer.
- If the task is handed to another chat, it becomes an ordinary task.
- If the child has no parent any more, its answer settles the task all the same, and whoever asked
  gets the news.
- The chat locks the workspace's tasks for this only when it owns such a task. That is the one thing a
  stop does for tasks. Finding who must hear comes afterwards.

**The task stays open when the answer isn't a whole answer to what was asked:**

- there is no answer, or an empty one, or the turn ended only because it reached a segment limit;
- the child has paused its goal;
- a decision card or a question from the child is open;
- the last thing the child was sent was refused. This is tested by the refusal itself, also
  when an earlier answer hasn't been reported yet;
- the text has changed, or the task was opened again or handed on, since the child was told;
- the task waits for others, or there are unread results under it.

An owner whose task stays open is an owner like any other: the engine continues it, unless
it waits or has given up.

### Settling

- **The owner's word settles it.** There is no state for "waiting to be
  accepted", because it would add a wake to every task to catch the few that
  are wrong. Whoever asked reads the result anyway, and opens the same task again
  with what is missing. The same chat gets it back, with its history.
- **When a check matters, the check is a task**: it needs the first, and what
  comes next needs the check.
- **Check, fix, check again** is one task for the checker, given by the chat that
  made the change. The checker closes it with what is wrong. The other chat fixes
  that and opens the same task again, until the result is good.
- **Dropping a task** drops the open tasks under it, except those that a task outside still
  needs, and what those need in turn. The ones that are kept move up to the asker of the
  dropped task.
- **When a task is opened again, open tasks that need it wait again.** Their owners are told when it
  is settled the next time, with the new result. Settled ones stay settled.
- **Changing a task** doesn't touch the ones under it. Its owner is told and
  knows which of them the change reaches.

### Who may do what

| | Owner's chat | Any asker above it, or a person who can write in such a chat | Any other chat that can see it |
| --- | --- | --- | --- |
| Settle | Yes | Drop only | No |
| Hand on or back | Yes | Yes | No |
| Create tasks under it | Yes | The nearest asker | No |
| Change text, needs or place; open again | Only for tasks it asked for | Yes | No |
| Add a note | Yes | Yes | Yes |

**A task gives no rights.** Giving one to a chat needs the same permission as
sending it a message. A task can be seen by whoever can see the asker's chat or the owner's
chat, and by the person who asked, even after both chats are gone. Both chats always see the
task itself, even if neither can open the other's chat. `agentAccess` narrows tasks exactly as
it narrows chats.

What someone can't see is not named. When a chat becomes responsible for a task further down
that it can't see, it is told instead that the nearest task above it that it can see is held
up. It can hand that one to another chat, which starts with everything under it untold. The same
goes for a person who is shown a task.

Two things do show that other tasks exist. Numbers are given per workspace, so a gap says that
somebody else makes tasks. And a task that waits for one the reader can't see says "a task
you can't open", because otherwise it would seem to be free. Asking for a number one can't see
gives the same answer as a number that doesn't exist.

### Whose access and usage

A turn that a task starts runs for whoever wrote what is delivered, like a turn a message
starts:

| What the turn is told | It runs for |
| --- | --- |
| A task to work on | The one who wrote the newest part the owner hasn't been told: the text, the reopening or the handover |
| Results and problems | The one the asker works for: for a top task the person whose turn created it, and otherwise the one its task above was last delivered for |
| Only that it must go on (a continuation) | The one the tasks it names were delivered for. It never names tasks of two |

- The log says which turn wrote that text, reopening or handover, and that turn has the person, the
  limits, and the accounts and connections, as for a message it had sent. They are never read from
  the chat's settings of today.
- **When the person has left the workspace, no turn starts for them.** A task in their words that its
  owner hasn't read yet is taken back from the owner: nobody owns it, so it stands still, and by
  the rule the nearest asker is told. Whoever changes the text or hands the task on stands
  behind it from then on. The same happens when the owner's chat was made private to somebody else
  after the task was given, or can't take the message in for another reason. What it had read
  already stays with it.
- **Results and problems still reach a chat whose person has left**, as child results do today. That
  turn runs as Opengeni and not as the person.
- Whoever hands on a task stands behind its text, as with a message that is forwarded. That is
  safe only because it is refused when they haven't read that text (see "Writes").
- If the turn that wrote it is gone, the new turn runs as Opengeni and not as the person, as
  for a message today.
- If both chats belong to one person, the owner's chat uses its own settings and accounts. If
  they belong to two people, the turn counts on the one who asked. What the owner's own person
  starts in that chat is theirs.

### When a chat is deleted

Chats are deleted as whole trees. What happens to their tasks is part of the same
transaction, and uses the same code as a drop:

- **A top task that the deleted chats asked for, and that no living chat owns,** is dropped as if its
  asker had dropped it. The same goes for one whose asker was deleted earlier and that loses its
  owner now. The open tasks under it go too, also those that living chats own, and those chats are
  told. What others need is kept.
- **A top task that a living chat owns** goes on, and the person who asked is shown the result. If
  that chat hands it back later, nobody is left to have it, so the person is shown the task.
- **A task that a person made without a chat** is never dropped with a chat. If it loses its owner, the
  person is shown it.
- **A task under another** that loses its owner is not dropped, whoever created it, as long as the
  task above it is open. It stands still, so by the rule the nearest living chat is told.
- **A top task goes with everything under it**, and with their logs, once all of it is settled, no
  chat is left on any of it, and no open task needs a part of it. Until then somebody may
  still ask for its results. Tasks that a person made without a chat are kept.
- Deleting an account or a workspace deletes its tasks.

### The engine

A chat keeps going when it has an active goal, or owns an open task that can move
only by its own work.

- **The server makes a goal when a chat would go idle** though it owns a task that it has heard of
  and can work on. That happens in the transaction that marks the chat idle, so it can't be
  forgotten. The parent hears nothing then, as when a chat with a goal pauses between turns.
- **No goal is made** for a chat that waits, has asked a person, waits for an account to be connected,
  that a person has stopped, or that can't go on. What it waits for starts it, or the rule finds who must hear.
- **The goal ends** before its next continuation when the chat owns nothing it can work on, or has
  asked a person. So a chat isn't started just to find out that it still waits. Then the parent hears
  as today. If the chat can work on something later, a new turn tells it, and the goal is made again.
- **Making it again doesn't start the pauses between turns over.** They only do when something
  else has happened in the chat, as for any goal.
- **A task that the final answer settles** gets a goal only if the answer didn't settle it. The
  parent has the answer by then. The goal ends at the next stop, so that the new answer is looked at.
- **A chat with its own goal keeps it.** If tasks remain when that goal ends, the server's goal takes
  over. A goal of its own goes on while its tasks wait, since it may hold other work.
- **Whoever changes the server's goal makes it the chat's own.** Clearing it doesn't help while a task
  is left, since the server makes it again. Pausing it does, and a paused one that is cleared is made
  again as paused.
- **The chat can't call it done** while such a task is open. The refusal says to settle the task,
  or to pause and say why. A pause means that the chat gave up, and whoever asked is told. It
  ends when the tasks are settled, or when a turn brings the chat a task it hadn't heard of. A pause by
  a person stays.
- **Making or ending the goal is no new work.** A parent that has been told of an answer isn't told again.
- Pacing, limits, budgets, pause and failures work as for any goal. A chat they
  stop is a chat that can't go on, and the rule finds the next one.

News is a message from the chat whose words it is, of the kind `agent_message` that chats already send
each other, so waking, limits and a wait that ends work as they do for messages.
A mark in it says that it is news of tasks:

- **It is worked out again when a turn starts,** in the transaction that starts it. A message that still
  says the same is kept. One that doesn't is withdrawn, and what is news now is added. Only then
  is it written down as told, so a message may wait for days without being wrong.
- **If nothing is news any more by then,** no turn starts for it.
- **A chat with unread news gets no more**, if that news can start a turn. The turn that reads it brings
  everything there is by then. When a person's Stop holds it, new work still comes as a message that
  starts the chat. If that work is gone again before the turn starts, results alone don't start one.
- **A chat that lost a task hears it once,** in its first turn that can take it in, whoever that turn runs
  for. It starts no turn. The line holds only the number and who has the task now, not the title, which
  somebody else may have changed. What the chat gave on or dropped itself is no news to it. A run of an
  automation takes in no other messages, so the line waits for a turn that isn't an automation's.
- **What has no room stays news.** A turn reads at most 32,000 characters of it, about 8,000 tokens,
  and at least one task. More tasks to work on come with a turn of their own. A result is cut after 2,000
  characters, and those left out are counted, with the call that reads them.

### The search

Who must hear is not worked out when a chat stops, so the stop never waits for it. One search at a time in each
workspace finds who must hear, a moment later:

- **It asks what was written since the last search.** Every write to a chat already leaves its
  transaction ID, and a write to the tasks does too. A search looks at everything from the first
  transaction that was still open when the last one began, so one that commits late is not missed.
- **It starts only if a task was written, or a chat that isn't running and has to do with tasks.**
  A worker looks about once a second. It then reads the whole workspace, so 1,000 chats that stop
  together cost about as much as one.
- **It rests nineteen times as long as finding out took**, so that this uses at most a twentieth of
  one connection however much happens. For sending the news it rests only as long as that took: each
  piece of news is sent once however often it searches, and a long rest would keep others waiting.
- **What was seen is written down last.** If a search fails or its worker dies, the next one finds the
  same news, 30 seconds after the start of the one that died at the latest. One that is only slow
  still writes its end, also when another has begun meanwhile. Sending can be repeated.
- **Once a minute it looks without being asked**, for what is due only because time has passed. That
  is counted from the last search and also happens when nothing was written. Archiving a chat is found
  only then, since it leaves no transaction ID: that would move the chat in people's lists.

Finding out takes no lock that anything else waits for. Sending locks one chat at a time for a moment,
as any message does.

### After compaction

When the history is replaced, one item is added after the summary: the chat's open tasks,
word for word as it was last told, with its latest note, and one line for what it asked for
under each task or in each call, with how many are done, dropped, standing still and open. It is read
just before the replacement is written, and counted with it, so that it takes room from the
kept messages rather than from the summary. The item's bytes never change afterwards, and the
next compaction writes a new one in its place.

It holds only what the chat has heard. A task it hasn't been told of comes as news, and so does
a text that somebody has changed since: it may be from a person whom the turn doesn't run for.
Until then the item says only that the task was changed.

It has room for about 4,000 tokens. When a chat owns more than fits, the tasks that can move now come
first in full, the rest as titles, and at last a number.

## What agents read

Counted with `o200k_base` for GPT, and with Anthropic's token counter for Claude
Opus 5.6.

| Text | GPT | Claude | When |
| --- | ---: | ---: | --- |
| `task_set` | 461 | 699 | In every request, cached |
| `task_read` | 136 | 218 | In every request, cached |
| `task` on `session_create` | 36 | 62 | In every request, cached |
| **All that is always there** | **633** | **979** | |
| News: a task is yours (example 1) | 93 | 115 | Once per task |
| The same, for its next owner: handover and notes as in example 1 | + 80 | + 103 | Once per new owner |
| News: 1,000 tasks are finished (example 2) | 66 | 96 | Once per group |
| News: something needs the asker early (example 3) | 154 | 209 | At the 1st, 2nd, 4th, 8th… problem |
| After compaction (example 4) | 234 | 306 | Once per compaction |
| Goal (example 5) | 32 | 43 | When the chat stops too early |
| Goal, when its final answer settles the task | 36 | 44 | When the chat stops too early |

News is counted without the line that comes before any message from another chat.
For GPT the count is of the tool written as JSON. For Claude it is what the tool
adds to a request. No system prompt text is added.

**What isn't explained up front, because the agent gets it when it matters:**

- The error says it: `say` is required with done and dropped, a new task needs a title, a task that was
  changed must be read first, what the task still waits for, that its final answer settles it, and that
  `task` on `session_create` goes without `initialMessage`.
- The news says it: what to do with a task that stands still, and where it goes otherwise.

### `task_set`

> Give, change or finish work between chats. A task says what is wanted and has one
> owner, the chat that must finish it. It reaches the owner like a message, so don't
> send both. Use a message for a question or a fact, and a task for work you want a
> result from.
>
> An item without `task` creates one; with it, only the fields you give change.
> Tasks created in one call are a group: you hear once, with the results, when all
> are settled, and earlier if some are dropped or stand still. End your turn
> meanwhile; don't ask how it goes.
>
> Close a task you own with state done and the result in `say`, or dropped and why.
> That reaches whoever asked. If a result isn't good enough, open the same task
> again and say what is missing.

Every field that takes a task's number takes both `120` and `#120`, as the news writes it.

- `needs` is the whole list: what is left out is no longer needed.
- `say` is the result, the reason, what is missing, or the words of a handover. Otherwise it is a note.
- A key names a task only in the chat that gave it, and can't be only a number.
- An item whose key the chat has used before changes nothing. The answer says so and gives that
  task's number.
- State open with `say` on a task that is open is a note when its owner sends it. Whoever asked is
  told to change the text instead, because the owner doesn't hear of a note.

A refusal says what to do next, and nothing in the call is changed. A chat that may not make a change
is told which chat to send a message, if it may see that one: a note would reach nobody. All of
them are in one list, in `packages/db/src/agent-tasks/call-text.ts`.

The schema, exactly as sent, together with `task_read`:

```json
{
  "task_set": {
    "type": "object",
    "properties": {
      "tasks": {
        "type": "array",
        "minItems": 1,
        "maxItems": 1000,
        "items": {
          "type": "object",
          "properties": {
            "task": {
              "type": "string",
              "description": "Number of an existing task."
            },
            "key": {
              "type": "string",
              "maxLength": 200,
              "description": "Your own name for it, such as a URL. If you already have a task with this key, you get that one."
            },
            "title": {
              "type": "string",
              "maxLength": 200
            },
            "text": {
              "type": "string",
              "maxLength": 16000,
              "description": "What is wanted and how to know it is done."
            },
            "to": {
              "type": "string",
              "description": "Owner: session ID, \"me\" (default for a new task) or \"back\" to whoever asked."
            },
            "under": {
              "type": "string",
              "description": "Task this is part of. Default: the one you own, if just one."
            },
            "needs": {
              "type": "array",
              "items": {
                "type": "string"
              },
              "maxItems": 50,
              "description": "Tasks that must be settled first, by number or key."
            },
            "state": {
              "type": "string",
              "enum": [
                "open",
                "done",
                "dropped"
              ]
            },
            "say": {
              "type": "string",
              "maxLength": 16000,
              "description": "Result, reason or note. After compaction you get your latest back."
            }
          },
          "additionalProperties": false
        }
      }
    },
    "required": [
      "tasks"
    ],
    "additionalProperties": false
  },
  "task_read": {
    "type": "object",
    "properties": {
      "task": {
        "type": "string",
        "description": "Number or key."
      },
      "under": {
        "type": "string",
        "description": "All tasks below this one."
      },
      "find": {
        "type": "string",
        "description": "Words in the title or text of any task you can see."
      },
      "settled": {
        "type": "boolean",
        "description": "Include settled ones."
      },
      "cursor": {
        "type": "string"
      }
    },
    "additionalProperties": false
  }
}
```

### `task_read`

> You are told when something needs you, so read only what you lack. Default: open
> tasks you own or asked for, one line each. `task` gives one in full with its notes.

An answer holds at most 100 lines and about 8,000 tokens, and says how to go on with `cursor`. A task
that needs or is part of one the reader can't see says "a task you can't open".

### `task` on `session_create`

```json
{
  "task": {
    "type": "string",
    "description": "Existing task for this worker to own, instead of initialMessage. Otherwise initialMessage becomes its task. Its final answer settles it."
  }
}
```

### Example 1: a task is given

```text
#128 is yours. Asked for by #120 (chat 3f0a7c51-0d2b-4e86-a1f4-8c95e27b6d30).
Review the parser change
Review pull request 4821 at commit 9f2c1ab. Look first for input that makes it loop. Done when you have said whether it can be merged, with each fault and where it is.
```

If it had another owner before, the notes follow, and what was said when it was handed on:

```text
Handed on: "Out of model capacity, so please take over."
Note from chat 90b4d7e2-51c6-4f3a-8e07-b2a9c61f5d84: "The parser loops on an empty header. The rest isn't read yet."
2 more notes. Read them with task_read {"task":"128"}.
```

### Example 2: a group is finished

What was dropped comes first. Results follow while there is room, and the last line says how to
read the rest. One of the 435 is shown here.

```text
The 1,000 tasks under #120 are settled: 998 done, 2 dropped.
#871 done: Convert the 2022 archive. "All 212 files converted, checksums in out/SUMS."
563 more didn't fit. Read them with task_read {"under":"120","settled":true}.
```

### Example 3: something needs the asker early

```text
2 of the tasks under #2400 need you. Of 1,000, 22 are settled.
#2407 dropped: Convert the 1998 archive. "The new format has no field for the old checksum, so every file would lose it."
#2411 stands still: Convert the 2002 archive. Its owner (chat 90b4d7e2-51c6-4f3a-8e07-b2a9c61f5d84) has no model capacity. Latest note: "Half converted, saved in out/2002.partial".
Give #2411 to another chat, drop it, or call wait_for_input to let it wait. Otherwise it goes to whoever asked for #2400.
```

### Example 4: after compaction

```text
[Your tasks as of Monday 2027-01-04 15:10 UTC]
You own:
#120 Convert all archives. Asked for by the person.
Convert every archive in in/ to the new format, one file each in out/. Done when every file has a checksum in out/SUMS.
Your latest note: "Handed over all 1,000. The checksum script is ready in tools/sums."
#131 Fix the date bug. Asked for by chat 7e52a9f0-3c8d-4b71-95e6-0a1d4c7f2b38. Waits for #128.
Dates before 1970 come out one day early. Done when a test covers it and the change is merged.
You asked for:
1,000 tasks under #120: 411 done, 1 dropped, 1 stands still, 587 open.
#128 Review the parser change. Open, owner chat 5d1e8c02-6a47-4b19-9c3e-2f7a80b4d615.
```

A title is there only if this chat wrote it last, since it may not have heard of another. New
tasks that are part of none are counted by the call they came in: "3 tasks given together, the
first #12 (Check the parser): 1 done, 2 open."

### Example 5: the chat stopped, but still owns work

This is the text of the goal the server makes:

```text
Finish the work in the tasks you own, then settle each with task_set: done with the result, or dropped with the reason. task_read lists them.
```

For a task that its final answer settles:

```text
Finish the work you were started for and give the result in your final answer, which settles your task. If it can't be done, drop it with task_set and the reason.
```

## Hard cases, step by step

**1,000 subtasks where three fail.** A lead owns #120 and creates 1,000 tasks under
it in one call, 50 for each of twenty chats. Each chat gets its 50 in one message. 997 are
done and two dropped. One owner runs out of capacity for six days. The lead hears of the
first problem at once and of the second at once, as in example 3, and can correct the
instructions if they are to blame. The third is told within an hour. The lead gives #871 to
another chat. When that one is done, the lead gets example 2. That is four wakes.

**Two chats take the same task.** Both write under the same lock, so one comes first.
The other is told who has it, in the answer to its own call. A key prevents a second
task only within one chat. If two chats ask for the same thing, there are two tasks.

**An owner dies halfway.** Its chat fails, and nothing will retry it. The
asker is told, with the last note: "Half converted, saved in out/2022.partial".
It gives the task to another chat, which gets the text and the notes of its owners and askers. The epoch
has risen. If the first chat comes back and says done, it is refused and told who
has the task.

**A worker says it couldn't.** It was started on #871 and finds that the archive is
encrypted. It drops the task with that reason and ends its turn. The lead is told as of any problem,
early, and what needs #871 is told that it was dropped. If the worker only says so in its
final answer, the task counts as done, as with any wrong "done".

**The lead is told, and then waits for something else.** It was told that #871 stands still
and ended its turn without doing anything. Now whoever asked the lead is responsible. That the lead
starts again for another reason and waits for a build doesn't change that.

**It dies again.** The asker gave the task back to the same chat, and that chat fails once
more. This is another failure and so another standstill, and the asker is told again.

**An owner waits six days for capacity.** The same news.
The asker may let it wait with `wait_for_input`, move the chat to another
model, or give the task away. When its wait is over and the task still stands still, it is
told again. If it does nothing, whoever asked the asker is told, and in the
end the task is shown to the person. When the owner returns, it goes on, or finds in its
first turn that the task has moved.

**Both the owner and its asker stop.** One shortage often stops a whole tree. The nearest
chat above that can go on is told. If there is none, the person sees the task. When the asker
comes back before anyone has acted, it is the nearest again, and is told.

**What is wanted changes while five chats work on it.** The five own #131 to #135
under #130. The lead changes the text of the ones it affects in one call. An idle owner hears
at once, a running one when its turn ends. One that says done first is refused, so no result
for the old wording counts. If a chat must stop at once, the lead steers it as today.

**A task waits for a person.** The owner posts a decision card or asks a
question, and does its other tasks meanwhile. The task shows "waits for a person"
with that name. The answer wakes the owner, not the asker.

**A chat with four tasks is compacted.** Its summary may say anything. The four
tasks come after it, word for word, with the latest notes and what each waits
for. No call is needed.

**Two chat trees, two people with different access.** Kari's agent gives a task to
Ola's agent. That needs the same permission as a message, and like a message it starts a
turn that runs for Kari: with her access, her turn's limits, and counted on her. What Ola
himself starts in that chat stays his. If Ola's agent has news from both, it gets two turns.
Both see the task, its notes and its result. Neither sees the other's chat. If Kari gives a
task from a chat only she can see, its text becomes visible to those who can see Ola's chat,
just as with a message.

**An agent says done when it isn't.** The asker opens the task again and says what
is missing. The same chat goes on with its history. Open tasks that needed it wait until the
new result. If nobody looks, Opengeni can't know, which is why a check that
matters is its own task and the next step needs it.

**The instructions are wrong for all 1,000.** The first chat drops its task and says why.
The lead is woken after that one, and changes the text of the rest or drops them. If the
lead does nothing, it hears again at the 2nd, 4th, 8th and so on.

**An owner is replaced on purpose.** The new chat gets #120. Everything under it
now answers to the new chat, and the old one gets a line in its next turn. The new chat is
told of every problem under #120 at once, and of the results in each finished group, also what
the old one had read. Nobody else is told, because nothing changed for them.

**The parent has no owner.** #120 lost its owner when that chat was deleted, and a task under
it stands still. #120 waits, so it doesn't stand still itself. The chat that asked for #120 is
the nearest on the way up, and is told of the task below.

## Turning it on and off

- `agentTasksEnabled` in the workspace settings, off by default, like
  `decisionCardsEnabled`.
- **The workspace alone decides.** Where it is on, every chat that has goals has both tools,
  chats started by another chat too. There is no capability of their own: an agent without
  `goals` doesn't have them, since the owner of a task is kept going on it by a goal. No stored
  or default selection of tools holds them, so none has to change when tasks are turned on or
  off. The deployment's list of allowed tools still applies.
- **For some chats first.** `agentTasksChats` lists top-level chats. With a list, only they and
  every chat under them have the tools and get tasks by themselves. Without one, or with null,
  every chat does. An empty list is no chat.
- **A chat without the tools can't be given a task**, because it couldn't finish it. That holds
  for one outside the list and for one without `goals`, also when a task would go `back` to it.
  `task_set` says so, and to send it a message instead. The task a chat is started for is the
  exception, since its final answer settles that without any tool.
- **A chat that loses the tools** while it owns tasks, because it left the list or its `goals`
  were turned off, hands them back at its next turn. Nobody owns them then, so they stand still
  and the nearest asker is told, by the one rule. The task its final answer settles stays. This
  goes by what the chat is set up with, so a turn where the tools are missing because something
  is down costs it nothing, and neither do settings that this release can't read. The price is that
  the asker hears at that turn and not at once, and a chat that waits for other tasks may keep its
  own until it runs again.
- **A limit on a chat holds for tasks too.** One without `session_queue_message`, such as a worker
  with `subagents: false`, can only give tasks to itself, or `back` to whoever asked.
- **Off means unchanged.** No tool, no parameter on `session_create`, no text, no
  event and no route. Tests hold that the tool list, every tool's schema and a chat's requests
  are the same as without the two tools, and that nothing is searched or sent.
- Products that embed Opengeni see nothing until they turn it on for a workspace.
  Their users' chats stay apart through `agentAccess`.
- **Turning it on doesn't change requests already sent.** New chats have the tools
  from their first request. A running chat finds them through tool search until the
  first turn after its next compaction, when they join its request. If the compaction came in
  the middle of a turn, that is the one after. Where a deployment has no tool search, every tool
  is in the request, so there they are added at once, after the others. `session_create` keeps the
  text it had in a running chat until then too, since its new parameters only allow more.
- **Turning it off** keeps the records readable for people and wakes nobody any
  more. Chats that owned tasks are told once, with the list, so nothing disappears
  quietly. A running chat that had `task` on `session_create` gets the older, narrower tool back,
  so its cached start is lost once.
- It can be turned on only when every worker has the version that writes down what was told. An
  older one would start the turn without that, and the chat would be told again.

## For people

One page: tasks that stand still first, then those with their owners, then settled. Each
line has the number, title, owner's chat, when the owner last wrote and what it waits for. A
filter shows the ones that wait for me, worked out from my open cards and questions. A
person can open
the chat, change the text, hand it on, drop it or open it again, under the same
rules as an asker. They can also make a task themselves, without a chat, and are then its
asker. The same reads and writes are in the API and SDK, so an app can
be built on them. `task.done`, `task.dropped` and `task.stands_still` join the event
types automations can listen to. An outside tracker stays the place for what the
company has decided to do, and tasks are how agents carry it out.

## Testing without models

The rules are pure functions over records, so a program can play the chats:

- random graphs of up to 10,000 tasks, with groups, needs across branches, and up to
  800 chats, some of which ask without owning anything;
- chats that stop, stop again, come back, never come back, are deleted, wait for a person or
  for something outside, hand tasks on or back, answer twice, and answer after the task was handed on or
  opened again;
- chats that are cut off right after they were told something, and chats that are told
  something and do nothing, or wait for something else;
- the database version with real transactions running at once, and wakes thrown away
  at random.

**The checker is written without the rules' code.** After every step it finds each open task
that stands still from the bare facts, works out who is responsible with its own record of
who has been told what, and compares. It fails if the chat responsible can't hear of the task, if
another chat is told, or if nobody is left and the person doesn't see it.

The player checks, by its own count:

1. every task is settled in the end;
2. no task was settled by a chat that didn't have it, or didn't know its present state;
3. every result was read by the present asker before it finished its own task;
4. no result or handover was told twice in turns that weren't cut off, and nothing before it was due;
5. no result waited more than an hour for a task that stands still, and the person sees those that no
   chat can be told;
6. wakes stay within the limit above. Continuations are counted beside them.

A test only counts if it can fail, so each rule is also broken on purpose.

**Result in memory.** 5,000 random graphs of 40 tasks and 40 of 200, with almost 90,000 standstills
in all: every task ended, and no step broke the rule. The same goes for nine graphs of 10,000 tasks,
with up to 2,700 standstills each. Thirty mistakes planted on purpose were all caught:

- about standing still: a second stop taken for the first, a turn that was cut off counted as
  told, a chat that was told and did nothing keeping the task, a wait for something else that
  takes a task back, a question to a person that passes the task up, nobody told when a wait is over,
  a task without an owner passed over in silence, a chat taken to have given up a task it hasn't
  heard of, a new owner taken to know what the earlier one had heard, two chats told at
  once, and the person at the end left out;
- about when: problems waiting for the group, every problem waking, every result waking, results
  waiting for what stands still in the group or outside it, a result lost with the chat that asked, a
  person shown what a deleted chat had read, a chat told what it did itself;
- about settling: an answer accepted from an earlier owner, for an old text, from before the
  task was opened again, or built on a need that was settled anew; a task finished with
  unread results, or while it waits; words handed on unread; a chat's own change that hides a
  reopening from it;
- about links and deletion: circles allowed, a drop that forgets what a kept task needs, and a
  deleted chat that takes others' tasks with it.

**Result in PostgreSQL.** The player writes down each step and the state it expects, and the same
steps are taken in the database as the app's own role. The stored counts, the news, what is left to
a person and what each chat had read are then the same, in 100 graphs of 30 tasks, 15 of 100, 3 of
400 and one each of 1,000, 3,000 and 10,000. They were compared after every step in the small graphs
and after every 500th in the largest. Eleven mistakes planted in the database are caught too. Writes
at the same time, also while chats are deleted, neither lock each other out nor leave a wrong count.

An earlier version had a list of cases for when to tell someone. The same checker fails on
it: a second stop, an asker that was cut off, a task under one that nobody owns, and a chat
that was told and did nothing were each lost. That is why there is one rule now.

**Real chats and turns** are tested as well, with real messages: who hears what and for whom that turn
runs, a turn that is cut off, a wait, a worker that drops its task, a parent that isn't the asker, an
answer while a decision card is open, the goal for owners, a person who has left the workspace, and
today's notice to a parent together with the news. The same steps in a workspace that never had tasks,
and in one that turned them off with tasks left behind, leave the same events, messages and turns. What
a person is shown at the end is tested with the page (step 4).

## Speed

One chat that stops may own tasks in a graph of thousands, so this was measured before the
rest is built. Reading all open tasks and working everything out in the program took 93 ms (p95) at
10,000 open tasks. That is why the two counts are stored, and nothing is written on any task after a stop.

The table is from a narrower search that read only what one stop can change. It was left out again:
when many chats stop together, one search of everything costs no more than reading each stop's part,
and it can't miss a chat that stops because one above it is paused.

Measured in the program and PostgreSQL together, as the app's own role, on a busy shared machine.
Each chat had 20 finished turns with their events, and a goal. One in five tasks was already done, and
40 chats were stopped one by one. **One chat stops: who hears of it?** Middle value / p95 in ms, by
the number of tasks:

| Tasks                                           | Chats already stopped | 100     | 1,000   | 10,000    |
| ----------------------------------------------- | --------------------- | ------- | ------- | --------- |
| Groups of 12, a third of the tasks need another | none                  | 6 / 7   | 7 / 11  | 8 / 11    |
|                                                 | 5%                    | 9 / 16  | 14 / 20 | 19 / 37   |
|                                                 | 90%                   | 7 / 9   | 19 / 24 | 274 / 308 |
| All wait for one                                | none                  | 2 / 12  | 2 / 2   | 2 / 3     |
|                                                 | 5%                    | 2 / 5   | 2 / 2   | 2 / 2     |
|                                                 | 90%                   | 2 / 3   | 2 / 4   | 2 / 4     |
| All under one task, each in a group of its own  | none                  | 6 / 9   | 7 / 11  | 12 / 19   |
|                                                 | 5%                    | 9 / 12  | 6 / 9   | 6 / 31    |
|                                                 | 90%                   | 10 / 12 | 27 / 52 | 215 / 251 |
| Each under the one before, down to the last     | none                  | 4 / 10  | 11 / 15 | 82 / 98   |
|                                                 | 5%                    | 9 / 15  | 10 / 13 | 75 / 92   |
|                                                 | 90%                   | 9 / 12  | 24 / 67 | 146 / 160 |

**The target was under 50 ms (p95) at 10,000 tasks. It holds for an ordinary stop, but not in two
cases:**

- **The news goes to a chat above thousands of tasks that wasn't responsible for them before,**
  because the lead of them all has stopped too or has already been told. All that is under that lead
  is then read once more, since it is told together. This is the normal case when nine in ten chats
  have stopped: up to 308 ms. With 5% stopped it depends on whether the lead is among them. Then a
  stop took 125 ms at the middle and 211 ms at p95.
- **A chain of 10,000 tasks, each under the one before:** up to 98 ms, and 160 ms when nine in ten chats
  have stopped as well. At 1,000 deep it is 15 ms, and 67 ms with nine in ten stopped.

With three times the load on the machine, an ordinary stop took up to 65 ms and the slowest case 1.2 s.

Other times at 10,000 tasks, as p95:

- a turn starts in a chat that asked for all of them: up to 332 ms; an ordinary chat: under 40 ms,
  except in the deep chain;
- a search of the whole workspace: 74 to 452 ms;
- a task is settled: under 25 ms.

### 1,000 chats stop within 10 seconds

The limits were written down before the first run: at most 10 s of database time for all searches
together, everyone told within 60 s and after a single stop within 2 s, no other query waiting on a
lock of a search, and other queries' p95 at most twice that of the same stops without searches.

Real turns end in 1,250 chats with 20 finished turns each. Three in five of the stops are failures, one is an answer
and one ends without an answer. The search runs in a process of its own and looks once a second. The
chats that are told start their turns meanwhile. The machine was shared and busy, so the same run
differs a good deal from time to time.

| Open tasks | 1,000 (2 runs) | 10,000 (3 runs) |
| --- | --- | --- |
| Searches | 3 and 4 | 2 each time |
| PostgreSQL works for them, sending included | 1.4 and 1.1 s | 5.3, 5.8 and 6.0 s |
| Their transactions are open, waits for the program included | 2.5 and 1.7 s | 9.5, 9.5 and 11.8 s |
| Chats sent to, once per search | 92 and 115 | 444, 501 and 453 |
| Longest from a stop until who must hear has been sent it | 6.4 and 4.7 s | 20.8, 19.8 and 24.1 s |
| Other queries, p95, without searches | 21 and 12 ms | 29, 7 and 28 ms |
| Other queries, p95, with searches | 11 and 7 ms | 14, 18 and 11 ms |

- **Finding out is the small part.** Nearly all the time goes to sending, about 12 ms of PostgreSQL's
  work for each chat, mostly the same reads and writes as for any message.
- **The limit for other queries was exceeded in one pair of five,** 18 against 7 ms. The runs without
  searches differ more than that among themselves.
- **Other transactions did wait for ours at commit,** 33 ms at most when that was timed. It is the lock PostgreSQL
  itself takes when a transaction sends a notice with `NOTIFY`. Everything that starts a chat sends one, and
  the same waits show up without searches. Now and then something waited for a chat that was just
  being sent a message.
- **One stop at a time, 20 s apart, at 10,000 tasks:** nine of ten were found and sent within 1.8 s. The tenth took
  5.3 s, more than the 2 s in the limits: a stop that comes while a search rests waits for the rest to end.
  The rest is 19 times what finding out took: about 9 s at the slowest measured, and longer if the database is
  slower than that. **So the limit was changed after the measurement** to nine of ten within 2 s at 10,000 tasks.
  A shorter rest would let the searches take more of the database that everyone shares, just when it is
  slow. With 1,000 tasks every stop that concerned a task was sent within 2 s.

**With tasks off, nothing runs** except one lookup when a chat is deleted: 0.2 ms, the same as
an empty query.
## The bar, written before anything is measured

Tasks are turned on for real chats only if the staged work shows a clear gain, and kept only if real
work then meets every bar.

### Staged work

Exactly ten fixed pieces of work are done with tasks and without, in throwaway chats on one fixed
model, from the same files and the same first message. They include an owner that is stopped
halfway, a compaction, a changed request and a "done" that is wrong, and also ordinary pieces such as one small fix given to one
worker. The pieces and their hidden checks are written down before the first of the 60 runs below, and none
is swapped afterwards. This is where the two ways meet
the same conditions, which real work never gives. Each piece has checks of its result that the chats
don't see. A run passes when all its checks do, no work is lost, and none is done twice by two owners.

**A pilot comes first:** a job split among three workers, and an owner that is stopped halfway,
each run twice with tasks and twice without. It shows the price and how much two equal runs differ.
If tasks neither cost less in those eight runs nor pass one that fails without them, the comparison
stops there. The eight runs are left out of the result, since they are seen first.

**Then each piece is run three times each way,** in mixed order. With ten pieces that is 30 runs each way.

Both of these must hold before a real chat gets tasks:

1. **Tasks work.** Every piece passes in at least two of its three runs with tasks, and none fails because
   of a fault in tasks. Such a fault is corrected, and all the runs of that piece are done again, both ways.
   The result says how many corrections were made, and that the other pieces ran before them.
2. **There is a clear gain,** in one of two ways:
   - **Better:** at least 5 more of the 30 runs pass with tasks than without. If both ways fail equally often,
     one run in ten, luck gives that in 3% of comparisons, and in 7% at two in ten.
   - **Cheaper:** the total cost is at least 15% lower, and lower in at least 8 of the 10 pieces. No more than
     2 fewer runs pass with tasks than without.

The cost of a run is that of every chat in it, at list price, with the tools' texts in it. The cost per
passing run is shown beside the total, since a run that fails early is cheap.

### Real work

One top-level chat and everything under it works with tasks for five working days. It is compared
with its own previous 14 days, by the same script and the same rules. During the five days an outside
tracker gets the issue and the closing comment, and the coordination goes in tasks. Otherwise both
are paid for. The chat is chosen before its cost in the 14 days is read.

**Chats that go without tasks in the same days** are measured in the same way. They are every other
top-level chat with at least 10 chats that had a turn in the 14 days before, and that starts or
messages a worker in the five days. The list is written down before any cost is read. **A change counts only
as far as it goes beyond the median change of these chats,** so that one that has nothing to do with
tasks isn't taken for a gain. Each is also shown by itself.

**A contact** is everything one chat gives another in one call, message, steer or result. Ten tasks to the
same chat in one call are one contact, and so are ten results in one piece of news. A changed text, a
task opened again and a task given back are contacts like the message they replace. A note isn't
one, but what it costs is counted.

**A finished handover** is that one chat turns to another and later hears back from it. To start a chat is
to turn to it. The handover ends with the last answer before the first chat turns to the other again.
Between a chat and one it started, the asker is the one that started it. Between others, it is the one
that wrote first. It is worked out from who gave what to whom and when, never from the text. Each
handover is followed for two days in both periods, and the last two days of the five are followed after they end.

Its weak point: two handovers in a row between the same chats may be one piece of work that goes
on. The records can't tell, and the error is the same in both periods only if tasks don't change
how often chats turn to each other again. So contacts per handover are shown beside it.

**Coordination tokens** are

- messages, child results and task news that reach a chat, and the item after compaction,
- calls that read chats or use the tracker, and `task_set` and `task_read`, with their answers,
- and every token of a turn that no person started and that used only tools for chats, goals, tasks and
  the tracker, whatever started it.

Each token counts once, also when a message starts such a turn.

They are shown with and without the tracker, since using it less saves by itself. The saving is always
shown as a share of all cost too, since a large part of a small number is still small.

**The tools' texts are counted too.** They are in every request. Their price, with caching, in
dollars at list price, is taken from the saving before it is judged. One variant leaves
the tools behind tool search in chats that have no tasks, and is compared with the other.

| Keep it only if all hold | Bar |
| --- | --- |
| Work lost, or done twice by two owners | None |
| Time from a failure until the work goes on | None over 60 minutes, and the median at most 10 minutes longer than before |
| Coordination tokens per finished handover | At least 25% lower, and the 95% interval entirely below zero |
| Total cost per finished handover, with the tools' texts | Lower |
| Wakes per finished handover | At least 15% fewer |
| Reads of a chat's own orders and history per compaction | At least 50% fewer |
| Finished handovers sent back because something was wrong | At most half as many again as before |
| Median time from the first contact to the last answer | Not more than 10% longer |

- **The 95% interval** is drawn over days, not over single handovers, since those in one group of chats
  depend on each other.
- **Total cost per day** is shown beside the cost per handover.
- **Lost work** is found by reading, at the end, every handover without an answer after two days and every
  open task that stands still, and every dropped task, those dropped with the task above them too. Most
  handovers without an answer need none.
- **Work done twice** is found by reading both chats wherever work changed owner after it had begun, and in the
  sample below.
- **Sent back** is judged by reading 100 finished handovers from each period, drawn at random. The questions
  are written down first, and the same chat judges both periods. The limit is wide because the sample is
  small: if one in five is sent back today and nothing changes, it fails by luck in 8% of cases, and a
  doubling still passes in 11%.
- **The time from a failure** runs from when a chat with unanswered work fails until its next tool call, or until
  another chat takes over the work. That another chat writes to it isn't enough. Failures are few, so each is
  read. This bar only guards against tasks making things worse.
- **Chats without capacity** are shown separately, against the 14 days before, without a bar, since tasks can't
  give capacity. Each that lasts over 60 minutes is read, to see whether the chats that waited for it were told.
- **A chat that a person or another chat stopped** isn't counted, since somebody decided it. That its work
  isn't lost is covered by the first bar.
- **In the chats without tasks only numbers are read.** So the bars that need reading compare with the same
  chats' previous 14 days alone.

**Also reported, without a bar:** how large a share of all handovers became tasks, how long changes waited for a
running owner, and how long finished results lay unread while the asker was idle, waiting for the rest of the group. If
that is often hours, a call gets a field that asks for each result by itself.

The bar for wakes is low on purpose: only a small part of today's messages can go
away. If one line fails, fix that one thing and run once more. If it fails again, or
two fail, remove it.

**Weak point:** real work before and after differs in more than tasks, and the staged pieces are
few. If the two disagree, we say so and don't pick the better one.

## Left out on purpose

| Left out | Why |
| --- | --- |
| Expiring claims and heartbeats | Agents rightly wait for days. Known facts say when an owner can't go on, and silence doesn't. |
| A state for accepted, in review or blocked | Each needs someone to set it. "Blocked" is worked out, and a review is a task. |
| A person as owner | A person answers cards. A second list for people would compete with them. The page has a filter for what waits for me. |
| Priority, due dates, labels, estimates | Agents would have to keep them up to date, and nothing here would use them. The number gives the order. |
| Waiting for outside things such as CI | `wait_for_input` and event triggers do that. A trigger that settles a task may come later. |
| Repeating tasks | Schedules do that. |
| Tasks that are free for whoever takes them | They would need a rule of their own: a pool nobody has claimed yet stands still at once, so somebody must decide when a taker counts as "still working through it". Without them the lead names an owner for each task, uneven loads don't level out by themselves, and when an owner stops, the rest of its tasks must be given to others. If the staged work shows that this costs more than the rule, it comes in a later version. |
| Changes into a running turn | It needs its own rule for the same person and the same limits. We measure how long changes wait for a running owner first. |
| One key for the same thing from two chats | Then one chat's task would hang on another's, with that chat's access. A chat that wants to know whether something is under way can look with `find`. |
| Choosing the best chat for a task | Agents know better than a rule. |
| Tasks across workspaces | Access is per workspace. |
| Making goals into tasks | See design B. Decide after the comparison. |

## What others do, and what we took from it

- **[Claude Code agent teams](https://code.claude.com/docs/en/agent-teams)** share a
  list with claims and dependencies. The documentation says teammates sometimes don't
  mark tasks as finished, which holds up the ones that depend on them. A user reports
  that [the lead lost the whole team after compaction](https://github.com/anthropics/claude-code/issues/23620).
  Another found the task tools [gone without a word on newer models](https://github.com/anthropics/claude-code/issues/75577).
  Taken: an owner that goes quiet is started again by the engine, and tasks come back
  after compaction. A chat that can't take tasks says so when one is given to it.
- **[Beads](https://github.com/gastownhall/beads)** keeps a dependency graph beside the
  code, with a command for what is ready. Agents have to ask for it. Copies on
  [several machines ended up impossible to merge](https://github.com/gastownhall/beads/issues/4259),
  and a shared port could [show one project another's tasks](https://github.com/gastownhall/beads/issues/2372).
  Taken: "ready" as something worked out. One database with the chats' own access.
- **[A2A](https://a2a-protocol.org)** makes an ended task final, and follow-up is a new
  task in the same context. That suits agents that don't know each other. Ours do the
  same review several times, so we open the task again.
- **[Linear for agents](https://linear.app/developers/agent-interaction)** works out a
  session's state from what the agent does. Taken: derive, don't ask.
- **[Vercel Board](https://github.com/vercel/board)** makes a task a thread with a claim
  that expires. Users ask for
  [a way to see whether anyone will take a task](https://github.com/vercel/board/issues/795)
  and [a state before ready](https://github.com/vercel/board/issues/1059). Taken: a
  task that nobody has goes to whoever asked for it. Creating a whole
  plan is one transaction, so nothing can be taken before the plan is complete.

## Building it

1. Tables, rules, and the program that plays the chats, also against PostgreSQL, with
   the speed at 10,000 tasks. No tool, no wake.
2. The engine and news, behind the setting, with the test that off is unchanged.
3. The two tools, the task `session_create` makes, its `task` field, and the item after
   compaction.
4. The page for people, API, SDK and events.
5. The comparison.

## Decided, and what would change it

1. **The owner's word settles it.** If agents often say done too early and nobody looks, the
   next task would have to wait until the asker has read the result.
2. **A group is one call.** An agent that hands out four unrelated jobs in one call hears of
   the results only when the last is settled, though of problems early. The measured
   waiting time decides whether a field is needed.
3. **No person as owner.** If people miss tasks that wait for them in spite of the cards and
   the filter, this is looked at again.
4. **One rule for what stands still.** A case it gets wrong changes the rule. It doesn't get an
   exception beside it.
5. **Every task has a named owner from the start.** See "Left out on purpose".
