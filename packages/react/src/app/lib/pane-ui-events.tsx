// With two chats side by side each pane gets its own request targets over the
// page's (lib/ui-events.tsx): a request a pane makes (its header's Find)
// reaches only that pane, and a request from the page (a shortcut, the command
// menu, the desktop menu bar) reaches the pane the person is working in. Kept
// apart from ui-events, which every page loads, since only the workbench
// needs it.
import { useContext, useMemo, type ReactNode } from "react";

import { markPaneRequest, paneRequestOf, registerPaneTarget } from "./pane-targets";
import { FOCUS_SESSION_COMPOSER_EVENT } from "./session-focus";
import { UiEventTargetContext, useUiEventTarget } from "./ui-events";

/**
 * Requests that name their chat, which every pane hears so the chat they
 * name acts whichever pane is focused (a sidebar click on the page's chat
 * while the chat beside is in use).
 */
const ADDRESSED_EVENTS = new Set<string>([FOCUS_SESSION_COMPOSER_EVENT]);

type Listener = EventListenerOrEventListenerObject;

/**
 * A pane's view of a page target. Listeners added through it hear an event
 * when this pane dispatched it, or, for an event from anywhere else (the
 * browser's own key events, a page-wide shortcut), while this pane is the
 * focused one. Its dispatches go to the page target, so page-wide listeners
 * (the command menu, the shortcut sheet) keep hearing them.
 */
export class PaneEventTarget implements EventTarget {
  private readonly wrappers = new Map<string, Map<Listener, Map<boolean, EventListener>>>();

  constructor(
    private readonly page: EventTarget,
    readonly pane: string,
    private readonly focusedPane: () => string,
  ) {
    // State kept per app (a pending composer focus, the model picker on
    // screen) finds the page under this pane's target.
    registerPaneTarget(this, { page, pane, focusedPane });
  }

  /** Whether a listener in this pane hears `event`. */
  hears(event: Event): boolean {
    if (ADDRESSED_EVENTS.has(event.type)) return true;
    const from = paneRequestOf(event);
    return from === undefined ? this.focusedPane() === this.pane : from === this.pane;
  }

  addEventListener(
    type: string,
    listener: Listener | null,
    options?: AddEventListenerOptions | boolean,
  ): void {
    if (!listener) return;
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    const byListener = this.wrappers.get(type) ?? new Map<Listener, Map<boolean, EventListener>>();
    this.wrappers.set(type, byListener);
    const byCapture = byListener.get(listener) ?? new Map<boolean, EventListener>();
    byListener.set(listener, byCapture);
    if (byCapture.has(capture)) return;
    const once = typeof options === "object" && options.once === true;
    const signal = typeof options === "object" ? options.signal : undefined;
    if (signal?.aborted) return;
    const wrapped: EventListener = (event) => {
      if (!this.hears(event)) return;
      // `once` counts only events this pane hears, so the page's own
      // listener is added without it and removed here.
      if (once) this.removeEventListener(type, listener, capture);
      if (typeof listener === "function") listener.call(this, event);
      else listener.handleEvent(event);
    };
    byCapture.set(capture, wrapped);
    const passive = typeof options === "object" ? options.passive : undefined;
    this.page.addEventListener(
      type,
      wrapped,
      passive === undefined ? { capture } : { capture, passive },
    );
    signal?.addEventListener("abort", () => this.removeEventListener(type, listener, capture), {
      once: true,
    });
  }

  removeEventListener(
    type: string,
    listener: Listener | null,
    options?: EventListenerOptions | boolean,
  ): void {
    if (!listener) return;
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    const byListener = this.wrappers.get(type);
    const byCapture = byListener?.get(listener);
    const wrapped = byCapture?.get(capture);
    if (!wrapped) return;
    byCapture!.delete(capture);
    if (byCapture!.size === 0) byListener!.delete(listener);
    if (byListener!.size === 0) this.wrappers.delete(type);
    this.page.removeEventListener(type, wrapped, options);
  }

  dispatchEvent(event: Event): boolean {
    if (paneRequestOf(event) === undefined) markPaneRequest(event, this.pane);
    return this.page.dispatchEvent(event);
  }
}

/**
 * Gives the panes inside it their own request targets over this app's. Use
 * one per pane; `focusedPane` reads which pane the person is working in.
 * With `enabled` false it passes the app's targets through unchanged, so a
 * pane that comes and goes (a phone-width window) never remounts its content.
 */
export function PaneUiEvents(props: {
  pane: string;
  focusedPane: () => string;
  enabled?: boolean | undefined;
  children?: ReactNode;
}) {
  const inherited = useContext(UiEventTargetContext);
  const pageWindow = useUiEventTarget("window");
  const pageDocument = useUiEventTarget("document");
  const { pane, focusedPane } = props;
  const enabled = props.enabled !== false;
  // An embed's one target serves as both; the pane's then does too.
  const value = useMemo(() => {
    if (!enabled) return null;
    const paneWindow = new PaneEventTarget(pageWindow, pane, focusedPane);
    return {
      window: paneWindow,
      document:
        pageDocument === pageWindow
          ? paneWindow
          : new PaneEventTarget(pageDocument, pane, focusedPane),
    };
  }, [enabled, focusedPane, pageDocument, pageWindow, pane]);
  return (
    <UiEventTargetContext.Provider value={value ?? inherited}>
      {props.children}
    </UiEventTargetContext.Provider>
  );
}
