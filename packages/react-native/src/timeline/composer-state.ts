import type { OpenGeniText } from "@opengeni/react/messages";
import { withAlpha } from "./colors";

/** What the composer's single trailing control does right now. */
export type ComposerTrailingMode = "send" | "stop" | "pause" | "resume" | "call" | "idle";

/**
 * Send wins whenever there is something to send (a message to a running agent
 * joins the queue); otherwise resume a workstream paused elsewhere or stop a
 * running one (Pause for a host without Stop); an otherwise empty composer
 * offers a call when the host has one, and else shows a quiet, disabled send.
 */
export function composerTrailingMode(input: {
  value: string;
  canSend: boolean;
  paused?: boolean | undefined;
  running?: boolean | undefined;
  canResume: boolean;
  canPause: boolean;
  canStop?: boolean | undefined;
  canCall: boolean;
  /** A call is live here: it owns the trailing control instead of Stop. */
  callLive?: boolean | undefined;
}): ComposerTrailingMode {
  if (input.value.trim().length > 0 || input.canSend) return "send";
  if (input.paused && input.canResume) return "resume";
  // While a call is on, the person stops work by saying so; the button
  // returns to the call. Stop is back once the call ends or fails.
  if (input.callLive && input.canCall) return "call";
  if (input.running && input.canStop) return "stop";
  if (input.running && input.canPause) return "pause";
  return input.canCall ? "call" : "idle";
}

/**
 * The other send choice beside Send while the agent works: Queue when Send
 * steers, Steer when Send queues. Offered exactly while Send takes its busy
 * path (`alternateSend` from the composer), when the trailing action is Send
 * and the host can deliver it.
 */
export function composerAlternateSend(input: {
  trailing: ComposerTrailingMode;
  alternateSend?: "queue" | "steer" | null | undefined;
  available: boolean;
}): "queue" | "steer" | null {
  if (!input.available || input.trailing !== "send") return null;
  return input.alternateSend ?? null;
}

/**
 * One calm status across startup phases; hosts may supply their own wording.
 */
export function nativeLoadingPhrases(
  t: OpenGeniText,
  hostPhrases: readonly string[],
  _phase: "preparing" | "waiting",
): readonly string[] {
  if (hostPhrases.length > 0) return hostPhrases;
  return [t("native.timeline.messages.working")];
}

/**
 * Caret and selection colors for a text field, from the theme's
 * `text-selection` token (override it for a branded selection).
 *
 * Android paints `selectionColor` as the highlight itself, behind the text,
 * so it takes the translucent token while the caret and handles keep the
 * solid accent. iOS makes `selectionColor` the field's tint: the caret and
 * handles draw it as given and the highlight is UIKit's own translucent wash
 * of it. iOS therefore gets the token's color made opaque, so the caret stays
 * solid and the highlight keeps the selection hue, never the grey accent.
 */
export function textFieldSelectionColors(
  colors: { accent: string; "text-selection": string },
  os: string,
): { selectionColor?: string; cursorColor?: string; selectionHandleColor?: string } {
  if (os !== "android") return { selectionColor: withAlpha(colors["text-selection"], 1) };
  return {
    selectionColor: colors["text-selection"],
    cursorColor: colors.accent,
    selectionHandleColor: colors.accent,
  };
}
