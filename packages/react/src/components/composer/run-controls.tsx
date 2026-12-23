import type { ClientModel } from "@opengeni/sdk";
import { LoaderCircleIcon, PaperclipIcon, PauseIcon, SquareIcon } from "lucide-react";
import { type ButtonHTMLAttributes, type ReactNode, forwardRef, useContext } from "react";
import { cn } from "../../lib/cn";
import { useOpenGeniText } from "../../messages/runtime";
import type { PickerModelRow } from "../../model-policy";
import { ComposerTip } from "../attachment-chips";
import { ModelPolicyPicker } from "../model-policy-picker";
import { ComposerSendPresenceContext, useComposerController } from "./context";
import type { ChatComposerController } from "./controller";
import { mergeRefs } from "../../lib/refs";

type OwnedButtonProps = "type" | "onClick" | "disabled";

export type ComposerAttachButtonProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  OwnedButtonProps
> & {
  accept?: string | undefined;
  multiple?: boolean | undefined;
};

export const AttachButton = forwardRef<HTMLButtonElement, ComposerAttachButtonProps>(
  function ComposerAttachButton(
    { accept, multiple = true, className, "aria-label": ariaLabel, title, children, ...props },
    ref,
  ) {
    const controller = useComposerController();
    if (!controller.attachments) return null;
    const tip = title ?? controller.messages.attachFiles;
    return (
      <>
        <input
          ref={controller.fileInputRef}
          type="file"
          accept={accept}
          multiple={multiple}
          data-og-composer-attach
          className="hidden"
          onChange={controller.handleFileChange}
        />
        <ComposerTip tip={tip}>
          <button
            {...props}
            ref={ref}
            type="button"
            disabled={controller.disabled}
            onClick={() => controller.fileInputRef.current?.click()}
            aria-label={ariaLabel ?? tip}
            className={cn(
              "inline-flex size-8 items-center justify-center rounded-full",
              "text-og-fg-muted transition-colors duration-150 hover:bg-og-surface-2 hover:text-og-fg",
              "disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:size-11",
              className,
            )}
          >
            {children ?? <PaperclipIcon className="size-4" />}
          </button>
        </ComposerTip>
      </>
    );
  },
);

export type ComposerModelPickerProps = {
  models?: ClientModel[] | undefined;
  /** Catalog-backed rows preferred over legacy provider-grouped models. */
  rows?: PickerModelRow[] | undefined;
  value?: string | undefined;
  onChange?: ((modelId: string) => void) | undefined;
  label?: string | undefined;
  className?: string | undefined;
  /** Offer only Codex models; other providers' models are shown disabled. */
  codexOnly?: boolean | undefined;
};

const keepModelOption = () => undefined;

/**
 * The composer's model choice: the same picker as the app's composer, in its
 * model-only form (this API chooses a model, not effort or speed).
 */
export function ModelPicker({
  models,
  rows,
  value,
  onChange,
  label,
  className,
  codexOnly,
}: ComposerModelPickerProps) {
  const controller = useComposerController();
  // Empty catalog rows (still loading) fall back to `models`, as the select did.
  const catalogRows = rows?.length ? rows : undefined;
  // Nothing to choose yet: no control, as the select did.
  if (!catalogRows && !models?.length) return null;
  return (
    <ModelPolicyPicker
      models={models}
      rows={catalogRows}
      // Without a value, show the first model, as the select it replaces did.
      model={value ?? catalogRows?.find((row) => row.selectable)?.id ?? models?.[0]?.id ?? ""}
      effort="medium"
      latencyMode="standard"
      allowLatencyMode={false}
      allowModelOptions={false}
      menuSide="top"
      onModelChange={(modelId) => onChange?.(modelId)}
      onEffortChange={keepModelOption}
      onLatencyModeChange={keepModelOption}
      disabled={controller.disabled}
      messages={{ label: label ?? controller.messages.modelLabel }}
      className={className}
      codexOnly={codexOnly}
    />
  );
}

export type ComposerPauseButtonProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  OwnedButtonProps
>;

/**
 * Whether the run control (Stop, or Pause under `runControl="pause"`) is
 * offered: `shown` while this conversation (or work it started, or a pending
 * wake) keeps it working; `reserved` when it would be offered but nothing is
 * working, so its room stays in the row (see {@link PauseButtonSlot}); `none`
 * otherwise. A host that tracks no workstream control shows Stop only while
 * `running`.
 */
function runControlPresence(controller: ChatComposerController): "shown" | "reserved" | "none" {
  if (controller.runControl === "none" || controller.paused || !controller.hasControl)
    return "none";
  if (!controller.effectiveControl) {
    if (controller.runControl !== "stop") return "none";
    return controller.running ? "shown" : "none";
  }
  return controller.workstreamWorking ? "shown" : "reserved";
}

function pausePresence(controller: ChatComposerController): "shown" | "reserved" | "none" {
  return controller.runControl === "pause" ? runControlPresence(controller) : "none";
}

export function stopPresence(controller: ChatComposerController): "shown" | "reserved" | "none" {
  // A live call has its own controls; Stop waits until it ends.
  if (controller.callActive) return "none";
  return controller.runControl === "stop" ? runControlPresence(controller) : "none";
}

/** Pause's box, shared by the button and the room it keeps when hidden. */
const PAUSE_BOX_CLASS = "inline-flex size-8 items-center justify-center pointer-coarse:size-11";

/** On a narrow composer Pause steps aside while there is a draft. */
const PAUSE_YIELDS_CLASS = "og-composer-pause-yields max-sm:hidden";

/**
 * Keeps Pause's room in the controls row while Pause is hidden because
 * nothing is working. Placed at the end of the controls (whose free space is
 * empty anyway), it leaves the controls exactly as wide as when Pause shows
 * in the actions, so width-dependent controls such as the model picker's
 * label keep one layout through every turn instead of jumping as Pause comes
 * and goes. Invisible and hidden from assistive technology.
 */
export function PauseButtonSlot() {
  const controller = useComposerController();
  // Stop lives in Send, so only a separate Pause needs its room kept.
  if (pausePresence(controller) !== "reserved") return null;
  return (
    <span
      aria-hidden
      data-og-composer-pause-slot=""
      className={cn(
        PAUSE_BOX_CLASS,
        "invisible shrink-0",
        controller.submitBlocker !== "empty" && PAUSE_YIELDS_CLASS,
      )}
    />
  );
}

export const PauseButton = forwardRef<HTMLButtonElement, ComposerPauseButtonProps>(
  function ComposerPauseButton(
    { className, "aria-label": ariaLabel, title, children, ...props },
    ref,
  ) {
    const controller = useComposerController();
    if (pausePresence(controller) !== "shown") return null;
    const busy = controller.pausing || controller.resuming;
    const tip = title ?? controller.messages.pauseTitle;
    // On a narrow composer, Send and its Queue/Steer choice need the room
    // while there is a draft, so Pause steps aside until it is sent or
    // cleared, as the phone app's single trailing control does.
    const yieldsToDraft = controller.submitBlocker !== "empty";
    return (
      <ComposerTip tip={tip}>
        <button
          data-analytics-action="pause"
          {...props}
          ref={mergeRefs(controller.pauseButtonRef, ref)}
          type="button"
          onClick={() => void controller.pause()}
          disabled={busy}
          aria-label={ariaLabel ?? controller.messages.pauseAriaLabel}
          className={cn(
            PAUSE_BOX_CLASS,
            "rounded-full border border-og-border",
            "bg-og-surface-2 text-og-fg-muted transition-colors duration-150",
            "hover:border-og-status-waiting/50 hover:text-og-status-waiting",
            "disabled:opacity-50",
            yieldsToDraft && PAUSE_YIELDS_CLASS,
            className,
          )}
        >
          {children ??
            (busy ? (
              <LoaderCircleIcon className="size-3.5 animate-og-spin" />
            ) : (
              <PauseIcon className="size-3.5 fill-current" />
            ))}
        </button>
      </ComposerTip>
    );
  },
);

export type ComposerStopButtonProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  OwnedButtonProps
>;

/**
 * The standalone Stop, for custom composers with their own send control: shown
 * under `runControl="stop"` while the conversation works. Beside a
 * {@link SendButton} it renders nothing, since Send turns into Stop while the
 * conversation works and there is no draft, so a layout never shows two Stops.
 */
export const StopButton = forwardRef<HTMLButtonElement, ComposerStopButtonProps>(
  function ComposerStopButton(
    { className, "aria-label": ariaLabel, title, children, ...props },
    ref,
  ) {
    const t = useOpenGeniText();
    const controller = useComposerController();
    const sendPresence = useContext(ComposerSendPresenceContext);
    if (sendPresence?.sendMounted || stopPresence(controller) !== "shown") return null;
    const busy = controller.stopping || controller.pausing || controller.resuming;
    const label = ariaLabel ?? controller.messages.stopAriaLabel ?? t("composer.stop");
    const tip = title ?? controller.messages.stopTitle ?? label;
    return (
      <ComposerTip tip={tip}>
        <button
          data-analytics-action="stop"
          data-og-composer-stop=""
          {...props}
          ref={ref}
          type="button"
          onClick={() => void controller.stop()}
          disabled={busy}
          aria-label={label}
          className={cn(
            "inline-flex size-8 items-center justify-center rounded-full border border-og-border pointer-coarse:size-11",
            "bg-og-surface-1 text-og-fg transition-colors duration-150",
            "hover:bg-og-surface-2 disabled:opacity-50",
            className,
          )}
        >
          {children ??
            (busy ? (
              <LoaderCircleIcon className="size-3.5 animate-og-spin" />
            ) : (
              <SquareIcon className="size-3 fill-current" />
            ))}
        </button>
      </ComposerTip>
    );
  },
);

export type ComposerSendButtonProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  OwnedButtonProps
> & {
  /**
   * Shown in Send's place while there is nothing to send and nothing runs (for
   * example voice). `null`: for a host whose voice control already sits beside
   * Send. Either way Send steps aside only while a voice control is on screen
   * in this composer, so the row never loses its main button.
   */
  idleAction?: ReactNode | undefined;
};

export type ComposerAlternateSendButtonProps = Omit<ComposerSendButtonProps, "idleAction">;

/**
 * The other way to send while the agent works, beside Send: Steer when Send
 * queues, Queue when Send steers. It appears once there is something to send,
 * so touch users (who have no Cmd/Ctrl+Enter) always have both choices.
 * It is shown exactly when Send takes its busy path (`alternateSend`), and
 * keeps its word on every width; on narrow composers Pause steps aside while
 * there is a draft to make room, as on phones.
 */
export const AlternateSendButton = forwardRef<HTMLButtonElement, ComposerAlternateSendButtonProps>(
  function ComposerAlternateSendButton(
    { className, "aria-label": ariaLabel, title, children, ...props },
    ref,
  ) {
    const t = useOpenGeniText();
    const controller = useComposerController();
    if (
      controller.alternateSend === null ||
      controller.paused ||
      controller.submitBlocker === "empty" ||
      controller.submitBlocker === "disabled"
    )
      return null;
    const queues = controller.alternateSend === "queue";
    const label = queues
      ? (controller.messages.queueLabel ?? t("composerMessages.queue"))
      : (controller.messages.steerLabel ?? t("composerMessages.steer"));
    const tip =
      title ??
      (controller.submitBlocker === "annotations"
        ? controller.messages.annotationNotesRequired
        : queues
          ? (controller.messages.queueTitle ?? t("composerMessages.queueRunsAfterCurrentWork"))
          : (controller.messages.steerTitle ?? t("composerMessages.steerReadsItSoon")));
    const inFlight = controller.sending && controller.submittingMode === "steer";
    return (
      <ComposerTip tip={tip}>
        <button
          data-analytics-action={queues ? "queue" : "steer"}
          data-og-composer-alternate-send=""
          {...props}
          ref={ref}
          type="button"
          onClick={(event) => {
            // This button goes away once the draft is sent. Return keyboard
            // and screen-reader focus to the message box instead of the page.
            const hadFocus = event.currentTarget === document.activeElement;
            void controller.submit("steer").then((sent) => {
              if (sent && hadFocus) controller.focusInput();
            });
          }}
          disabled={!controller.canSubmit}
          aria-label={ariaLabel ?? label}
          aria-keyshortcuts="Meta+Enter Control+Enter"
          className={cn(
            "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full px-3 pointer-coarse:h-11 pointer-coarse:px-4",
            "border border-og-border bg-og-surface-1 text-og-control font-medium text-og-fg",
            "transition-[background-color,transform,opacity] duration-150 ease-og-spring",
            "hover:bg-og-surface-2 active:scale-95",
            "disabled:cursor-not-allowed disabled:opacity-50",
            className,
          )}
        >
          {children ??
            (inFlight ? (
              <>
                <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-og-spin" />
                <span>{label}</span>
              </>
            ) : (
              label
            ))}
        </button>
      </ComposerTip>
    );
  },
);
