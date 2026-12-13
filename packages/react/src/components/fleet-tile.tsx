import {
  deriveSessionDisplayTitle,
  sessionActivity,
  type ChatSession as Session,
} from "@opengeni/sdk";
import { modelDisplayName } from "@opengeni/sdk/model-display";
import { cn } from "../lib/cn";
import { formatRelativeTime } from "../lib/format";
import { sessionAdmissionBlocked, sessionDisplayStatus } from "../session-status-model";
import { SessionStatus } from "./session-status";
import { useOpenGeniText } from "../messages/runtime";

const SESSION_METADATA_TITLE_KEYS = ["title", "name"] as const;

export type FleetTileProps = {
  session: Session;
  /** Overrides the derived title (durable title, metadata, prompt preview, or safe fallback). */
  title?: string | undefined;
  /** Extra line under the title — e.g. "drift check" or the worker's task. */
  subtitle?: string | undefined;
  onOpen?: ((session: Session) => void) | undefined;
  className?: string | undefined;
};

/** Best-effort display title for a session. */
export function sessionDisplayTitle(session: Session): string {
  return deriveSessionDisplayTitle(session, { metadataKeys: SESSION_METADATA_TITLE_KEYS });
}

/**
 * One session in the fleet/manager view: title, live status, model, and
 * recency — dense but calm. Running sessions carry a breathing status dot
 * and a faint accent edge so the live ones read at a glance.
 */
export function FleetTile({ session, title, subtitle, onOpen, className }: FleetTileProps) {
  const msg = useOpenGeniText();
  const running = sessionActivity(session) === "working";
  const needsYou = session.status === "requires_action" && !sessionAdmissionBlocked(session);
  return (
    <button
      type="button"
      data-status={session.status}
      onClick={onOpen ? () => onOpen(session) : undefined}
      disabled={!onOpen}
      className={cn(
        "og-root group relative flex w-full flex-col gap-2.5 overflow-hidden rounded-og-lg border border-og-border",
        "bg-og-surface-1 p-4 text-left shadow-og-sm",
        "transition-[border-color,background-color,box-shadow,transform] duration-200 ease-og-out",
        onOpen &&
          "hover:-translate-y-px hover:border-og-border-strong hover:bg-og-surface-2 hover:shadow-og-md",
        "disabled:cursor-default",
        className,
      )}
    >
      <span
        aria-hidden
        className={cn(
          "absolute inset-y-0 left-0 w-0.5 transition-opacity duration-300",
          running
            ? "bg-og-accent opacity-100"
            : needsYou
              ? "bg-og-status-waiting opacity-100"
              : "opacity-0",
        )}
      />
      <span className="flex w-full items-start justify-between gap-3">
        <span className="line-clamp-2 min-w-0 text-og-base font-medium leading-snug text-og-fg">
          {title ?? sessionDisplayTitle(session)}
        </span>
        <SessionStatus status={sessionDisplayStatus(session)} size="sm" className="mt-px" />
      </span>
      {subtitle ? (
        <span className="line-clamp-1 text-og-sm text-og-fg-muted">{subtitle}</span>
      ) : null}
      <span className="mt-auto flex w-full items-center gap-2 text-og-xs text-og-fg-subtle">
        <span className="font-og-mono">{session.id.slice(0, 8)}</span>
        <span aria-hidden>·</span>
        <span className="truncate">{modelDisplayName(session.model)}</span>
        <span className="ml-auto shrink-0" title={session.updatedAt}>
          {formatRelativeTime(msg, session.updatedAt)}
        </span>
      </span>
    </button>
  );
}
