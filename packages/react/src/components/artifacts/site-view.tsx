import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import type { SiteViewer } from "@opengeni/sdk";

import { loadSiteSnapshot } from "../../sites-ui";
import {
  ArtifactLoading,
  ArtifactProblem,
  artifactLoadErrorView,
  useArtifactLabels,
} from "./artifact-chrome";
import { cn } from "../../lib/cn";
import { ArtifactSandbox } from "./artifact-sandbox";
import type { SiteLiveState } from "./artifact-sandbox";
import type { SiteSnapshotClient, SiteToolBridgeFactory } from "./chat-interactive-block";
import { useOpenGeniText } from "../../messages/runtime";

type Snapshot = Awaited<ReturnType<typeof loadSiteSnapshot>>;

export type SiteViewProps = {
  client: SiteSnapshotClient;
  workspaceId: string;
  siteId: string;
  /** Host-owned Site API access. Omit it and the Site renders without workspace tools. */
  toolBridge?: SiteToolBridgeFactory | undefined;
  /** Who is viewing, answered to the Site's `site.viewer`. */
  viewer?: SiteViewer | undefined;
  /**
   * The Site's own address (`/admin?tab=2`), answered to `site.location`;
   * with `onSiteLocationChange` the host keeps it, for example in its URL.
   * Omit both and the view keeps it itself, starting at `/`.
   */
  siteLocation?: string | undefined;
  /** The Site moved itself with `site.navigate`. */
  onSiteLocationChange?: ((href: string, options: { replace: boolean }) => void) | undefined;
  theme?: "light" | "dark" | undefined;
  /** Shown instead of the archived notice; the console links to its full page. */
  archivedMessage?: string | undefined;
  /** Show the Site title in the frame bar; hide it under a host header that already does. */
  showTitle?: boolean | undefined;
  /** Wraps the visible title (a host's menu on it); see ArtifactSandbox. */
  renderTitle?: ((title: ReactElement) => ReactNode) | undefined;
  /** Loading copy; defaults to "Loading Site…". */
  loadingLabel?: string | undefined;
  /** Called with the loaded title, for a host header. */
  onTitle?: ((title: string) => void) | undefined;
  /** Hide the frame toolbar under a host header that draws reload and full screen. */
  showToolbar?: boolean | undefined;
  /**
   * Whether the Site on screen is current, for a host header drawn instead of
   * the frame toolbar: `updating` while a newer version loads, `reconnecting`
   * while new versions can't be checked, and undefined until it has loaded.
   */
  onLiveStateChange?: ((state: SiteLiveState | undefined) => void) | undefined;
  /**
   * Replaces the toolbar's "Live" indicator, for example with a link to the
   * published Site; `null` shows nothing there. Omit it for the default.
   */
  liveStatus?: ReactNode | undefined;
  /** Reload the Site whenever this changes. */
  reloadToken?: number | undefined;
  /**
   * The Site's current version as the host last read it, for a host that
   * watches the Site for new versions. When it differs from the version
   * shown, the view loads it and the Site reloads in place; the version on
   * screen stays until the new one has loaded.
   */
  versionId?: string | null | undefined;
  /**
   * Whether the host's watch for new versions is working: `live` (the
   * default once `versionId` is given) or `reconnecting`. With it, the frame's
   * Live label tells the truth: Live, Updating while a new version loads, or
   * Reconnecting. Without `versionId` or this, the label stays as before.
   */
  watch?: "live" | "reconnecting" | undefined;
  /** Drawn instead of the version badge, for example a version history menu. */
  versionControl?: ReactNode | undefined;
  /**
   * The toolbar's first control, for example a Back to the page the Site was
   * opened from. It shows while the Site loads or can't be shown, too.
   */
  toolbarStart?: ReactNode | undefined;
  /** Host-controlled full screen; omit to let the frame manage it. */
  fullScreen?: boolean | undefined;
  onFullScreenChange?: ((fullScreen: boolean) => void) | undefined;
  className?: string | undefined;
  /**
   * Open the way a page of the app opens: the last copy seen in this tab is
   * drawn at once (and refreshed behind it), and loading is a quiet blank
   * canvas instead of a "Loading" card.
   */
  instant?: boolean | undefined;
};

/**
 * A published Site filling its container: the console's session dock and an
 * embedding host's artifact viewer render the same view.
 */
// The last copy of each Site seen in this tab, per client (so another
// account never sees it), for `instant` views.
const SNAPSHOT_CACHE_LIMIT = 8;
const snapshotCaches = new WeakMap<object, Map<string, Snapshot>>();

function cachedSnapshot(client: object, key: string): Snapshot | null {
  return snapshotCaches.get(client)?.get(key) ?? null;
}

function forgetSnapshot(client: object, key: string) {
  snapshotCaches.get(client)?.delete(key);
}

/** The Site is gone or this person may no longer open it. */
function accessLost(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 403 || status === 404;
}

function rememberSnapshot(client: object, key: string, snapshot: Snapshot) {
  let cache = snapshotCaches.get(client);
  if (!cache) snapshotCaches.set(client, (cache = new Map()));
  cache.delete(key);
  cache.set(key, snapshot);
  while (cache.size > SNAPSHOT_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
}

export function SiteView({
  client,
  workspaceId,
  siteId,
  toolBridge,
  viewer,
  siteLocation,
  onSiteLocationChange,
  theme,
  archivedMessage,
  showTitle = true,
  renderTitle,
  loadingLabel,
  onTitle,
  showToolbar,
  onLiveStateChange,
  liveStatus,
  reloadToken,
  versionId,
  watch,
  versionControl,
  toolbarStart,
  fullScreen,
  onFullScreenChange,
  className,
  instant = false,
}: SiteViewProps) {
  const t = useOpenGeniText();
  const labels = useArtifactLabels();
  const cacheKey = `${workspaceId}/${siteId}`;
  const [snapshot, setSnapshot] = useState<Snapshot | null>(() =>
    instant ? cachedSnapshot(client, cacheKey) : null,
  );
  const [error, setError] = useState<unknown>(null);
  // A newer version is loading (or failed to) behind the one on screen.
  const [refresh, setRefresh] = useState<"idle" | "loading" | "failed">("idle");
  const readAbort = useRef<AbortController | null>(null);
  // Failed background loads in a row, for the wait before the next try.
  const [failures, setFailures] = useState(0);
  const onTitleRef = useRef(onTitle);
  onTitleRef.current = onTitle;
  const load = useCallback(
    async (background = false) => {
      readAbort.current?.abort();
      const abort = new AbortController();
      readAbort.current = abort;
      try {
        if (background) setRefresh("loading");
        else setError(null);
        const next = await loadSiteSnapshot(client, workspaceId, siteId, {
          signal: abort.signal,
          includeArchivedContent: true,
        });
        if (abort.signal.aborted) return;
        rememberSnapshot(client, `${workspaceId}/${siteId}`, next);
        setSnapshot(next);
        setError(null);
        setRefresh("idle");
        setFailures(0);
        onTitleRef.current?.(next.detail.artifact.title);
      } catch (nextError) {
        if (abort.signal.aborted) return;
        // A failed update keeps the version on screen; the label says so.
        // Losing access doesn't: a copy shown from the cache goes away.
        if (background && !accessLost(nextError)) {
          setRefresh("failed");
          setFailures((count) => count + 1);
        } else {
          forgetSnapshot(client, `${workspaceId}/${siteId}`);
          setSnapshot(null);
          setRefresh("idle");
          setError(nextError);
        }
      }
    },
    [client, siteId, workspaceId],
  );
  const instantRef = useRef(instant);
  instantRef.current = instant;
  useEffect(() => {
    const cached = instantRef.current ? cachedSnapshot(client, `${workspaceId}/${siteId}`) : null;
    setSnapshot(cached);
    setRefresh("idle");
    void load(cached !== null);
    return () => readAbort.current?.abort();
  }, [client, load, siteId, workspaceId]);
  const content = snapshot?.content;
  const shownVersion = content?.versionId ?? null;
  // Follow the host's current version once something is on screen. Only a
  // change of `versionId` asks again, so a host that read an older version
  // than the one shown never makes the view load in a loop.
  const loaded = snapshot !== null;
  const shownRef = useRef(shownVersion);
  shownRef.current = shownVersion;
  useEffect(() => {
    if (!loaded || !versionId || versionId === shownRef.current) return;
    void load(true);
  }, [load, loaded, versionId]);
  // A failed update tries again, waiting longer each time (up to 30 s), until
  // the version on screen is the host's or the host moves on to another. A
  // hidden tab waits and tries once it is shown again.
  useEffect(() => {
    if (refresh !== "failed" || !versionId || versionId === shownRef.current) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      const onVisible = () => {
        if (document.visibilityState === "visible") void load(true);
      };
      document.addEventListener("visibilitychange", onVisible);
      return () => document.removeEventListener("visibilitychange", onVisible);
    }
    const delay = Math.min(30_000, 2_000 * 2 ** Math.max(0, failures - 1));
    const timer = setTimeout(() => void load(true), delay);
    return () => clearTimeout(timer);
  }, [failures, load, refresh, versionId]);
  const bridge = useMemo(
    () =>
      content
        ? toolBridge?.({
            artifactId: siteId,
            siteVersionId: content.versionId,
            requestedTools: content.requestedTools,
          })
        : undefined,
    [content, siteId, toolBridge],
  );
  const archived = snapshot?.detail.artifact.status === "archived";
  const liveState: SiteLiveState | undefined =
    !content || archived || error || (versionId === undefined && watch === undefined)
      ? undefined
      : refresh === "loading" || (versionId && versionId !== shownVersion && refresh !== "failed")
        ? "updating"
        : watch === "reconnecting" || refresh === "failed"
          ? "reconnecting"
          : "live";
  const onLiveStateChangeRef = useRef(onLiveStateChange);
  onLiveStateChangeRef.current = onLiveStateChange;
  useEffect(() => onLiveStateChangeRef.current?.(liveState), [liveState]);
  // Without the Site there is no toolbar, but its first control stays, so a
  // Back never disappears while the Site loads or fails.
  const withStart = (state: ReactNode) =>
    toolbarStart ? (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex min-h-12 shrink-0 items-center border-b border-og-border/80 px-3 sm:px-4">
          {toolbarStart}
        </div>
        {state}
      </div>
    ) : (
      state
    );
  if (error)
    return withStart(
      <ArtifactProblem
        view={artifactLoadErrorView(t, error, "site", labels)}
        onRetry={() => void load()}
      />,
    );
  if (!snapshot || !content)
    return withStart(
      instant ? (
        <div
          role="status"
          aria-label={loadingLabel ?? labels.loadingSite}
          className={cn("min-h-0 flex-1", theme === "dark" ? "bg-og-canvas" : "bg-white")}
        />
      ) : (
        <ArtifactLoading label={loadingLabel ?? labels.loadingSite} />
      ),
    );
  if (archived)
    return withStart(
      <div className="p-4 text-sm text-og-fg-muted">{archivedMessage ?? labels.siteArchived}</div>,
    );
  return (
    <ArtifactSandbox
      html={content.html}
      title={snapshot.detail.artifact.title}
      showTitle={showTitle}
      {...(renderTitle ? { renderTitle } : {})}
      versionLabel={
        !versionControl && snapshot.detail.artifact.currentVersion
          ? t("artifacts.siteView.vRevision", {
              revision: snapshot.detail.artifact.currentVersion.revision,
            })
          : undefined
      }
      headerControls={versionControl}
      {...(toolbarStart ? { toolbarStart } : {})}
      liveState={liveState}
      toolBridge={bridge}
      viewer={viewer}
      {...(siteLocation !== undefined ? { siteLocation } : {})}
      {...(onSiteLocationChange ? { onSiteLocationChange } : {})}
      connectedToolCount={content.requestedTools.length}
      theme={theme}
      {...(showToolbar !== undefined ? { showToolbar } : {})}
      {...(liveStatus !== undefined ? { liveStatus } : {})}
      {...(reloadToken !== undefined ? { reloadToken } : {})}
      // A new version is a new page, even when its HTML is unchanged (its
      // tool bridge is bound to the version); it replaces the frame in the
      // same render as its HTML, so the Site loads once.
      frameKey={content.versionId}
      {...(fullScreen !== undefined ? { fullScreen } : {})}
      {...(onFullScreenChange ? { onFullScreenChange } : {})}
      fill
      className={className ?? "h-full rounded-none border-0"}
    />
  );
}
