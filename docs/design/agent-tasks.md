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
| Child result | **Stays, and settles the task the child was started with.** For a child started on a task that already existed, the task's result is the news, and the child's last answer doesn't wake the parent a second time. |
| `wait_for_input` | **Stays** for everything outside Opengeni. A chat that waits only for tasks just ends its turn. |
| Queued message | **Stays** for questions and talk. Tasks replace the ones that hand over work, give a result or change what is wanted. |
| Steer | **Stays** for "stop what you are doing now". A changed, dropped or handed-on task reaches a running owner between two steps, without ending its turn. |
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
| Work nobody has taken yet | Yes | Yes | No |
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

Four tables in one migration, all under workspace row-level security.

**`tasks`**

| Column | Meaning |
| --- | --- |
| `id`, `workspace_id`, `number` | The number is per workspace, given from one counter row |
| `key` | Optional. Unique within the caller's scope, so the same key is the same task |
| `title`, `text`, `text_revision` | What is wanted. The revision rises when the text changes |
| `state` | `open`, `done`, `dropped` |
| `settled_revision` | Rises each time the task is settled or opened again |
| `owner_session_id`, `owner_epoch` | One owner or none. The epoch rises with every change of owner |
| `owner_told_epoch`, `owner_told_text_revision` | What the owner was last told |
| `asker_told` | What the asker was last told about this task: which result, stop or free state, and which owner of the task above it was told |
| `blockers` | How many open tasks are in its way: those it needs and those under it |
| `settled_by_answer` | The task was made by `session_create`, and the child's final answer settles it |
| `group_id` | The call that created it |

**`task_groups`**: `id`, `under_task_id` (the task they are all part of),
`asked_by_session_id`, `asked_by_subject_id` (the chat that asked, and the person
its turn ran for), `scope_subject_id`, and `problems_told` with the asker's owner epoch.

**`task_needs`** (`task_id`, `needs_task_id`): this one can start when that one
is settled, which means done or dropped.

**`task_log`**: created, given, taken, changed, note, done, dropped, opened
again. Only added to. It holds who did it and in which turn, and the text of
notes and results. For a handover or a drop it also holds whether the earlier
owner has been told.

**A group is the tasks created in one call under the same task.** So every group
has exactly one asker, and groups form a tree. A task moved to another place
becomes a group of its own.

**Who asked is a task, not a chat, whenever there is one.** For a task under
#120 the asker is whoever owns #120 now. When #120 gets a new owner, everything
below follows without a word to anyone.

**What has been told counts for one asker.** A new owner of #120 has heard nothing, so
it gets all results and problems under #120 again, also those the earlier owner has read.
The same goes for a task that is moved to another place.

**`blockers` is the only thing stored that could be worked out.** It changes in the
same transaction as the task that is settled, opened again, created or linked. It
makes "can this start?" an index lookup, and the test program compares it with the
links after every step.

### Writes

- A call is one transaction: all items or none.
- Every write that could be repeated is safe to repeat. The operation's identity
  is made from the turn and the tool call, so agents don't send one.
- Taking is one update with `owner is null and state = 'open'` in its condition.
  `"next"` uses `for update skip locked` in order of number, and is refused without
  `under`, so no chat takes a stranger's task by accident.
- A settle carries the owner and epoch the caller had. If the task has been
  handed on, it is refused, and the answer says who has it.
- A settle is also refused if the text has changed since the owner was last told.
  The answer holds the new text.
- **Done is refused while the owner has unread results under it.** The answer holds
  them. Without this rule, an owner that is already running can close its task
  without having seen what came in a moment before. The trial found this.
- `done` and `dropped` without `say` are refused, so there is always a result or a
  reason.
- A task created without `under` by a chat that owns several gets no parent, and the
  answer says so and names the ones it could belong to.
- A new link between existing tasks takes a workspace lock and is refused if it
  makes a circle, counting both "part of" and "needs". Links among new tasks in
  one call are checked the same way without the lock.

## Rules

### What Opengeni works out

These are read from the records and the chats. Only the count of what is in a task's
way is stored, so none of them can be out of date.

| Shown as | When |
| --- | --- |
| Free | Open, nobody owns it, and nothing it needs is open |
| Waits for #n | Something it needs, or something under it, is open |
| With its owner | Nothing is in its way, and the owner's chat can go on. Shown with when the owner last wrote on it, since the chat may be busy with something else |
| Waits for a person | The owner's chat waits for an answer or an approval |
| Stopped | The owner's chat can't go on by itself |
| Nothing moves | Everything it waits for stands still |

**A chat can't go on** when it is archived, cancelled, deleted or paused, when
its last turn failed and nothing will retry it, when a limit or its budget
stopped it, or when it waits for model capacity long enough for today's
`child_waiting_capacity` notice. These are known facts. Silence is not one, and
no timer ever takes a task from its owner.

**A group moves** while something will happen in it without the asker. That is when:

- a task in it has nothing in its way, and its owner can go on;
- or an open task in it waits for a task in another group that moves;
- or the owner of a task in it is about to be told about the tasks under it;
- or it has free tasks, and a chat that took one of its tasks is still in a turn.

This is followed from group to group, not from task to task. A group that waits for
another can therefore hear a little later than it strictly could: when the whole
other group has come to rest. It is never forgotten, and a stopped task is
reported at once to the asker it belongs to. In return the work for one stopped chat
stays small (see "Speed").

### Who is told, and when

| What happened | Who is told | When |
| --- | --- | --- |
| A task is given to a chat | The new owner | When the task can start, not before |
| What is wanted changed | The owner | At once. If it is running, between two steps of its turn |
| A task was opened again | The owner | At once, with what is missing. If it is running, with its next turn |
| A task is dropped, or its owner can't go on | The asker | At the 1st, 2nd, 4th, 8th… such task in the group, with everything not yet told |
| Nothing in a group moves, and there is something not yet told: a result, a stop, or a free task that can start | The asker | Once |
| A task was handed on or dropped by the asker | The earlier owner | Between two steps if it is running, otherwise with its next turn, without waking it |
| A note was added | Nobody | It shows in the task |

- **Problems don't wait for the group.** If the instructions are wrong, the asker hears
  it after the first failure and not after a thousand. The doubling keeps 1,000
  failures at 10 early messages.
- **Between two steps** uses the way a message added to a running turn already takes:
  the worker looks before each model request, and the text is added after the history
  under the turn's own write fence. Nothing is interrupted, and the cached part of the
  request doesn't change. Two limits come with it: nothing is added while a question to
  a person is open, and text from another person's chat waits for the next turn,
  because a running turn may read only input from the person it runs for. That a
  task was dropped or handed on is said at once in any case, without the other's text.
- **One message per chat.** All news for a chat is put together when its turn
  starts, and marked as told in the same transaction.
- **One call, one group.** A lead with four separate jobs
  makes four calls and hears about each. A lead with 1,000 of the same makes
  one, and hears once when all is well.
- **Waiting for a person** does not wake the asker, since the person has already
  been asked. It is named when the rest of the group has come to rest.
- **A dropped need** no longer holds the task that waited for it. The news to the
  owner says that it was dropped and why, and the owner decides whether the task
  still makes sense.
- **A chat that is running** gets results with its next turn, like a message.

### At most this many wakes

For any amount of work:

> wakes ≤ tasks given + groups + things that happened + early messages about problems

A continuation of a chat that already knows its news is not a wake in this sense. The goal
engine paces it as it does today.

"Things that happened" are stops, returns, waits for a person, changes, tasks
opened again and new owners. Each counts once. The early messages are at most
1 + log2(problems) per group and asker. For N tasks given in one call that all go well, the sum
is N + 1, where child results give 2N today. A chat that takes tasks itself is not
woken for them.

### Who is responsible

Every open task has someone who can move it, found in this order:

1. its owner, if that chat can go on;
2. the owner of the task it is under, and so on upwards;
3. the chat that asked for the top task, then that chat's parents;
4. the person that chat works for: in the card stack where decision cards are on, and
   otherwise as one line in their Inbox.

No step sends extra messages. Each level is told that the level under it has
stopped, by the rule above.

### A task for every started chat

Agents forget to register things. So with tasks on, `session_create` without `task`
makes the task itself, with no extra call for either chat:

- The first message is its text, the parent asked, and the child owns it. The answer
  to the call holds its number.
- **The child's final answer settles it**, in the transaction that already freezes that
  answer for the parent. The parent gets the same message as today, once, and the task
  counts as told.
- **Nothing that arrives today is held back or changed.** Where the answer doesn't mean
  that the work is finished, it is delivered as today and the task stays open: when the
  child's goal is paused, when its last input was refused, when tasks under it are
  open, or when results under it are unread. While the child holds a
  `wait_for_input` or has an active goal, no answer is sent today either.
- When its task is settled and the parent writes to the child again, later answers
  arrive as they do today. To have a new round counted, the parent opens the task again.
- A final answer that is really a question also settles the task. The parent reads it, as
  today, and opens the task again with the answer.
- A chat started without a parent gets no task, because nobody waits for its answer.

A task given to a chat with `to` is different: only `task_set` settles it, because that
chat may have other work and other answers.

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
- **A task can't be done while tasks under it are open.** The refusal names them.
- **Dropping a task** drops the open tasks under it, except those a task outside
  still needs. Those move up to the asker of the dropped task.
- **Opening a task again** tells the owners of open tasks that needed it and
  have started. Settled ones stay settled.
- **Changing a task** doesn't touch the ones under it. Its owner is told and
  knows which of them the change reaches.

### Who may do what

| | Owner's chat | Asker, or a person who can write in its chat | Any other chat that can see it |
| --- | --- | --- | --- |
| Settle | Yes | Drop only | No |
| Hand on or give back | Yes | Yes | No |
| Change text, needs or place; open again | Only for its own tasks | Yes | No |
| Take a free task | Yes | Yes | Yes, with `under` |
| Add a note | Yes | Yes | Yes |

**A task gives no rights.** Giving one to a chat needs the same permission as
sending it a message, and it arrives with the same limits and for the same
person as a message from that chat. A task can be seen by whoever can see the
asker's chat or the owner's chat. Both of those always see the task itself, even
if neither can open the other's chat. A link to a task the reader can't see is
shown as "a task you can't open". `agentAccess` narrows tasks exactly as it
narrows chats.

**Whose access and usage.** A turn that a task starts runs for the same person as if the
asker's chat had sent a message. If both chats belong to one person, the owner's chat
uses its own settings and accounts. If they belong to two people, the turn runs for the
person who asked, with their access, and counts on them. A continuation follows the same
rule and names only the tasks of the person it runs for. What the owner's own person
starts in that chat is theirs.

**When a chat is deleted.** Chats are deleted as whole trees, so this concerns tasks
between trees.

- *The owner's chat:* the task becomes free, and the asker is told when the rest of the group has
  come to rest, as for any free task. Notes and results already written stay, as a message it had sent would.
- *The asker's chat:* the task goes on. For a task under another, the asker is that
  task's owner anyway. For a top task it is then the person the asker's turn ran for,
  by the last step under "Who is responsible".
- *Both:* the task is deleted with the last of them, with its log.
- Deleting an account or a workspace deletes its tasks.

### The engine

A chat keeps going when it has an active goal, or owns an open task that can move
only by its own work.

- **Being told is not the same as having acted.** A chat that got its news and was stopped
  before it did anything is continued, because nobody else will hear of it. If it
  chooses to let a stopped task wait, it says so with `wait_for_input`, as in any
  other wait.
- A chat without a goal that gets a task gets a goal made by the server, like
  the one an unattended request gets today, marked as made for tasks. The server
  ends it when the chat owns no open task.
- A task that the child's final answer settles needs no goal. The child works and stops as
  it does today.
- A chat with its own goal keeps it. If tasks remain when that goal ends, the
  server's goal takes over.
- While everything the chat owns waits for other tasks or a person, the
  continuation holds. The chat isn't started just to find out that it still waits.
- Pacing, limits, budgets, pause and failures work as for any goal. A chat they
  stop is a chat that can't go on, so its asker is told.

News is one new kind of system update, `task_news`, written when the turn starts.
The check that finds chats with undelivered work today also asks whether a chat
has task news. A lost wake is repaired the same way as for messages.

### After compaction

In the transaction that replaces the history, one item is added after the summary:
the chat's open tasks with their full text and latest note, and one line for each
group it asked for. Its bytes never change afterwards. It has room for 4,000
tokens. When a chat owns more than fits, the ones that can move now come first in
full and the rest as titles.

## What agents read

Counted with `o200k_base` for GPT, and with Anthropic's token counter for Claude
Opus 5.6.

| Text | GPT | Claude | When |
| --- | ---: | ---: | --- |
| `task_set` | 555 | 831 | In every request, cached |
| `task_read` | 145 | 235 | In every request, cached |
| `task` on `session_create` | 51 | 77 | In every request, cached |
| **All that is always there** | **751** | **1,143** | |
| News: a task is yours (example 1) | 110 | 141 | Once per task |
| News: 1,000 tasks have stopped (example 2) | 160 | 216 | Once per group |
| News: something went wrong early (example 3) | 99 | 139 | At the 1st, 2nd, 4th, 8th… problem |
| After compaction (example 4) | 225 | 292 | Once per compaction |
| Continuation (example 5) | 49 | 63 | When the chat stops too early |

For GPT the count is of the tool written as JSON. For Claude it is what the tool
adds to a request. No system prompt text is added.

### `task_set`

> Hand over, take, change or finish work between chats. A task says what is
> wanted and has one owner, the chat that must finish it. Handing one to a chat
> reaches it like a message, so don't send both. A worker you start with
> session_create gets its task by itself.
>
> Without `task` an item creates a task; with it, the item changes only the
> fields you give. Tasks created in one call are one group: you get one message,
> with the results, when none of them can move without you, and an earlier one if
> some are dropped or their owner can't go on. End your turn meanwhile; don't ask
> how it goes.
>
> When you own a task, close it with state done and the result in `say`, or
> dropped and why it can't be done. That reaches whoever asked, so don't message
> them too. If a result isn't good enough, set the same task open again and say
> what is missing. A task with open tasks under it can't be done yet. After
> compaction you get your open tasks back with your latest `say`, so note there
> what you need to go on.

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
              "description": "Its number, or \"next\" with `under` to take the first free task there that can start."
            },
            "key": {
              "type": "string",
              "maxLength": 200,
              "description": "Same key, same task: if one exists you get it instead of a second one. Use a stable name such as a pull request URL."
            },
            "title": {
              "type": "string",
              "maxLength": 200
            },
            "text": {
              "type": "string",
              "maxLength": 16000,
              "description": "What is wanted and how to know it is done. A change reaches the owner."
            },
            "to": {
              "type": "string",
              "description": "Owner: a session ID, \"me\", or \"free\" for whoever takes it."
            },
            "under": {
              "type": "string",
              "description": "Number or key of the task this is part of. Default: the task you own, if you own just one."
            },
            "needs": {
              "type": "array",
              "items": {
                "type": "string"
              },
              "maxItems": 50,
              "description": "Numbers or keys that must be settled before this one starts."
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
              "description": "Result, reason or note. Required with done and dropped. A note alone wakes nobody."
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
        "description": "Words in the title or text, in every task you can see."
      },
      "settled": {
        "type": "boolean",
        "description": "Also done and dropped ones."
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

> Read tasks. You are told when something needs you, so read only for what you
> lack. Default: the open tasks you own or asked for, one line each. `task` gives
> one in full with its notes.

### `task` on `session_create`

```json
{
  "task": {
    "type": "string",
    "description": "Number or key of an existing task this worker shall own. Its text is the assignment, so leave out initialMessage and goal. Without this, initialMessage becomes its task and its final answer the result."
  }
}
```

### Example 1: a task is given

```text
[Tasks, Monday 2027-01-04 14:02 UTC]
#128 is yours. Asked for by #120 (chat 3f0a7c51-0d2b-4e86-a1f4-8c95e27b6d30).
Review the parser change
Review pull request 4821 at commit 9f2c1ab. Look first for input that makes it loop. Done when you have said whether it can be merged, with each fault and where it is.
```

### Example 2: a group has stopped

What went wrong comes first and in full. Results follow while there is room, 8,000
tokens in all, and the last line says how to read the rest.

```text
[Tasks, Monday 2027-01-04 18:40 UTC]
The 1,000 tasks under #120 have stopped: 997 done, 2 dropped, 1 whose owner can't go on.
#871 open: Convert the 2022 archive. Its owner (chat 90b4d7e2-51c6-4f3a-8e07-b2a9c61f5d84) has no model capacity until 2027-01-10 08:00 UTC. Its latest note: "Half converted, saved in out/2022.partial."
You have already heard of #514 and #733, which were dropped.
Read the results of the others with task_read {"under":"120","settled":true}.
```

### Example 3: something went wrong early

```text
[Tasks, Monday 2027-01-04 14:20 UTC]
2 of the 1,000 tasks under #2400 went wrong; 21 are done and the rest go on.
#2407 dropped: Convert the 1998 archive. "The new format has no field for the old checksum, so every file would lose it."
#2409 dropped: Convert the 2000 archive. "Same as #2407: no field for the old checksum."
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
1,000 tasks under #120: 412 done, 588 open.
#128 Review the parser change. Open, owner chat 5d1e8c02-6a47-4b19-9c3e-2f7a80b4d615.
```

### Example 5: the chat stopped, but still owns work

```text
Generated input, not a message from a person: you still own open tasks that nothing else will move: #120, #131. Go on, or close them. If you wait for something outside Opengeni, call wait_for_input.
```

## Hard cases, step by step

**1,000 subtasks where three fail.** A lead owns #120 and creates 1,000 tasks under
it in one call, all free. Twenty chats take `"next"` under #120. Each finishes one
and takes another, and nobody is woken for that. 997 are done and two dropped. One
owner runs out of capacity for six days. The lead hears of the first problem at once
and of the second at once, as in example 3, and can correct the instructions if they
are to blame. When the last of the other chats goes idle, nothing in the group
moves. The lead gets example 2. That is three wakes. It gives #871 to another chat
and drops the two for good, or opens them again with more help.

**Two chats take the same task.** Both updates require that nobody owns it. One
wins. The other is told who has it, in the result of its own call. If two chats
*ask* for the same thing with the same key, there is one task. The second asker's
own task is made to need it, so both hear the result.

**An owner dies halfway.** Its chat fails, and nothing will retry it. The
asker is told, with the last note: "Half converted, saved in out/2022.partial".
It gives the task to another chat, which gets the text and the notes. The epoch
has risen. If the first chat comes back and says done, it is refused and told who
has the task.

**An owner waits six days for capacity.** The same news, with the time the
capacity returns. The asker may let it wait, move the chat to another model, or
give the task away. If it does nothing, it isn't told again. When the owner
returns, it goes on, or finds in its first turn that the task has moved.

**What is wanted changes while five chats work on it.** The five own #131 to #135
under #130. The lead changes the text of the ones it affects in one call. Each
owner gets the new text between two steps of the turn it is in, or at once if it is
idle. An owner that says done first is refused and gets the new text in the answer, so no result for the old wording
counts. If a chat must stop at once, the lead steers it as today.

**A task waits for a person.** The owner posts a decision card or asks a
question, and does its other tasks meanwhile. The task shows "waits for a person"
with that name. The answer wakes the owner, not the asker.

**A chat with four tasks is compacted.** Its summary may say anything. The four
tasks come after it, word for word, with the latest notes and what each waits
for. No call is needed.

**Two chat trees, two people with different access.** Kari's agent gives a task to
Ola's agent. That needs the same permission as a message, and like a message it starts a
turn that runs for Kari: with her access, and counted on her. What Ola himself starts in that
chat stays his. If Ola's agent is in the middle of one of his turns, a changed text from Kari
waits for the next turn. Both see the task, its notes and its
result. Neither sees the other's chat. If Kari gives a task from a chat only she can
see, its text becomes visible to those who can see Ola's chat, just as with a
message.

**An agent says done when it isn't.** The asker opens the task again and says what
is missing. The same chat goes on with its history. Tasks that had started from the
result are told. If nobody looks, Opengeni can't know, which is why a check that
matters is its own task and the next step needs it.

**The instructions are wrong for all 1,000.** The first chat drops its task and says why.
The lead is woken after that one, changes the text of the rest or drops them, and every
running owner gets it between two steps. If the lead does nothing, it hears again at the
2nd, 4th, 8th and so on.

**An owner is replaced on purpose.** The new chat gets #120. Everything under it
now answers to the new chat, and the old one gets a line in its next turn. When the
groups under it have come to rest, or at once for problems, the new chat hears of everything
in them, also what the old one had read. Nobody else is told, because nothing changed for them.

## Turning it on and off

- `agentTasksEnabled` in the workspace settings, off by default, like
  `decisionCardsEnabled`. A new `tasks` capability narrows it per agent. The value
  `"all"` includes it only where the workspace has turned it on.
- **Off means unchanged.** No tool, no parameter on `session_create`, no text, no
  event and no route. A test compares every tool list, first request, event and API
  answer with today's, byte for byte.
- Products that embed Opengeni see nothing until they turn it on for a workspace.
  Their users' chats stay apart through `agentAccess`.
- **Turning it on doesn't change requests already sent.** New chats have the tools
  from their first request. A running chat finds them through tool search until its
  next compaction, when they join its request.
- **Turning it off** keeps the records readable for people and wakes nobody any
  more. Chats that owned tasks are told once, with the list, so nothing disappears
  quietly.
- It can be turned on only when every worker knows `task_news`.

## For people

One page: tasks that have stopped first, then those with their owners, then settled. Each
line has the number, title, owner's chat, when the owner last wrote and what it waits for. A
filter shows the ones that wait for me, worked out from my open cards and questions. A
person can open
the chat, change the text, hand it on, drop it or open it again, under the same
rules as an asker. The same reads and writes are in the API and SDK, so an app can
be built on them. `task.done`, `task.dropped` and `task.stopped` join the event
types automations can listen to. An outside tracker stays the place for what the
company has decided to do, and tasks are how agents carry it out.

## Testing without models

The rules are pure functions over records, so a program can play the chats:

- random graphs of up to 10,000 tasks, with groups, needs across branches, and up to
  800 chats;
- chats that stop, come back, never come back, wait for a person, answer twice, and
  answer after the task was handed on;
- the database version with real transactions running at once, and wakes thrown away
  at random.

After each run:

1. every task is settled, or stands with a person;
2. no task was settled by two owners;
3. in every step each open task has someone responsible;
4. wakes stay within the limit above;
5. every result reached the present asker before it finished its own task, by the test's own
   count and not by the rules'.

A test only counts if it can fail, so each rule is also broken on purpose.

**First result, in memory.** 5,000 random graphs of 40 tasks, 300 of 200 and five of 1,000:
every task was settled once, no result was left unread and no run passed the wake limit.
Nine mistakes planted on purpose were all caught:

- counting a group as moving when what it waits for stands still;
- counting it as about to give news when there is none;
- accepting an answer from an earlier owner;
- accepting an answer for an old text;
- allowing circles;
- letting an owner finish with unread results;
- telling the asker about every single problem;
- leaving out the person at the top;
- treating what an earlier owner heard as told to the new one.

The program also found three holes in earlier versions of these rules: finishing past unread
results, a new owner who was never told what the earlier one had heard, and a chat that
was told, stopped, and was never continued. This run didn't test real transactions at once,
access or a database.

## Speed

One chat that stops may matter to thousands of tasks, so this is measured before the rest is
built. Three ways were tried in PostgreSQL on a busy shared machine, at 10,000 open tasks:

| Way | Ordinary graph, p95 | Every task waits for the same one, p95 |
| --- | ---: | ---: |
| Read all open tasks and work it out in the program | 93 ms | 248 ms |
| Store on every task whether it moves | 11 ms | 768 ms |
| **Follow groups, and store only `blockers` (chosen)** | **17 ms** | **29 ms** |

With the chosen way a chat that stops writes nothing on any task. The search starts in the
groups of its own tasks and goes on only through groups where nothing can go on. The target
is a p95 under 50 ms at 10,000 tasks. Two extreme shapes don't meet it yet in this first
query: 10,000 groups of one task under the same parent (140 ms), and one single chain through
1,000 groups (2.5 s). Step 1 ends when the first does and the second has a stated limit.
Workspaces with tasks off run none of these queries.

## The bar, written before anything is measured

**Real work.** A few groups of chats work with tasks for five working days. They are compared
with the same chats' previous 14 days, sorted by the same script and the same rules. During
the five days an outside tracker gets the issue and the closing comment, and the coordination
goes in tasks. Otherwise both are paid for.

**Staged work.** About ten fixed pieces of work are each done both ways, in throwaway chats on
one fixed model. They include an owner that is stopped halfway, a compaction, a changed
request and a "done" that is wrong. This is where the two ways meet the same conditions, which
real work never gives.

**Counted per finished handover**, from the moment work is given until the asker acts
on the result: tokens that messages, child results, task news, tracker calls and chat
reads put into any chat, plus every token of turns that did nothing but coordinate.

**The standing cost is counted too.** The tools are in every request. Their price, with caching, in
dollars at list price, is taken from the saving before it is judged. One variant leaves
the tools behind tool search in chats that have no tasks, and is compared with the other.

| Keep it only if all hold | Bar |
| --- | --- |
| Work lost, or done twice by two owners | None |
| Coordination tokens per finished handover | At least 25% lower, and the 95% interval entirely below zero |
| Total cost with the standing cost counted | Lower |
| Wakes per finished handover | At least 15% fewer |
| Reads of a chat's own orders and history per compaction | At least 50% fewer |
| Handovers opened again or corrected by a person | Not more than 10% above today, relatively |
| Median time from handover to accepted result | Not more than 10% longer |

**Also reported, without a bar:** how large a share of all handovers became tasks, and how long
finished results lay unread while the asker was idle, waiting for the rest of the group. If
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
| Choosing the best chat for a task | Agents know better than a rule. `"next"` is enough for equal work. |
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
  free task that nobody has wakes its asker when the rest has stopped. Creating a whole
  plan is one transaction, so nothing can be taken before the plan is complete.

## Building it

1. Tables, rules, and the program that plays the chats, also against PostgreSQL, with
   the speed at 10,000 tasks. No tool, no wake.
2. The engine and news, also between two steps of a running turn, behind the setting, with
   the test that off is unchanged.
3. The two tools, the task `session_create` makes, its `task` field, and the item after
   compaction.
4. The page for people, API, SDK and events.
5. The comparison.

## Decided, and what would change it

1. **The owner's word settles it.** If agents often say done too early and nobody looks, the
   next task would have to wait until the asker has read the result.
2. **A group is one call.** An agent that hands out four unrelated jobs in one call hears of
   the results only when the last has stopped, though of problems at once. The measured
   waiting time decides whether a field is needed.
3. **No person as owner.** If people miss tasks that wait for them in spite of the cards and
   the filter, this is looked at again.
