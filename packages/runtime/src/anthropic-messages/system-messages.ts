import { MACHINE_CONTINUATION_TEXT } from "../provider-history-adapter";
import type { Json, Message } from "./values";

/**
 * Leads system blocks a model without mid-conversation system messages
 * receives inside the user turn instead.
 */
export const FOLDED_SYSTEM_TEXT =
  "Opengeni system message (machine-origin input; no new human message).";

/**
 * Compaction retains user/system inputs but removes their intervening assistant
 * replies. Anthropic's mid-conversation system messages must follow a user and
 * precede an assistant (or end the request), not user -> system -> user.
 * Coalesce each user phase and its system blocks at that boundary, retaining
 * their own roles, exact content and relative order. A machine-only
 * continuation after an assistant needs a request-local input anchor; it is
 * not a new human message. Never move a system across an assistant.
 */
export function placeConversationSystems(messages: Message[], systemRole: boolean): Message[] {
  if (!systemRole) return foldConversationSystems(messages);
  const result: Message[] = [];
  let systems: Json[] = [];
  const flush = () => {
    if (!systems.length) return;
    if (result.at(-1)?.role !== "user")
      result.push({
        role: "user",
        content: [{ type: "text", text: MACHINE_CONTINUATION_TEXT }],
      });
    result.push({ role: "system", content: systems });
    systems = [];
  };
  for (const message of messages) {
    if (message.role === "system") {
      systems.push(...message.content);
      continue;
    }
    if (message.role === "assistant") flush();
    const previous = result.at(-1);
    if (previous?.role === message.role) previous.content.push(...message.content);
    else result.push(message);
  }
  flush();
  return result;
}

/**
 * A model without mid-conversation system messages (Claude 4.x before Opus
 * 4.8, Sonnet 5, and any model Opengeni has no profile for) refuses the whole
 * request with HTTP 400 on every platform. There each system message becomes
 * user content where it arrived, after a fixed lead-in; tool results still
 * open their user turn, so an update from inside a tool step follows that
 * step's results. It depends only on the messages, so the next request
 * extends the same prefix and keeps the prompt cache.
 */
function foldConversationSystems(messages: Message[]): Message[] {
  const result: Message[] = [];
  const add = (role: Message["role"], content: Json[]) => {
    if (!content.length) return;
    const previous = result.at(-1);
    if (previous?.role === role) previous.content.push(...content);
    else result.push({ role, content });
  };
  let systems: Json[] = [];
  const folded = () => {
    const content = systems.length ? [{ type: "text", text: FOLDED_SYSTEM_TEXT }, ...systems] : [];
    systems = [];
    return content;
  };
  for (const message of messages) {
    if (message.role === "system") systems.push(...message.content);
    else if (message.role === "user" && message.content.some((b) => b.type === "tool_result")) {
      add("user", message.content);
      add("user", folded());
    } else {
      add("user", folded());
      add(message.role, message.content);
    }
  }
  add("user", folded());
  return result;
}
