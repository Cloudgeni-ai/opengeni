// What `task_set` answers when it refuses. Each says what to do next, because the
// tool's description leaves these rules out (docs/design/agent-tasks.md).

/** A task as the refusal names it: by its number, or by the key of one the call would create. */
type Name = string;
const list = (names: readonly Name[], more = 0) => {
  const all = more > 0 ? [...names, `${more} more`] : names;
  return all.length < 2 ? all.join("") : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`;
};

export const AGENT_TASK_CALL_LIMIT = 100;
/** How many faulty items one refusal tells of. */
export const AGENT_TASK_FAULTS_SHOWN = 20;

export const agentTaskRefusals = {
  // The call.
  off: () => "Tasks are turned off in this workspace. Use session_queue_message instead.",
  too_many: () =>
    `One call can change at most ${AGENT_TASK_CALL_LIMIT} existing tasks. Split it into more calls. Any number up to 1,000 can be created in one.`,
  no_title: () =>
    "A new task needs a title. To change a task that exists, give its number in task.",
  new_is_open: () =>
    "A new task can't start as done or dropped, and what is wanted goes in text. If you meant a task that exists, give its number in task.",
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
  no_tasks: (to: string) =>
    `Chat ${to} can't take tasks. Send it a message with session_queue_message instead.`,
  only_own: () => "This chat can't give work to other chats. Leave out to, and it is your own.",
  only_back: (task: Name) =>
    `This chat can't give work to other chats. Keep ${task}, or give it "back" to whoever asked.`,
  new_back: () => 'A new task can\'t go "back". Leave out to for yourself, or give a session ID.',
  nobody_to_give_back: (task: Name) =>
    `You asked for ${task} yourself, so it can't go back to anyone. Settle it, or give it to another chat.`,

  // Who may do what. `chat` is null when there is none, or the reader may not see it.
  not_yours: (task: Name, owner: string | null) =>
    `${task} isn't yours, so you can't close it as done.${owner === null ? "" : ` Chat ${owner} owns it. If you have a result, send it to that chat with session_queue_message.`}`,
  not_yours_any_more: (task: Name) =>
    `${task} was given to you, or given again, after you were last told of it. End your turn, and it comes with your next one.`,
  may_not_change: (task: Name, asker: string | null) =>
    `Only a chat that asked for ${task} may change its title, text, needs or place, or open it again.${tell("something should change", asker)}`,
  may_not_give: (task: Name, asker: string | null) =>
    `Only the owner of ${task} or a chat that asked for it may give it on.${tell("another chat should have it", asker)}`,
  may_not_drop: (task: Name, asker: string | null) =>
    `Only the owner of ${task} or a chat that asked for it may drop it.${tell("you think it should be dropped", asker)}`,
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
    `${task} still waits for ${list(others, more)}. End your turn and you are told when they are settled, or drop those that aren't needed.`,
  /** The results follow. */
  unread_results: (task: Name) =>
    `${task} isn't closed, because you hadn't read these results under it. If they are good enough, close it again. If one isn't, open that one again and say what is missing.`,
  answer_settles: (task: Name) =>
    `Your final answer settles ${task}, so give the result there and end your turn. Only if it can't be done, drop it with the reason in say.`,
  private: (task: Name) =>
    `The chat that would get ${task} is private to somebody else than the person you work for now. Give it to another chat.`,
  circle: (tasks: readonly Name[], more = 0) =>
    `${list(tasks, more)} would wait for each other and never end. Leave out one of the needs, or choose another task in under.`,
  waits_for_itself: (task: Name) =>
    `${task} can't need itself or be part of itself. Leave that out.`,
} as const;

function tell(when: string, chat: string | null): string {
  return chat === null ? "" : ` If ${when}, tell chat ${chat} with session_queue_message.`;
}

/**
 * The refusal as the agent reads it, with every fault, so that one more call is
 * enough. `place` is the item it is about, when there are several. `more` weren't listed.
 */
export function agentTaskRefusalText(
  faults: readonly { text: string; place: number | null }[],
  more = 0,
): string {
  const lines = faults.map(({ text, place }) => (place === null ? text : `Item ${place}: ${text}`));
  if (lines.length + more === 1) return `Nothing was changed. ${lines[0]}`;
  return [
    `Nothing was changed. ${lines.length + more} things need fixing:`,
    ...lines,
    ...(more > 0 ? [`${more} more ${more === 1 ? "isn't" : "aren't"} shown.`] : []),
  ].join("\n");
}
