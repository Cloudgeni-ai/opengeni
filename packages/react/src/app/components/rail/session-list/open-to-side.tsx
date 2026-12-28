import { type ComponentPropsWithoutRef, type MouseEvent, type ReactNode, forwardRef } from "react";
import { analyticsAction } from "../../../../ui/analytics-actions";
import { useAppContext } from "../../../app-context";
import { useActionShortcut } from "../../../lib/actions/actions-provider";
import { currentPlatform } from "../../../lib/actions/chords";
import { requestCreateComposerFocus } from "../../../lib/create-composer-focus";
import { Link, useRouterState } from "../../../lib/navigation";
import { railRouteSelection } from "../../../lib/routes";
import type { RailSession as Session } from "../../../lib/session-list-entry";
import { useSessionUiFeature } from "../../../lib/session-ui-features";
import { useUiEventTarget } from "../../../lib/ui-events";
import { useOpenToSideAction } from "../../../lib/workbench";
import { useRail } from "../rail-context";

/** True when the browser should own navigation (new tab / window / modified click). */
export function isModifiedNavigationClick(
  event: Pick<MouseEvent, "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "button">,
): boolean {
  return event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0;
}

/** "Open to the side" (⌥-click) for a chat, where the app can show two side by side. */
export function useOpenToSide(session: Session): (() => void) | null {
  const action = useOpenToSideAction();
  const feature = useSessionUiFeature("workbench");
  const rail = useRail();
  // The chat already open on the page has nowhere else to go.
  const onPage = useRouterState({
    select: (state): boolean => railRouteSelection(state.location).sessionId === session.id,
  });
  if (!action?.available || !feature || rail.isMobile || session.archived || onPage) return null;
  return () => action.openToSide({ workspaceId: session.workspaceId, sessionId: session.id });
}

/** Whether a click on a chat row asks to open it to the side (⌥-click). */
export function isOpenToSideClick(
  event: Pick<MouseEvent, "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "button">,
): boolean {
  return event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.button === 0;
}

export const OPEN_TO_SIDE_KEYS = currentPlatform() === "mac" ? "⌥ Click" : "Alt+Click";

/**
 * Composer / sessions-index entry — real link so Cmd/Ctrl-click opens a new tab.
 * It takes anchor props and a ref, so a tooltip trigger or `Button asChild` can
 * wrap it.
 */
export const NewSessionLink = /* @__PURE__ */ forwardRef<
  HTMLAnchorElement,
  Omit<ComponentPropsWithoutRef<"a">, "href" | "children"> & {
    channelId?: string | null | undefined;
    children: ReactNode;
  }
>(function NewSessionLink({ channelId, children, onClick, ...anchor }, ref) {
  const windowEvents = useUiEventTarget("window");
  const newChatShortcut = useActionShortcut("chat.new");
  const rail = useRail();
  const context = useAppContext();
  return (
    <Link
      {...anchor}
      ref={ref}
      to="/workspaces/$workspaceId/sessions"
      params={{ workspaceId: rail.workspaceId }}
      search={channelId === undefined ? {} : { channelId: channelId ?? "default" }}
      aria-keyshortcuts={newChatShortcut?.ariaKeys}
      {...analyticsAction("new_session")}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented) return;
        if (isModifiedNavigationClick(event)) return;
        context.resetSessionView();
        rail.setDrawerOpen(false);
        // Same-route Link may not remount the index or rerun search-keyed effects.
        queueMicrotask(() => requestCreateComposerFocus(windowEvents, channelId));
      }}
    >
      {children}
    </Link>
  );
});
