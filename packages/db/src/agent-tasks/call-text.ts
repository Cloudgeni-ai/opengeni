// What `task_set` answers when it refuses. Each says what to do next, because the
// tool's description leaves these rules out (docs/design/agent-tasks.md).

/** A task as the refusal names it: by its number, or by the key of one the call would create. */
type Name = string;
const list = (names: readonly Name[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

export const AGENT_TASK_CALL_LIMIT = 100;

export const agentTaskRefusals = {
  // The call.
  off: () => "Tasks are turned off in this workspace. Use session_queue_message instead.",
  too_many: () =>
    `One call can change at most ${AGENT_TASK_CALL_LIMIT} existing tasks. Split it into more calls. Any number up to 1,000 can be created in one.`,
  no_title: () =>
    "A new task needs a title. To change a task that exists, give its number in task.",
  new_is_open: () =>
    "A new task is always open, and what is wanted goes in text. Leave out state and say, or give the number of an existing task in task.",
  number_key: () =>
    "A key can't be only a number, because it would be taken for a task's number. Add a word to it.",
  same_key: (key: string) =>
    `Two new tasks in this call have the key "${key}". Give each its own key.`,
  keep_key: () => "A task keeps the key it was created with. Leave out key.",
  nothing: (task: Name) =>
    `Nothing to change was given for ${task}. Give the fields that should change, or a note in say. To read it, use task_read.`,
  no_result: (task: Name) => `To close ${task} as done, give the result in say.`,
  no_reason: (task: Name) => `To drop ${task}, give the reason in say.`,
  no_missing: (task: Name) => `To open ${task} again, give what is missing in say.`,
  only_close: (task: Name) =>
    `Closing ${task} can't be combined with other changes. Give only task, state and say.`,

  // What it names.
  no_task: (ref: string) =>
    `There is no task ${ref} that you can see. Find the number with task_read.`,
  no_chat: (to: string) =>
    `There is no chat ${to} that you can give a task to. Use a session ID from sessions_list, "me" or "back".`,
  chat_closed: (to: string) =>
    `Chat ${to} is archived or cancelled, so it can't take a task. Give it to another chat.`,
  new_back: () => 'A new task can\'t go "back". Leave out to for yourself, or give a session ID.',
  nobody_to_give_back: (task: Name) =>
    `You asked for ${task} yourself, so it can't go back to anyone. Settle it, or give it to another chat.`,

  // Who may do what.
  not_yours: (task: Name, owner: string | null) =>
    `${task} isn't yours, so you can't close it as done. ${owner ? `Chat ${owner} owns it.` : "Nobody owns it."} If you have a result, add it as a note with say and no state.`,
  not_yours_any_more: (task: Name) =>
    `${task} was given to you again after you last read it. End your turn, and it comes with your next one.`,
  may_not_change: (task: Name) =>
    `Only a chat that asked for ${task} may change its title, text, needs or place, or open it again. Add a note with say, or send that chat a message.`,
  may_not_give: (task: Name) =>
    `Only the owner of ${task} or a chat that asked for it may give it on. Add a note with say if you have something to tell.`,
  may_not_drop: (task: Name) =>
    `Only the owner of ${task} or a chat that asked for it may drop it. Add a note with say if you think it should be.`,
  may_not_add: (task: Name) =>
    `Only the owner of ${task} or whoever asked for it can add tasks under it. Choose a task of your own in under.`,

  // The state it is in.
  already_settled: (task: Name, state: string) =>
    `${task} is already ${state}. If more is needed, whoever asked for it can open it again with state open and what is missing in say.`,
  still_open: (task: Name) =>
    `${task} is already open. To tell its owner what is missing, change its text.`,
  settled_above: (above: Name) =>
    `${above} is settled, so nothing under it can be open. Open ${above} again first, with state open and the reason in say.`,
  changed: (task: Name) =>
    `${task} has changed since you read it. Read it with task_read, and then decide again.`,
  changed_own: (task: Name) =>
    `${task} has changed since you were told of it, so you can't close it yet. End your turn, and the change comes with your next one.`,
  still_waits: (task: Name, others: readonly Name[], more: number) =>
    `${task} still waits for ${more > 0 ? `${others.join(", ")} and ${more} more` : list(others)}. End your turn and you are told when they are settled, or drop those that aren't needed.`,
  /** The results follow. */
  unread_results: (task: Name) =>
    `${task} isn't closed, because you hadn't read these results under it. If they are good enough, close it again. If one isn't, open that one again and say what is missing.`,
  answer_settles: (task: Name) =>
    `Your final answer settles ${task}, so give the result there and end your turn. Only if it can't be done, drop it with the reason in say.`,
  private: (task: Name) =>
    `The chat that would get ${task} is private to somebody else than the person you work for now. Give it to another chat.`,
  circle: (tasks: readonly Name[]) =>
    `${list(tasks)} would wait for each other and never end. Leave out one of the needs, or choose another task in under.`,
  waits_for_itself: (task: Name) =>
    `${task} can't need itself or be part of itself. Leave that out.`,
} as const;

/** The refusal as the agent reads it. `place` is the item it is about, when there are several. */
export const agentTaskRefusalText = (text: string, place: number | null) =>
  `Nothing was changed. ${place === null ? "" : `Item ${place}: `}${text}`;
