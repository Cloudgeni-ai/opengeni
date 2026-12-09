import { PaperclipIcon, PlusIcon } from "lucide-react";
import {
  Suspense,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ComponentType,
} from "react";

import type {
  ComposerMobilePlusPanel as ComposerMobilePlusPanelType,
  ComposerPlusProps,
  Panel,
} from "./composer-mobile-plus-panel";
import { Button } from "../../ui/button";
import { COMPOSER_MENU_PANEL_CLASS } from "../../ui/composer-menu";
import { Dialog } from "../../ui/dialog";
import { MENU_NOTE_CLASS } from "../../ui/menu-styles";
import {
  ComposerMenuRowsSkeleton,
  lazyComposerPanel,
  preloadComposerMenuPanels,
} from "../../ui/composer-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../../ui/dropdown-menu";
import { useSimplifiedInterface } from "../lib/simplified-interface";

export type { ComposerPlusProps, Panel as ComposerPlusPanel } from "./composer-mobile-plus-panel";

type PanelProps = ComponentProps<typeof ComposerMobilePlusPanelType>;

/** The "+" menu itself: rendered at once when "+" opens after the preload. */
const LazyComposerPanel = lazyComposerPanel<PanelProps>(() =>
  import("./composer-mobile-plus-panel")
    .then((module) => module.ComposerMobilePlusPanel)
    .catch(() => ComposerPanelLoadFailed as ComponentType<PanelProps>),
);

/** The "+" menu and every drill-in body, loaded before the first open. */
function preloadComposerMenus() {
  preloadComposerMenuPanels();
}

function ComposerPanelNotice(props: ComposerPlusProps & { failed?: boolean | undefined }) {
  return (
    <DropdownMenuContent
      align="start"
      side={props.menuSide ?? (props.expandedPanelPresentation === "dialog" ? "bottom" : "top")}
      sideOffset={8}
      collisionPadding={12}
      className={COMPOSER_MENU_PANEL_CLASS}
    >
      {props.failed ? (
        <p role="alert" className={MENU_NOTE_CLASS}>
          Composer actions could not be loaded.
        </p>
      ) : (
        <ComposerMenuRowsSkeleton rows={4} label="Loading composer actions" />
      )}
      {props.failed ? (
        <Button type="button" size="sm" onClick={() => window.location.reload()}>
          Reload
        </Button>
      ) : null}
    </DropdownMenuContent>
  );
}

function ComposerPanelLoadFailed(props: ComposerPlusProps) {
  return <ComposerPanelNotice {...props} failed />;
}

type ComposerMobilePlusProps = ComposerPlusProps & {
  /** Opens the menu on one panel, for example from the capabilities chip. */
  openRequest?: { panel: Panel; nonce: number } | undefined;
};

/**
 * The composer's "+". The simplified interface has one action left there, so
 * it shows that action as a button instead of a menu with a single row.
 */
export function ComposerMobilePlus(props: ComposerMobilePlusProps) {
  const { simplified } = useSimplifiedInterface();
  if (!simplified) return <ComposerActionsMenu {...props} />;
  return props.fileUploadsEnabled ? <ComposerAttachButton disabled={props.disabled} /> : null;
}

/** Opens the composer's own file picker, like "+" > Add photos & files. */
function ComposerAttachButton(props: { disabled?: boolean | undefined }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      disabled={props.disabled}
      aria-label="Add photos & files"
      title="Add photos & files"
      onClick={(event) => {
        event.currentTarget
          .closest<HTMLElement>("[data-og-composer-id]")
          ?.querySelector<HTMLInputElement>("[data-og-composer-attach]")
          ?.click();
      }}
      className="size-8 pointer-coarse:size-11 shrink-0 rounded-full text-fg-muted hover:text-fg"
    >
      <PaperclipIcon className="size-4" />
    </Button>
  );
}

/** Keep the composer trigger/state eager; load its optional menu only when opened. */
function ComposerActionsMenu(props: ComposerMobilePlusProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogFocusOwnerRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState<Panel>("root");
  const openNonce = props.openRequest?.nonce;
  useEffect(() => {
    if (openNonce === undefined || !props.openRequest) return;
    setPanel(props.openRequest.panel);
    setOpen(true);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- react to a new request only
  }, [openNonce]);
  // Warm the menus once the composer is idle, so "+" never opens onto a load.
  useEffect(() => {
    const idleWindow = window as Window & {
      requestIdleCallback?: ((run: () => void) => number) | undefined;
      cancelIdleCallback?: ((handle: number) => void) | undefined;
    };
    if (idleWindow.requestIdleCallback && idleWindow.cancelIdleCallback) {
      const handle = idleWindow.requestIdleCallback(preloadComposerMenus);
      return () => idleWindow.cancelIdleCallback?.(handle);
    }
    const handle = window.setTimeout(preloadComposerMenus, 1500);
    return () => window.clearTimeout(handle);
  }, []);
  // The usage limit panel holds a text field, which a menu cannot contain, so
  // it always opens as a dialog.
  const dialogOpen =
    open &&
    panel !== "root" &&
    (panel === "usage-limit" ||
      (panel !== "tools" &&
        panel !== "more" &&
        panel !== "capabilities" &&
        panel !== "settings" &&
        panel !== "visibility" &&
        props.expandedPanelPresentation === "dialog"));
  // The retired menu's deferred callback must observe the current owner,
  // including after the lazy panel has changed presentation or unmounted.
  dialogFocusOwnerRef.current = dialogOpen;

  return (
    <Dialog
      open={dialogOpen}
      onOpenChange={(next) => {
        if (!next) {
          setOpen(false);
          setPanel("root");
        }
      }}
    >
      <DropdownMenu
        open={open && !dialogOpen}
        onOpenChange={(next) => {
          if (dialogOpen) return;
          setOpen(next);
          if (!next) setPanel("root");
        }}
      >
        <DropdownMenuTrigger asChild>
          <Button
            ref={triggerRef}
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={props.disabled}
            aria-label="More composer actions"
            onPointerEnter={preloadComposerMenus}
            onFocus={preloadComposerMenus}
            className="size-8 pointer-coarse:size-11 shrink-0 rounded-full text-fg-muted hover:text-fg"
          >
            <PlusIcon className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        {open ? (
          <Suspense fallback={<ComposerPanelNotice {...props} />}>
            <LazyComposerPanel
              {...props}
              triggerRef={triggerRef}
              panel={panel}
              setPanel={setPanel}
              setOpen={setOpen}
              dialogOpen={dialogOpen}
              dialogFocusOwnerRef={dialogFocusOwnerRef}
            />
          </Suspense>
        ) : null}
      </DropdownMenu>
    </Dialog>
  );
}
