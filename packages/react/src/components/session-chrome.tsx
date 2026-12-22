/**
 * SessionChrome — compact merged session signals above the composer.
 *
 * Built-in session chrome for production and embeds. Token-themed
 * (`--og-session-chrome-*`); hosts override on `.og-session-chrome` or an ancestor.
 *
 * ## Host tokens
 * Defaults live in `tokens.css`.
 *
 * | Token | Role |
 * | --- | --- |
 * | `--og-session-chrome-surface` / `-open` | Dock fill (collapsed / expanded) |
 * | `--og-session-chrome-border` / `-open` | Dock edge |
 * | `--og-session-chrome-highlight` / `-ring` | Sliding chip selection fill + edge |
 * | `--og-session-chrome-shadow` / `-open` | Elevation |
 * | `--og-session-chrome-radius` | Dock corner radius |
 * | `--og-session-chrome-chip-min-height` | Signal chip height |
 * | `--og-session-chrome-chip-pad-x` / `--og-session-chrome-chip-gap` | Chip padding / rail gap |
 * | `--og-session-chrome-rail-pad` | Outer rail inset |
 * | `--og-session-chrome-panel-pad-x` / `-y` | Expanded panel padding |
 * | `--og-session-chrome-panel-max-height` | Cap for expanded body (scrolls inside) |
 * | `--og-session-chrome-duration` / `--og-session-chrome-ease` | Expand + pill motion |
 * | `--og-session-chrome-crossfade-duration` | Segment content opacity crossfade |
 * | `--og-session-chrome-row-hover` | Inbox / queue row hover wash |
 *
 * Inbox and queue stay separate segments. Queue hover actions wire to
 * `UseTurnQueueResult` (`editTurn` / `steerTurn` / `moveTurn` / `removeTurn`).
 * The collapsed queue chip previews the latest queued message beside its Steer
 * action; open queue rows keep Steer visible and reveal the rest on hover.
 * Inbox has no product dismiss API; pass `onDismissIncoming` when the host
 * wants a visible action (dev harness may use a local dummy).
 *
 * Everything shares one slim row: the agent's deliberate wait (`wait`) leads
 * with its reason and next check time, then queue and goal, with session
 * activity (incoming, agents, commands) on the right. An approval or question
 * the chat waits on (`needsYou`) leads before all of them with what its card
 * asks; tapping it shows the card. Details and actions (wait reason, goal
 * pause/clear, queue rows) open in the panel on tap.
 *
 * Queue opens by default when chrome is idle and at least one authoritative
 * prompt is queued. Closing the queue dismisses that session's offer until
 * occupancy drains; a different session on the same chrome instance may
 * offer again. An in-flight optimistic Send never opens the drawer —
 * admission stays a paint-only receipt on the chip so layout does not jump
 * under the pointer.
 *
 * Segment switches keep the panel shell mounted and crossfade content. The
 * shell uses one CSS grid-track transition for deliberate open/close actions;
 * live queue reconciliation never feeds measurements back into layout.
 */
import { SingleSendWording } from "../messages/runtime";
import type { SessionChromeProps } from "./session-chrome/types";
import { SessionChromeView } from "./session-chrome/view";

export { countAuthoritativeQueuedTurns } from "../queue-presentation-model";
export {
  sessionChromeGoalPillLabel,
  sessionChromeGoalPillExplanation,
  sessionChromeInitialActive,
  sessionChromeShouldOfferQueue,
  sessionChromeGoalPillState,
} from "./session-chrome/goal-pill";
export * from "./session-chrome/needs-you";
export * from "./session-chrome/types";
export {
  type SessionChromeWaitPresentation,
  sessionChromeWaitPresentation,
} from "./session-chrome/waiting";

/**
 * Under a single-Send composer (`composer.singleSend`) the chrome speaks of
 * waiting messages rather than a queue, and offers no Steer on them.
 */
export function SessionChrome(props: SessionChromeProps) {
  return (
    <SingleSendWording enabled={props.composer?.singleSend === true}>
      <SessionChromeView {...props} />
    </SingleSendWording>
  );
}
