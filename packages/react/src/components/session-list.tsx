import {
  deriveSessionDisplayTitle,
  type OpenGeniClient,
  type ChatSession as Session,
} from "@opengeni/sdk";
import type { ChatClient } from "@opengeni/sdk";
import { ArchiveIcon, PencilIcon, PlusIcon } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useClientConfigFlags } from "../hooks/use-client-config-flags";
import { useWorkspaceSessions } from "../hooks/use-workspace-sessions";
import { cn } from "../lib/cn";
import { formatRelativeTime } from "../lib/format";
import { useErrorMessage } from "../lib/error-message";
import { useOpenGeni, type ClientOverride } from "../session-context";
import { useOpenGeniText, type OpenGeniText } from "../messages/runtime";

export type SessionListLabels = {
  heading: string;
  newChat: string;
  empty: string;
  loading: string;
  loadMore: string;
  /** Shown in place of "Show more" after loading more chats failed. Defaults to "Retry". */
  retry?: string | undefined;
  rename: string;
  archive: string;
  /** Shown for a few seconds after archiving, before the chat's name. */
  archived: string;
  undo: string;
  save: string;
  cancel: string;
};

const DEFAULT_LABELS = (t: OpenGeniText): SessionListLabels => ({
  heading: t("sessionList.chats"),
  newChat: t("sessionList.newChat"),
  empty: t("sessionList.noChatsYet"),
  loading: t("sessionList.loadingChats"),
  loadMore: t("sessionList.showMore"),
  retry: t("sessionList.retry"),
  rename: t("sessionList.rename"),
  archive: t("sessionList.archive"),
  archived: t("sessionList.archived"),
  undo: t("sessionList.undo"),
  save: t("sessionList.save"),
  cancel: t("sessionList.cancel"),
});

/** How long the list offers Undo after archiving; the server accepts it a little longer. */
const ARCHIVE_UNDO_MS = 10_000;

export type SessionListProps = ClientOverride<ChatClient> & {
  selectedSessionId?: string | null | undefined;
  onSelect: (sessionId: string) => void;
  /** Shown as a "New chat" button when provided. */
  onNewChat?: (() => void) | undefined;
  /** Allow inline rename (`updateSession`). Defaults to true. */
  rename?: boolean | undefined;
  /**
   * Offer "Archive" (`updateSessionArchive` with `archived: true`). Archiving
   * is for everyone and needs control of the chat: the chat leaves the list,
   * Undo is offered for a few seconds, and then its content moves to
   * long-term storage for good (it stays readable). Defaults to true. An
   * older session proxy that reports `archive: false` also hides it.
   */
  archive?: boolean | undefined;
  /**
   * List only chats the signed-in person started or messaged. Defaults to
   * false: every root chat Opengeni lets them read in the workspace.
   */
  mineOnly?: boolean | undefined;
  /** Called after the selected chat was archived, so the host can move on. */
  onArchived?: ((sessionId: string) => void) | undefined;
  pageSize?: number | undefined;
  /** Change the reference to force a refetch (for example after creating a chat). */
  refreshKey?: unknown;
  labels?: Partial<SessionListLabels> | undefined;
  className?: string | undefined;
};

type ArchiveClient = Partial<Pick<ChatClient<OpenGeniClient>, "updateSessionArchive">>;

/**
 * The workspace's root chats the current user may read, newest activity
 * first. Opengeni enforces visibility; `mineOnly` narrows the list to the
 * user's own chats.
 */
export function SessionList({
  client,
  workspaceId,
  selectedSessionId,
  onSelect,
  onNewChat,
  rename = true,
  archive = true,
  mineOnly = false,
  onArchived,
  pageSize = 30,
  refreshKey,
  labels: labelOverrides,
  className,
}: SessionListProps) {
  const t = useOpenGeniText();
  const labels = { ...DEFAULT_LABELS(t), ...labelOverrides };
  const scope = { client, workspaceId };
  const context = useOpenGeni(scope);
  const [limit, setLimit] = useState(pageSize);
  const list = useWorkspaceSessions({
    ...scope,
    parentSessionId: null,
    archiveStatus: "active",
    sortBy: "updatedAt",
    limit,
    ...(mineOnly ? { mineOnly: true } : {}),
  });
  const refresh = list.refresh;
  // Show more reads a larger page. Keep the rows already shown while it loads
  // or if it fails, and say so on the control, instead of blanking the list.
  const settled = useRef({ sessions: list.sessions, limit, workspaceId });
  if (!list.loading && !list.error)
    settled.current = { sessions: list.sessions, limit, workspaceId };
  const grown = settled.current.workspaceId === workspaceId && settled.current.limit < limit;
  const growing = list.loading && grown;
  const growFailed = !list.loading && Boolean(list.error) && grown;
  const firstRefreshKey = useRef(refreshKey);
  useEffect(() => {
    if (Object.is(refreshKey, firstRefreshKey.current)) return;
    firstRefreshKey.current = refreshKey;
    void refresh();
  }, [refresh, refreshKey]);
  const [editing, setEditing] = useState<{ id: string; title: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ cause: unknown } | null>(null);
  const [undoable, setUndoable] = useState<{ id: string; title: string } | null>(null);
  useEffect(() => {
    if (!undoable) return;
    const timer = setTimeout(() => setUndoable(null), ARCHIVE_UNDO_MS);
    return () => clearTimeout(timer);
  }, [undoable]);
  const formatError = useErrorMessage();
  const archiveClient = context.client as unknown as ArchiveClient;
  // An older session proxy with `archive: false` reports it; hide what would fail.
  const config = useClientConfigFlags(context.client as never);
  const canArchive =
    archive && config.archive && typeof archiveClient.updateSessionArchive === "function";

  const run = async (id: string, action: () => Promise<unknown>) => {
    setBusy(id);
    setError(null);
    try {
      await action();
      await list.refresh();
    } catch (cause) {
      setError({ cause });
    } finally {
      setBusy(null);
    }
  };

  const saveTitle = (event: FormEvent) => {
    event.preventDefault();
    const current = editing;
    if (!current) return;
    const title = current.title.trim();
    setEditing(null);
    if (!title) return;
    void run(current.id, () =>
      context.client.updateSession(context.workspaceId, current.id, { title }),
    );
  };

  const archiveSession = (session: Session, title: string) =>
    void run(session.id, async () => {
      await archiveClient.updateSessionArchive!(context.workspaceId, session.id, {
        archived: true,
      });
      setUndoable({ id: session.id, title });
      onArchived?.(session.id);
    });

  const undoArchive = (target: { id: string; title: string }) => {
    setUndoable(null);
    void run(target.id, () =>
      archiveClient.updateSessionArchive!(context.workspaceId, target.id, { archived: false }),
    );
  };

  const sessions = growing || growFailed ? settled.current.sessions : list.sessions;
  return (
    <nav
      className={cn("flex min-h-0 min-w-0 flex-col gap-1 text-og-fg", className)}
      aria-label={labels.heading}
      data-og-session-list=""
    >
      <div className="flex items-center justify-between gap-2 px-2 pb-1 pt-2">
        <h2 className="text-og-sm font-semibold text-og-fg-muted">{labels.heading}</h2>
        {onNewChat ? (
          <button
            type="button"
            onClick={onNewChat}
            className="inline-flex items-center gap-1 rounded-og-md px-2 py-1 text-og-control text-og-fg hover:bg-og-surface-2"
            data-og-new-chat=""
          >
            <PlusIcon className="size-3.5" aria-hidden />
            {labels.newChat}
          </button>
        ) : null}
      </div>
      {error || (list.error && !growFailed) ? (
        <p role="alert" className="px-2 text-og-xs text-og-status-failed">
          {formatError(error ? error.cause : list.error)}
        </p>
      ) : null}
      {undoable ? (
        <p
          role="status"
          className="flex min-w-0 items-center gap-2 px-2 text-og-xs text-og-fg-muted"
          data-og-archive-undo=""
        >
          <span className="min-w-0 truncate">
            {labels.archived} “{undoable.title}”
          </span>
          <button
            type="button"
            onClick={() => undoArchive(undoable)}
            className="shrink-0 rounded-og-md px-1.5 py-0.5 font-medium text-og-fg hover:bg-og-surface-2"
          >
            {labels.undo}
          </button>
        </p>
      ) : null}
      <ul className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-1 pb-2">
        {list.loading && sessions.length === 0 ? (
          <li className="px-2 py-2 text-og-xs text-og-fg-subtle">{labels.loading}</li>
        ) : null}
        {!list.loading && !list.error && sessions.length === 0 ? (
          <li className="px-2 py-2 text-og-xs text-og-fg-subtle">{labels.empty}</li>
        ) : null}
        {sessions.map((session) => {
          const selected = session.id === selectedSessionId;
          const title = deriveSessionDisplayTitle(session);
          if (editing?.id === session.id) {
            return (
              <li key={session.id}>
                <form onSubmit={saveTitle} className="flex items-center gap-1 px-1 py-1">
                  <input
                    aria-label={labels.rename}
                    value={editing.title}
                    maxLength={200}
                    autoFocus
                    onChange={(event) => setEditing({ id: session.id, title: event.target.value })}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") setEditing(null);
                    }}
                    className="min-w-0 flex-1 rounded-og-md border border-og-border bg-og-bg px-2 py-1 text-og-sm text-og-fg"
                  />
                  <button
                    type="submit"
                    className="rounded-og-md px-2 py-1 text-og-xs text-og-fg hover:bg-og-surface-2"
                  >
                    {labels.save}
                  </button>
                </form>
              </li>
            );
          }
          return (
            <li key={session.id} className="group relative">
              <button
                type="button"
                onClick={() => onSelect(session.id)}
                aria-current={selected ? "true" : undefined}
                disabled={busy === session.id}
                className={cn(
                  "flex w-full min-w-0 flex-col items-start rounded-og-md px-2 py-1.5 text-left",
                  selected ? "bg-og-surface-2" : "hover:bg-og-surface-1",
                )}
                data-og-session-row=""
              >
                <span className="w-full truncate pr-12 text-og-sm text-og-fg">{title}</span>
                <span className="text-og-xs text-og-fg-subtle">
                  {formatRelativeTime(t, session.updatedAt)}
                </span>
              </button>
              <span className="absolute right-1 top-1.5 hidden gap-0.5 group-focus-within:flex group-hover:flex pointer-coarse:flex">
                {rename ? (
                  <button
                    type="button"
                    aria-label={`${labels.rename}: ${title}`}
                    onClick={() => setEditing({ id: session.id, title: session.title ?? title })}
                    className="rounded-og-md p-1 text-og-fg-subtle hover:bg-og-surface-3 hover:text-og-fg"
                  >
                    <PencilIcon className="size-3.5" aria-hidden />
                  </button>
                ) : null}
                {canArchive ? (
                  <button
                    type="button"
                    aria-label={`${labels.archive}: ${title}`}
                    onClick={() => archiveSession(session, title)}
                    className="rounded-og-md p-1 text-og-fg-subtle hover:bg-og-surface-3 hover:text-og-fg"
                  >
                    <ArchiveIcon className="size-3.5" aria-hidden />
                  </button>
                ) : null}
              </span>
            </li>
          );
        })}
        {list.nextCursor || growing || growFailed ? (
          <li>
            {growFailed ? (
              <p role="alert" className="px-2 pt-1 text-og-xs text-og-status-failed">
                {formatError(list.error)}
              </p>
            ) : null}
            <button
              type="button"
              disabled={growing}
              // After a failed read the same control retries it.
              onClick={() =>
                growFailed ? void refresh() : setLimit((current) => current + pageSize)
              }
              className="w-full rounded-og-md px-2 py-1.5 text-left text-og-xs text-og-fg-muted hover:bg-og-surface-1 disabled:hover:bg-transparent"
            >
              {growing
                ? labels.loading
                : growFailed
                  ? (labels.retry ?? t("sessionList.retry"))
                  : labels.loadMore}
            </button>
          </li>
        ) : null}
      </ul>
    </nav>
  );
}
