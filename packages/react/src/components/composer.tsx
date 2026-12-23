import { PaperclipIcon } from "lucide-react";
import {
  type ComponentPropsWithoutRef,
  type ReactNode,
  forwardRef,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "../lib/cn";
import {
  ComposerResponsiveContext,
  type ResponsiveBasis,
} from "../lib/composer-responsive-context";
import { CommandPalette as CommandPaletteView } from "./command-palette";
import {
  ComposerContext,
  ComposerSendPresenceContext,
  useComposerController,
} from "./composer/context";
import type { ChatComposerController } from "./composer/controller";
import { mergeRefs } from "./composer/input";
import { ComposerAnnouncements } from "./composer/status";
import { TooltipProvider } from "./tooltip";

export { OPEN_WORKSTREAM_CONTROL_EVENT } from "../workstream-control-event";
export type { ResponsiveBasis } from "../lib/composer-responsive-context";
export { defaultChatComposerMessages } from "../composer-messages";
export type { ChatComposerMessages } from "../composer-messages";
export { type ChatComposerContextValue, useChatComposer } from "./composer/context";
export * from "./composer/controller";
export * from "./composer/help";
export { type ComposerInputProps, Input, Confirmation } from "./composer/input";
export {
  isHardwareKeyboardKey,
  returnAddsNewLine,
  composerKeySubmitMode,
} from "./composer/keyboard";
export * from "./composer/pasted-text";
export { RestoredResources, Attachments } from "./composer/restored-resources";
export {
  type ComposerAttachButtonProps,
  AttachButton,
  type ComposerModelPickerProps,
  ModelPicker,
  type ComposerPauseButtonProps,
  PauseButtonSlot,
  PauseButton,
  type ComposerStopButtonProps,
  StopButton,
  type ComposerSendButtonProps,
  type ComposerAlternateSendButtonProps,
  AlternateSendButton,
} from "./composer/run-controls";
export * from "./composer/send-button";
export {
  type ComposerFooterProps,
  Footer,
  type ComposerControlsProps,
  Controls,
  type ComposerHintProps,
  Hint,
  type ComposerActionsProps,
  Actions,
} from "./composer/slots";
export { PausedState, Status } from "./composer/status";
export * from "./composer/textarea-height";
export * from "./composer/types";

export type ComposerRootProps = Omit<ComponentPropsWithoutRef<"div">, "children"> & {
  controller: ChatComposerController;
  children: ReactNode;
  /**
   * Measurement surface for responsive composer chrome. `viewport` preserves
   * the existing breakpoint behavior; `container` responds to this root's
   * inline size and also bounds composer-owned portalled menus to it.
   */
  responsiveBasis?: ResponsiveBasis | undefined;
};

export const Root = forwardRef<HTMLDivElement, ComposerRootProps>(function ComposerRoot(
  { controller, children, className, style, responsiveBasis = "viewport", ...props },
  forwardedRef,
) {
  const responsiveRootRef = useRef<HTMLDivElement | null>(null);
  const responsiveContext = useMemo(
    () => ({ responsiveBasis, rootRef: responsiveRootRef }),
    [responsiveBasis],
  );
  const [sendCount, setSendCount] = useState(0);
  const registerSend = useCallback(() => {
    setSendCount((count) => count + 1);
    return () => setSendCount((count) => count - 1);
  }, []);
  const sendPresence = useMemo(
    () => ({ sendMounted: sendCount > 0, registerSend }),
    [sendCount, registerSend],
  );
  // Provider stays on Root so optional Radix tip surfaces (voice input) work.
  // Ordinary composer actions use native `title` via ComposerTip to avoid
  // pulling Popper into every tip hotspot.
  return (
    <ComposerContext.Provider value={controller}>
      <ComposerSendPresenceContext.Provider value={sendPresence}>
        <ComposerResponsiveContext.Provider value={responsiveContext}>
          <TooltipProvider delayDuration={300}>
            <div
              {...props}
              ref={mergeRefs(controller.rootRef, responsiveRootRef, forwardedRef)}
              data-og-composer-id={controller.id}
              data-og-responsive-basis={responsiveBasis}
              className={cn("og-root og-composer", className)}
              style={{ paddingBottom: "env(safe-area-inset-bottom)", ...style }}
            >
              {children}
              <ComposerAnnouncements />
            </div>
          </TooltipProvider>
        </ComposerResponsiveContext.Provider>
      </ComposerSendPresenceContext.Provider>
    </ComposerContext.Provider>
  );
});

export type ComposerFrameProps = ComponentPropsWithoutRef<"div">;

export const Frame = forwardRef<HTMLDivElement, ComposerFrameProps>(function ComposerFrame(
  { className, ...props },
  ref,
) {
  return <div {...props} ref={ref} className={cn("relative", className)} />;
});

export type ComposerCommandPaletteProps = { className?: string | undefined };

export function CommandPalette({ className }: ComposerCommandPaletteProps) {
  const controller = useComposerController();
  const setPaletteMounted = controller.setPaletteMounted;
  useEffect(() => {
    setPaletteMounted(true);
    return () => setPaletteMounted(false);
  }, [setPaletteMounted]);
  if (!controller.paletteEnabled) return null;
  return (
    <div className={className}>
      <CommandPaletteView
        open={controller.palette.open && controller.confirmState === null}
        items={controller.palette.items}
        highlight={controller.palette.highlight}
        onHighlight={controller.palette.setHighlight}
        onRun={(index) => {
          controller.palette.setHighlight(index);
          void controller.palette.runAt(index);
        }}
        argHintText={controller.palette.activeArgHint}
        listboxId={controller.listboxId}
        label={controller.messages.slashCommandsLabel}
        dangerLabel={controller.messages.danger}
      />
    </div>
  );
}

type OwnedSurfaceProps = "onDragOver" | "onDragLeave" | "onDrop";

export type ComposerSurfaceProps = Omit<ComponentPropsWithoutRef<"div">, OwnedSurfaceProps>;

export const Surface = forwardRef<HTMLDivElement, ComposerSurfaceProps>(function ComposerSurface(
  { className, children, ...props },
  ref,
) {
  const controller = useComposerController();
  return (
    <div
      data-og-composer-surface=""
      // Nothing to send and nothing running: a voice control styled
      // `primary="when-empty"` becomes the one filled button.
      data-og-composer-empty={
        controller.submitBlocker === "empty" && !controller.working && !controller.running
          ? ""
          : undefined
      }
      {...props}
      ref={ref}
      onDragOver={controller.attachments ? controller.handleDragOver : undefined}
      onDragLeave={controller.attachments ? controller.handleDragLeave : undefined}
      onDrop={controller.attachments ? controller.handleDrop : undefined}
      className={cn(
        // Round like a pill, yet roomy enough for nine lines of text.
        "group/og-composer relative rounded-og-composer border border-og-border/90 bg-og-surface-1 shadow-og-sm",
        "transition-[border-color,box-shadow] duration-200 ease-og-out",
        "focus-within:border-og-accent/50 focus-within:shadow-og-glow",
        controller.dragging && "border-dashed border-og-accent",
        className,
      )}
    >
      {controller.dragging ? (
        <div
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-0 z-10 flex items-center justify-center",
            "rounded-og-composer bg-og-surface-1/85 text-og-menu font-medium text-og-accent backdrop-blur-[1px]",
          )}
        >
          <span className="inline-flex items-center gap-2">
            <PaperclipIcon className="size-4" />
            {controller.messages.dropFiles}
          </span>
        </div>
      ) : null}
      {children}
    </div>
  );
});
