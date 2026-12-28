import { useLayoutEffect, useMemo } from "react";
import { ModelMark } from "../../../components/model-mark";
import { useWorkspaceSessions } from "../../../hooks/use-workspace-sessions";
import { useOpenGeni } from "../../../session-context";
import {
  type OpenedChat,
  recentSessionModelPresentation,
  recentSessionStatus,
  recentSessionsWithOpened,
  relativeTimeLabel,
  sessionRepoLabel,
} from "../../../session-list-model";
import { StatusDot } from "../../../ui/status-dot";
import { useAppContext } from "../../app-context";
import { BillingClassMark } from "../../components/billing-class-mark";
import { readChatDirectory, useChatDirectoryVersion } from "../../lib/actions/chat-directory";
import { t } from "../../lib/console-text";
import type { PickerModelRow } from "../../lib/model-policy";
import { Link } from "../../lib/navigation";
import { sessionDisplayTitle } from "../../lib/session-rename";
import { useSessionListHintRefresh } from "../../lib/use-session-list-hint-refresh";
import { useWorkspaceModelCatalog } from "../../lib/use-workspace-model-catalog";
import type { Session } from "../../types";

// ── Recent sessions — the quiet main-canvas browser the rail can't be (D4.2) ──
// A calm section below the composer: the most recent sessions as compact rows
// (status, title, provider mark + catalog model label, relative time). Reuses
// the rail's session list + the workspace model catalog so labels/marks match
// the model picker — never raw wire ids as the primary display.
export function RecentSessions({
  workspaceId,
  onShownChange,
}: {
  workspaceId: string;
  /** Whether the list shows any chat (on a phone it then replaces the heading). */
  onShownChange?: ((shown: boolean) => void) | undefined;
}) {
  const { workspaceSessionListEvent } = useOpenGeni();
  const subjectId = useAppContext().accessContext.subjectId;
  const hintsAvailable =
    workspaceSessionListEvent?.workspaceId === workspaceId && workspaceSessionListEvent.available;
  const { sessions, pinned, refresh, error } = useWorkspaceSessions({
    limit: 12,
    // Top-level conversations: sub-agents open from their parent and would
    // otherwise fill this short page in a workspace that runs many of them.
    parentSessionId: null,
    pollIntervalMs: hintsAvailable ? undefined : 30_000,
  });
  useSessionListHintRefresh(refresh, error);
  const modelCatalog = useWorkspaceModelCatalog(workspaceId);
  // The chats the person opened here lead (kept across reloads, so the pane
  // of an app that reopens often still shows them); then pins, which are
  // server-authoritative, then running and recency rows.
  const directoryVersion = useChatDirectoryVersion(subjectId);
  const opened = useMemo<OpenedChat[]>(() => {
    void directoryVersion;
    const directory = readChatDirectory(subjectId, workspaceId);
    return directory.recent.flatMap((id) => {
      const record = directory.rows.get(id);
      return record && record.workspaceId === workspaceId && !record.archived
        ? [{ id, title: record.title, openedAt: record.updatedAt }]
        : [];
    });
  }, [directoryVersion, subjectId, workspaceId]);
  const recent = useMemo(
    () => recentSessionsWithOpened(t, sessions, pinned, opened, 6),
    [opened, pinned, sessions],
  );
  const shown = recent.length > 0;
  useLayoutEffect(() => {
    onShownChange?.(shown);
  }, [onShownChange, shown]);
  useLayoutEffect(() => () => onShownChange?.(false), [onShownChange]);

  if (recent.length === 0) {
    return null;
  }

  return (
    <section data-recent-chats="">
      <h2 className="mb-1.5 px-0.5 text-og-2xs font-semibold uppercase tracking-wider text-og-fg">
        Recent chats
      </h2>
      {/* flex-col, not grid: a grid auto track grows to a nowrap row's full
          min-content width, defeating truncate and overflowing the page. */}
      <ul className="flex min-w-0 flex-col divide-y divide-og-border/60">
        {recent.map((entry) =>
          entry.kind === "session" ? (
            <RecentSessionRow
              key={entry.session.id}
              workspaceId={workspaceId}
              session={entry.session}
              catalogRows={modelCatalog.rows}
            />
          ) : (
            <OpenedChatRow key={entry.chat.id} workspaceId={workspaceId} chat={entry.chat} />
          ),
        )}
      </ul>
    </section>
  );
}

/**
 * A chat opened here that the current page of the list doesn't hold: its
 * title and when it was opened. Its status isn't known here, so the row keeps
 * the dot's place without claiming one.
 */
function OpenedChatRow({ workspaceId, chat }: { workspaceId: string; chat: OpenedChat }) {
  return (
    <li className="min-w-0">
      <Link
        to="/workspaces/$workspaceId/sessions/$sessionId"
        params={{ workspaceId, sessionId: chat.id }}
        className="group flex items-center gap-3 rounded-og-md px-1 py-2.5 transition-colors hover:bg-og-hover"
      >
        <span aria-hidden className="inline-block size-2 shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm text-og-fg group-hover:text-og-fg">
            {chat.title}
          </span>
        </span>
        <span className="shrink-0 text-og-2xs tabular-nums text-og-fg-subtle">
          {chat.openedAt > 0 ? relativeTimeLabel(t, new Date(chat.openedAt).toISOString()) : null}
        </span>
      </Link>
    </li>
  );
}

function RecentSessionRow({
  workspaceId,
  session,
  catalogRows,
}: {
  workspaceId: string;
  session: Session;
  catalogRows: readonly PickerModelRow[];
}) {
  const title = sessionDisplayTitle(session);
  const model = recentSessionModelPresentation(session.model, catalogRows);
  const repo = sessionRepoLabel(session);
  const metaBits = [model.label, repo].filter(Boolean);
  const status = recentSessionStatus(session);
  return (
    <li className="min-w-0">
      <Link
        to="/workspaces/$workspaceId/sessions/$sessionId"
        params={{ workspaceId, sessionId: session.id }}
        className="group flex items-center gap-3 rounded-og-md px-1 py-2.5 transition-colors hover:bg-og-hover"
      >
        <StatusDot tone={status.tone} pulse={status.pulse} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm text-og-fg group-hover:text-og-fg">{title}</span>
          {metaBits.length > 0 ? (
            <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-og-2xs text-og-fg-subtle">
              <ModelMark
                model={{ id: session.model, logoUrl: model.logoUrl }}
                className="size-3 text-og-fg-muted"
                fallback={
                  <BillingClassMark
                    billingClass={model.billingClass}
                    className="size-3"
                    aria-label=""
                  />
                }
              />
              <span className="truncate">{metaBits.join(" · ")}</span>
            </span>
          ) : null}
        </span>
        <span className="shrink-0 text-og-2xs tabular-nums text-og-fg-subtle">
          {relativeTimeLabel(t, session.updatedAt)}
        </span>
      </Link>
    </li>
  );
}
