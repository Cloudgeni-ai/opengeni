import { ArrowUpIcon, LoaderCircleIcon, SquareIcon } from "lucide-react";
import { forwardRef, useContext, useLayoutEffect } from "react";
import { cn } from "../../lib/cn";
import { useOpenGeniText } from "../../messages/runtime";
import { ComposerTip } from "../attachment-chips";
import { ComposerSendPresenceContext, useComposerController } from "./context";
import { type ComposerSendButtonProps, stopPresence } from "./run-controls";
import { mergeRefs } from "../../lib/refs";

export const SendButton = forwardRef<HTMLButtonElement, ComposerSendButtonProps>(
  function ComposerSendButton(
    { className, "aria-label": ariaLabel, title, children, idleAction, ...props },
    ref,
  ) {
    const t = useOpenGeniText();
    const controller = useComposerController();
    // While Send is on screen it is the Stop control, so a StopButton in the
    // same composer steps aside. A layout effect registers it before paint.
    const registerSend = useContext(ComposerSendPresenceContext)?.registerSend;
    useLayoutEffect(() => registerSend?.(), [registerSend]);
    // While the conversation works and there is nothing to send, Send is
    // Stop, in the same place and size. Typing turns it back into Send, which
    // queues as usual.
    const stopMode =
      stopPresence(controller) === "shown" &&
      (controller.submitBlocker === "empty" || controller.stopping);
    if (stopMode) {
      const busy = controller.stopping || controller.pausing || controller.resuming;
      const label = controller.messages.stopAriaLabel ?? t("composer.stop");
      const tip = controller.messages.stopTitle ?? label;
      return (
        <ComposerTip tip={tip}>
          <button
            data-analytics-action="stop"
            data-og-composer-stop=""
            {...props}
            ref={mergeRefs(controller.pauseButtonRef, ref)}
            type="button"
            onClick={(event) => {
              // A keyboard press (detail 0) would leave focus on a button that
              // disables and then turns back into Send; keep it in the box.
              const fromKeyboard = event.detail === 0;
              void controller.stop();
              if (fromKeyboard) controller.focusInput();
            }}
            disabled={busy}
            data-og-tip={tip}
            aria-label={label}
            className={cn(
              "inline-flex size-8 items-center justify-center rounded-full pointer-coarse:size-11",
              "border border-og-primary-border bg-og-primary text-og-primary-fg",
              "transition-[background-color,transform,opacity] duration-150 ease-og-spring",
              "hover:bg-og-primary-hover active:scale-95",
              "disabled:cursor-not-allowed disabled:opacity-50",
              className,
            )}
          >
            {busy ? (
              <LoaderCircleIcon className="size-4 animate-og-spin" />
            ) : (
              <SquareIcon className="size-3 fill-current" />
            )}
          </button>
        </ComposerTip>
      );
    }
    // With nothing to send and nothing running, the host's idle action (voice)
    // takes Send's place: one round primary button, as in a pill composer.
    // Until voice actually shows (its models load, or none exists here) a
    // disabled Send keeps the place, so the row never loses its main button.
    const idleSlot =
      idleAction !== undefined &&
      controller.submitBlocker === "empty" &&
      !controller.working &&
      !controller.running;
    // The same single-button mode while it runs: Stop is the one
    // primary button until there is something to send.
    if (!idleSlot && idleAction !== undefined && controller.submitBlocker === "empty") return null;
    const tip =
      title ??
      (controller.submitBlocker === "annotations"
        ? controller.messages.annotationNotesRequired
        : controller.paused
          ? controller.messages.sendAndResumeTitle
          : !controller.working
            ? (controller.messages.idleSendTitle ?? controller.messages.sendTitle)
            : controller.busySend === "steer"
              ? (controller.messages.steerSendTitle ?? controller.messages.sendTitle)
              : controller.messages.sendTitle);
    return (
      <>
        {idleSlot ? idleAction : null}
        <ComposerTip tip={tip}>
          <button
            data-analytics-action="send"
            {...props}
            ref={ref}
            type="button"
            onClick={(event) => {
              // Send is disabled once the draft is sent; keep keyboard and
              // screen-reader focus in the message box.
              const hadFocus = event.currentTarget === document.activeElement;
              void controller.submit("queue").then((sent) => {
                if (sent && hadFocus) controller.focusInput();
              });
            }}
            disabled={!controller.canSubmit}
            data-og-tip={tip}
            aria-label={
              ariaLabel ??
              (controller.paused
                ? controller.messages.sendAndResumeAriaLabel
                : controller.messages.sendMessageAriaLabel)
            }
            className={cn(
              "inline-flex size-8 items-center justify-center rounded-full pointer-coarse:size-11",
              "border border-og-primary-border bg-og-primary text-og-primary-fg",
              "transition-[background-color,transform,opacity] duration-150 ease-og-spring",
              "hover:bg-og-primary-hover active:scale-95",
              "disabled:cursor-not-allowed disabled:opacity-50",
              // Voice on screen right before it is the one main button then.
              idleSlot && "[&:is(.og-realtime-control~*)]:hidden",
              className,
            )}
          >
            {children ??
              (controller.sending && controller.submittingMode !== "steer" ? (
                <LoaderCircleIcon className="size-4 animate-og-spin" />
              ) : (
                <ArrowUpIcon className="size-4" />
              ))}
          </button>
        </ComposerTip>
      </>
    );
  },
);
