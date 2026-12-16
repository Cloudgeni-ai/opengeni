// Tool result display: a tool result may carry a display block in its
// `_meta["opengeni/display"]` naming one of the host's own components, its
// props and an optional fallback link. The turn records the block as an
// `agent.toolCall.display` event and the chat draws it in the answer, after
// the turn's work row, not inside the folded activity.
//
// Everything here is renderer-neutral (no DOM, no styles): the web renderer
// and the React Native renderer resolve a display the same way, from the same
// registry shape, and hand the component the same props.
import {
  createContext,
  createElement,
  useContext,
  useMemo,
  type ComponentType,
  type ReactNode,
} from "react";
import type {
  ToolResultDisplay,
  ToolResultDisplayFallback,
  ToolResultDisplayRefusal,
} from "@opengeni/contracts/tool-result-display";
import { TOOL_RESULT_DISPLAY_PROPS_MAX_BYTES } from "@opengeni/contracts/tool-result-display";
import type { OpenGeniText } from "./messages/runtime";
import type { TimelineItem, ToolDisplayItem } from "./timeline/types";

export type {
  ToolResultDisplay,
  ToolResultDisplayFallback,
  ToolResultDisplayRefusal,
} from "@opengeni/contracts/tool-result-display";

/** Options for a message a display component sends. */
export type ToolDisplaySendOptions = {
  /** Hidden context for the model with this message only, such as the rows picked. */
  modelContext?: string | undefined;
};

/**
 * Start a turn with this message, like the composer's Send, without touching
 * the person's draft or the host's extras. Resolves `false` when the message
 * was not sent (nothing to send, or the chat cannot take a message now).
 */
export type ToolDisplaySend = (text: string, options?: ToolDisplaySendOptions) => Promise<boolean>;

/** What a host display component receives. The same on web and React Native. */
export type ToolDisplayComponentProps = {
  /**
   * The tool's props: untrusted plain JSON (at most 32 KiB). Validate them
   * like any request data and never render them as HTML or code.
   */
  props: Readonly<Record<string, unknown>>;
  /** The registry key the tool asked for. */
  component: string;
  /** The tool call that produced it. */
  callId: string;
  /** Start a turn from the component. Absent when the chat is read-only. */
  send?: ToolDisplaySend | undefined;
  /** The chat cannot take a message (ended, archived or shared read-only). */
  readOnly: boolean;
};

export type ToolDisplayComponent = ComponentType<ToolDisplayComponentProps>;

/**
 * The host's display components by key, for example
 * `{ "weather-card": WeatherCard, "order-list": OrderList }`. Register the
 * same keys on web and React Native; each platform supplies its own component.
 */
export type ToolDisplayComponents = Readonly<Record<string, ToolDisplayComponent>>;

export type ToolDisplayHost = {
  components: ToolDisplayComponents;
  send?: ToolDisplaySend | undefined;
  readOnly?: boolean | undefined;
};

const ToolDisplayContext = createContext<ToolDisplayHost | null>(null);

/**
 * Lets tool result displays in this subtree draw the host's components and
 * send messages. `SessionConversation` and `NativeSessionScreen` provide it
 * from their `displayComponents` prop; without it nothing is drawn.
 */
export function ToolDisplayProvider({
  children,
  components,
  send,
  readOnly,
}: ToolDisplayHost & { children?: ReactNode }) {
  const value = useMemo(() => ({ components, send, readOnly }), [components, send, readOnly]);
  return createElement(ToolDisplayContext.Provider, { value }, children);
}

/** The display host in scope, or `null` when the host registered nothing. */
export function useToolDisplayHost(): ToolDisplayHost | null {
  return useContext(ToolDisplayContext);
}

/** How one display item is drawn. */
export type ToolDisplayPresentation =
  | {
      kind: "component";
      Component: ToolDisplayComponent;
      display: ToolResultDisplay;
    }
  /** No component for the key: the tool's fallback link. */
  | { kind: "link"; fallback: ToolResultDisplayFallback }
  /** The block was refused (malformed or over the size cap). */
  | {
      kind: "refused";
      refusal: ToolResultDisplayRefusal;
      fallback?: ToolResultDisplayFallback | undefined;
    };

/**
 * Resolve a display item against the host's components. `null` means draw
 * nothing: no host registry, or no component and no fallback (the tool's
 * ordinary row in the turn's work stays its only trace).
 */
export function resolveToolDisplay(
  item: ToolDisplayItem,
  components: ToolDisplayComponents | null | undefined,
): ToolDisplayPresentation | null {
  if (!components) return null;
  if (item.display) {
    const Component = Object.hasOwn(components, item.display.component)
      ? components[item.display.component]
      : undefined;
    if (Component) return { kind: "component", Component, display: item.display };
    return item.display.fallback ? { kind: "link", fallback: item.display.fallback } : null;
  }
  if (item.refused) {
    return {
      kind: "refused",
      refusal: item.refused,
      ...(item.refused.fallback ? { fallback: item.refused.fallback } : {}),
    };
  }
  return null;
}

/**
 * The timeline without display items that would draw nothing, so no empty
 * row is ever laid out. Returns the same array when nothing is removed: a
 * host that registers nothing, in a chat without display blocks, sees the
 * exact timeline it saw before.
 */
export function withDrawableToolDisplays<T extends TimelineItem>(
  items: T[],
  components: ToolDisplayComponents | null | undefined,
): T[] {
  if (!items.some((item) => item.kind === "tool-display")) return items;
  return items.filter(
    (item) => item.kind !== "tool-display" || resolveToolDisplay(item, components) !== null,
  );
}

/**
 * The quiet note under a display that could not be drawn: refused by the
 * size cap or shape check, or a component that failed while rendering.
 */
export function toolDisplayNoticeText(
  t: OpenGeniText,
  notice: { refusal: ToolResultDisplayRefusal } | { failedComponent: string },
): string {
  if ("failedComponent" in notice) {
    return t("toolDisplay.failed", { component: notice.failedComponent });
  }
  const { refusal } = notice;
  if (refusal.reason === "props_too_large" && refusal.component) {
    return t("toolDisplay.propsTooLarge", {
      component: refusal.component,
      limit: `${Math.round(TOOL_RESULT_DISPLAY_PROPS_MAX_BYTES / 1024)} KB`,
    });
  }
  return t("toolDisplay.invalid");
}
