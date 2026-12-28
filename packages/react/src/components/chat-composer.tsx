import type { ClientModel, EffectiveSessionControl } from "@opengeni/sdk";
import { LayoutGroup, motion } from "motion/react";
import {
  useImperativeHandle,
  type ClipboardEvent,
  type ComponentProps,
  type ReactNode,
  type Ref,
} from "react";
import type { SlashCommand } from "../commands/types";
import type { ComposerState } from "../hooks/use-composer/types";
import type { UseFileAttachmentsResult } from "../hooks/use-file-attachments";
import type { ComposerQueuedRecall } from "../hooks/use-queued-prompt-recall";
import type { SlashCommandContext } from "../hooks/use-slash-commands";
import { OPEN_WORKSTREAM_CONTROL_EVENT } from "../workstream-control-event";
import { Actions, Controls, Footer, Hint } from "./composer/slots";
import {
  AlternateSendButton,
  AttachButton,
  ModelPicker,
  PauseButton,
  PauseButtonSlot,
} from "./composer/run-controls";
import { Attachments, RestoredResources } from "./composer/restored-resources";
import {
  CommandPalette,
  Frame,
  Root,
  Surface,
  type ChatComposerMessages,
  type ResponsiveBasis,
} from "./composer";
import { Confirmation, Input } from "./composer/input";
import { Help } from "./composer/help";
import { PausedState, Status } from "./composer/status";
import { SendButton } from "./composer/send-button";
import { useChatComposerController } from "./composer/controller";
import { type ComposerControlLinks, type ComposerRunControl } from "./composer/types";
import {
  ComposerTranscriptionControl,
  type ComposerTranscriptionControlProps,
} from "./composer-transcription-control";
import { TimelineAnnotationsChip } from "./timeline-annotations";

export { OPEN_WORKSTREAM_CONTROL_EVENT };

export type ChatComposerProps = {
  composer: ComposerState;
  /** Replace only the normal footer, inside the shared composer context.
   * Confirmation, drafts, annotations and attachments remain native. */
  footer?: ReactNode;
  focusRef?: Ref<{ focusInput: () => void }>;
  inputProps?: ComponentProps<typeof Input> & {
    [attribute: `data-${string}`]: string | number | boolean | undefined;
  };
  surfaceClassName?: string;
  /**
   * Measurement surface for responsive chrome. Defaults to the historical
   * viewport breakpoints; opt into `container` for narrow embedded panels.
   */
  responsiveBasis?: ResponsiveBasis | undefined;
  /** Canonical workstream control, separate from lifecycle status. */
  effectiveControl?: EffectiveSessionControl | null | undefined;
  /** Waiting prompts already ahead of a normal Send. */
  queuedAheadCount?: number | undefined;
  /** Whether broader Workspace Resume is authorized for this viewer. */
  canControlWorkspace?: boolean | undefined;
  /** Optional host routes used to navigate from effective Pause blockers. */
  controlLinks?: ComposerControlLinks | undefined;
  placeholder?: string | undefined;
  disabled?: boolean | undefined;
  autoFocus?: boolean | undefined;
  /** Replaces the default keyboard hint under the field. */
  hint?: string | undefined;
  /** App controls ahead of attach (e.g. mobile “+” overflow). */
  controlsLeading?: ReactNode | undefined;
  /** App controls in the footer row, replacing the hint. */
  controlsStart?: ReactNode | undefined;
  /** App actions beside Pause/Send, ordered before the built-in actions. */
  actionsStart?: ReactNode | undefined;
  /**
   * Takes Send's place while there is nothing to send and nothing runs, so the
   * composer ends in one round primary button (for example voice). `null`
   * hides Send then, for a host that puts voice in `actionsEnd`.
   */
  idleAction?: ReactNode | undefined;
  /** After dictation, right before Stop and Send (a voice control that must stay mounted). */
  actionsEnd?: ReactNode | undefined;
  /** Extra classes for the built-in attach control (e.g. `max-sm:hidden`). */
  attachButtonClassName?: string | undefined;
  /** Provider-neutral speech capability. Provider configuration stays in workspace settings. */
  transcription?: ComposerTranscriptionControlProps | undefined;
  /** Extra classes on the transcription control. */
  transcriptionClassName?: string | undefined;
  /** Soft-hide dictate while realtime voice is active (animated collapse). */
  transcriptionSuppressed?: boolean | undefined;
  /** Content rendered above the textarea, inside the field chrome. */
  header?: ReactNode | undefined;
  /** Paste hook composed with the attachment paste path. */
  onPaste?: ((event: ClipboardEvent<HTMLTextAreaElement>) => void) | undefined;
  /** Opt-in file attachment state, typically from `useFileAttachments`. */
  attachments?: UseFileAttachmentsResult | undefined;
  /** Opt-in model picker choices. */
  models?: ClientModel[] | undefined;
  selectedModel?: string | undefined;
  onSelectModel?: ((modelId: string) => void) | undefined;
  className?: string | undefined;
  commands?: readonly SlashCommand[] | undefined;
  commandContext?: SlashCommandContext | undefined;
  onClearView?: (() => void) | undefined;
  /** Partial overrides for all composer-owned visible and accessible copy. */
  messages?: Partial<ChatComposerMessages> | undefined;
  /**
   * Run control: `stop` (default) turns Send into Stop while the agent works
   * and the box is empty; the next message continues a stopped conversation.
   * Escape never stops. `pause` shows the workstream Pause control and the
   * paused strip instead; `none` shows neither.
   */
  runControl?: ComposerRunControl | undefined;
  /**
   * A response is in progress (drives the Stop control). Under `pause` it
   * keeps Pause available while the conversation itself is idle, for
   * example while work it started is still running or a wake (an agent's
   * timed wait or a scheduled run) is pending.
   */
  running?: boolean | undefined;
  /**
   * A voice call is live or reconnecting here: Stop is not offered while it
   * lasts (the call's own controls own the row) and comes back when it ends.
   */
  callActive?: boolean | undefined;
  /** Up in an empty composer pulls the latest waiting prompt back (`useQueuedPromptRecall`). */
  queuedRecall?: ComposerQueuedRecall | undefined;
  /**
   * Opt-in: each attached image gets a numbered tag, `[Image 1]`, in the text
   * where the person was writing, so they can say which comment goes with
   * which image. Off by default.
   */
  imageTags?: boolean | undefined;
};

/**
 * Batteries-included chat composer. This preset is assembled exclusively from
 * the public controller and compound primitives exported by the composer
 * subpath, so custom and default layouts share one behavioral implementation.
 */
export function ChatComposer({
  composer,
  responsiveBasis,
  effectiveControl,
  queuedAheadCount,
  canControlWorkspace,
  controlLinks,
  placeholder,
  disabled,
  autoFocus,
  hint,
  controlsLeading,
  controlsStart,
  actionsStart,
  idleAction,
  actionsEnd,
  attachButtonClassName,
  transcription,
  transcriptionClassName,
  transcriptionSuppressed = false,
  header,
  onPaste,
  attachments,
  models,
  selectedModel,
  onSelectModel,
  className,
  commands,
  commandContext,
  onClearView,
  messages,
  footer,
  focusRef,
  inputProps,
  surfaceClassName,
  runControl,
  running,
  callActive,
  queuedRecall,
  imageTags,
}: ChatComposerProps) {
  const controller = useChatComposerController({
    delivery: composer,
    draft: composer,
    control: composer,
    effectiveControl,
    queuedAheadCount,
    canControlWorkspace,
    controlLinks,
    disabled,
    attachments,
    commands,
    commandContext,
    onClearView,
    onPaste,
    messages,
    runControl,
    running,
    callActive,
    queuedRecall,
    imageTags,
  });
  const hasControls = Boolean(
    attachments || models || controlsLeading || controlsStart || transcription,
  );
  const stackActions = hasControls && Boolean(actionsStart);
  useImperativeHandle(focusRef, () => ({ focusInput: controller.focusInput }), [
    controller.focusInput,
  ]);

  return (
    <>
      <Root controller={controller} responsiveBasis={responsiveBasis} className={className}>
        <Frame>
          <CommandPalette />
          <Surface className={surfaceClassName}>
            <PausedState />
            <RestoredResources />
            <Attachments />
            {header}
            {composer.annotations &&
            composer.annotations.length > 0 &&
            composer.updateAnnotation &&
            composer.removeAnnotation ? (
              <div className="px-3.5 pt-2 md:px-4">
                <TimelineAnnotationsChip
                  annotations={composer.annotations}
                  editable
                  focusAnnotationId={composer.annotationReviewTargetId}
                  onFocusConsumed={composer.clearAnnotationReviewTarget}
                  onUpdate={composer.updateAnnotation}
                  onRemove={composer.removeAnnotation}
                  onCommit={controller.focusInput}
                />
              </div>
            ) : null}
            <Input {...inputProps} placeholder={placeholder} autoFocus={autoFocus} />
            {controller.confirmState || controller.stopConfirmation ? (
              <Confirmation />
            ) : footer !== undefined ? (
              footer
            ) : (
              <Footer
                data-og-stack-actions={stackActions ? "" : undefined}
                className={stackActions ? "max-sm:flex-nowrap sm:flex-wrap" : undefined}
              >
                <LayoutGroup id="og-composer-footer">
                  {hasControls ? (
                    <Controls
                      className={stackActions ? "min-w-0 max-sm:flex-1 sm:w-auto" : undefined}
                    >
                      {controlsLeading}
                      <AttachButton className={attachButtonClassName} />
                      {/* `layout` alone would also animate the width, by stretching the names inside. */}
                      {models ? (
                        <motion.span
                          layout="position"
                          transition={{ duration: 0.36, ease: [0.22, 1, 0.36, 1] }}
                          className="inline-flex min-w-0"
                        >
                          <ModelPicker
                            models={models}
                            value={selectedModel}
                            onChange={onSelectModel}
                          />
                        </motion.span>
                      ) : null}
                      {controlsStart ? (
                        <motion.span
                          layout="position"
                          transition={{ duration: 0.36, ease: [0.22, 1, 0.36, 1] }}
                          className="inline-flex min-w-0 flex-1 items-center gap-1.5"
                        >
                          {controlsStart}
                        </motion.span>
                      ) : null}
                      {/* Pause's room while it is hidden, so the controls keep one width. */}
                      <PauseButtonSlot />
                    </Controls>
                  ) : (
                    <Hint>{hint}</Hint>
                  )}
                  <Actions
                    className={
                      stackActions ? "max-sm:shrink-0 sm:w-auto sm:justify-end" : undefined
                    }
                  >
                    {actionsStart}
                    {/* Dictation sits with the trailing actions, beside the primary button. */}
                    {transcription ? (
                      <ComposerTranscriptionControl
                        {...transcription}
                        suppressed={transcriptionSuppressed}
                        className={[transcription.className, transcriptionClassName]
                          .filter(Boolean)
                          .join(" ")}
                      />
                    ) : null}
                    {actionsEnd}
                    <PauseButton />
                    <AlternateSendButton />
                    {/* Send turns into Stop while it runs with nothing to send. */}
                    <SendButton idleAction={idleAction} />
                  </Actions>
                </LayoutGroup>
              </Footer>
            )}
          </Surface>
        </Frame>
        <Help />
        <Status />
      </Root>
    </>
  );
}
