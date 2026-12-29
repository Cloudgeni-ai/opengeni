import {
  CopyIcon,
  LinkIcon,
  Maximize2Icon,
  MoreHorizontalIcon,
  PinIcon,
  PinOffIcon,
  RefreshCwIcon,
  Settings2Icon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useArtifactLabels } from "../../../components/artifacts/artifact-chrome";
import { userErrorText } from "../../../ui/api-error";
import { Button } from "../../../ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "../../../ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../../ui/dropdown-menu";
import { useAppContext } from "../../app-context";
import { updatePin } from "../../lib/app-pins";
import { Link } from "../../lib/navigation";
import { hasWorkspacePermission } from "../../lib/permissions";
import { toast } from "../../lib/toast";
import { useSiteActions } from "./site-actions";

/** Right-click the Site's title: copy it or the Site's address. */
export function SiteTitleMenu({
  workspaceId,
  origin,
  children,
}: {
  workspaceId: string;
  origin: { siteId: string; title: string };
  children: ReactNode;
}) {
  const site = useSiteActions(workspaceId, origin);
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="min-w-40" data-site-title-menu="">
        <ContextMenuItem onSelect={site.copyTitle}>
          <CopyIcon className="size-4" />
          Copy title
        </ContextMenuItem>
        <ContextMenuItem onSelect={site.copyLink}>
          <LinkIcon className="size-4" />
          Copy app link
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** Both app routes move their menu into the frame. Return focus to this
 * app's trigger, even in the window bar or with other apps kept open. */
export function useSiteFullScreen(active: boolean) {
  const [open, setFullScreen] = useState(false);
  const fullScreen = active && open;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const wasFullScreen = useRef(false);
  useEffect(() => {
    if (!active) setFullScreen(false);
    else if (wasFullScreen.current && !fullScreen) triggerRef.current?.focus();
    wasFullScreen.current = fullScreen;
  }, [active, fullScreen]);
  return { fullScreen, setFullScreen, triggerRef };
}

/**
 * The app's one pin, as in Apps: null for someone who can't publish, or while
 * it isn't known whether the app is pinned (`pinned` undefined).
 */
export function useAppPin(
  workspaceId: string,
  appId: string,
  pinned: boolean | undefined,
): { pinned: boolean; busy: boolean; toggle: () => void } | null {
  const { client, accessContext } = useAppContext();
  const [busy, setBusy] = useState(false);
  if (
    pinned === undefined ||
    !hasWorkspacePermission(accessContext, workspaceId, "artifacts:publish")
  )
    return null;
  const toggle = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await updatePin(client, workspaceId, { kind: "site", id: appId }, !pinned);
      toast(pinned ? "App unpinned" : "App pinned");
    } catch (error) {
      toast.error(pinned ? "Couldn't unpin app" : "Couldn't pin app", {
        description: userErrorText(error),
      });
    } finally {
      setBusy(false);
    }
  };
  return { pinned, busy, toggle: () => void toggle() };
}

export function SiteActionsMenu({
  workspaceId,
  origin,
  pinned,
  hasVersion,
  onReload,
  screen,
}: {
  workspaceId: string;
  origin: { siteId: string; title: string };
  /** The app's pin as last read; undefined leaves Pin out. */
  pinned: boolean | undefined;
  hasVersion: boolean;
  onReload: () => void;
  screen: ReturnType<typeof useSiteFullScreen>;
}) {
  const site = useSiteActions(workspaceId, origin, { hasVersion });
  const pin = useAppPin(workspaceId, origin.siteId, pinned);
  const labels = useArtifactLabels();
  return (
    <span data-site-actions-root="" className="contents">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            ref={screen.triggerRef}
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="More app actions"
            title="More"
            data-site-actions-menu=""
            className="size-8 rounded-og-md text-og-fg-muted hover:text-og-fg pointer-coarse:size-11"
          >
            <MoreHorizontalIcon aria-hidden="true" className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          {!screen.fullScreen ? (
            <DropdownMenuItem onSelect={() => screen.setFullScreen(true)}>
              <Maximize2Icon aria-hidden="true" />
              {labels.openFullScreen}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem onSelect={onReload}>
            <RefreshCwIcon aria-hidden="true" />
            {labels.reloadSite}
          </DropdownMenuItem>
          {pin ? (
            <DropdownMenuItem disabled={pin.busy} onSelect={pin.toggle}>
              {pin.pinned ? <PinOffIcon aria-hidden="true" /> : <PinIcon aria-hidden="true" />}
              {pin.pinned ? "Unpin" : "Pin"}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem asChild>
            <Link {...site.details} state={{ artifactDetailFromSite: origin.siteId }}>
              <Settings2Icon aria-hidden="true" />
              Settings
            </Link>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}
