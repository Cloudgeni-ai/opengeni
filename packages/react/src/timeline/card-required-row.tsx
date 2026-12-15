import { CircleSlashIcon } from "lucide-react";
import { createContext, useContext, type ReactNode } from "react";

import { cn } from "../lib/cn";
import { useOpenGeniText } from "../messages/runtime";
import { useEntranceAnimation } from "./entrance";
import type { NoticeItem } from "./types";

/**
 * How a host shows the step a person takes when the agent was refused for a
 * missing verified card. A host that can take the card (the web app) renders
 * its own Add a card row; without one, the timeline only says the sandbox is
 * unavailable, because the reader may not be able to add a card at all.
 */
export type CardRequiredPresentation = {
  render?: ((item: NoticeItem) => ReactNode) | undefined;
};

const CardRequiredPresentationContext = createContext<CardRequiredPresentation>({});

export function CardRequiredPresentationProvider({
  children,
  ...presentation
}: CardRequiredPresentation & { children: ReactNode }) {
  return (
    <CardRequiredPresentationContext.Provider value={presentation}>
      {children}
    </CardRequiredPresentationContext.Provider>
  );
}

/**
 * The agent could not start a sandbox or browser because the organization has
 * no verified card. It stays outside the folded work row, at the step that was
 * refused, so the person sees what to do without asking.
 */
export function CardRequiredRow({ item }: { item: NoticeItem }) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const { render } = useContext(CardRequiredPresentationContext);
  const hosted = render?.(item);
  if (hosted !== undefined && hosted !== null) return <>{hosted}</>;
  return (
    <div
      className={cn(
        enter && "animate-og-enter",
        "flex items-start gap-2.5 rounded-og-md border border-og-status-waiting/35 bg-og-status-waiting/8 px-3.5 py-2.5 text-og-menu text-og-fg",
      )}
      role="status"
      data-og-card-required=""
    >
      {/* Not the card glyph: this row offers no payment step, and that glyph
          loads only with the payment surfaces, never with a chat. */}
      <CircleSlashIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-og-status-waiting" />
      <p className="min-w-0 flex-1">{t("lib.format.sandboxUnavailableInApp")}</p>
    </div>
  );
}
