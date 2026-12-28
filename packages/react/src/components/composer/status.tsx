import type { EffectiveSessionControl } from "@opengeni/sdk";
import { ChevronDownIcon, LoaderCircleIcon, PauseIcon, PlayIcon, WifiOffIcon } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import type { ChatComposerMessages } from "../../composer-messages";
import { cn } from "../../lib/cn";
import { ComposerTip } from "../attachment-chips";
import { useComposerController } from "./context";
import { blockerHref } from "./restored-resources";
import type { ComposerControlLinks } from "./types";

export function PausedState() {
  const controller = useComposerController();
  if (!controller.paused || !controller.effectiveControl || !controller.hasControl) return null;
  return (
    <WorkstreamPausedStrip
      control={controller.effectiveControl}
      queuedAheadCount={controller.queuedAheadCount}
      open={controller.controlDetailsOpen}
      busy={controller.resuming}
      sending={controller.sending}
      canControlWorkspace={controller.canControlWorkspace}
      controlLinks={controller.controlLinks}
      messages={controller.messages}
      onOpenChange={controller.setControlDetailsOpen}
      onResume={() => void controller.resume()}
      onResumeOption={(option) => void controller.resumeScope(option)}
    />
  );
}

export function Status() {
  const controller = useComposerController();
  return (
    <>
      <AnimatePresence>
        {controller.activeNotice ? (
          // Visible only: the composer root's ComposerAnnouncements region
          // already announces this notice, so a second live region here would
          // make screen readers read it twice.
          <motion.p
            key="notice"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            className={cn(
              "overflow-hidden px-1 pt-1.5 text-og-control",
              controller.activeNotice.tone === "ok" ? "text-og-fg-muted" : "text-og-status-failed",
            )}
          >
            {controller.activeNotice.message}
          </motion.p>
        ) : controller.connectionNotice ? (
          <motion.p
            key="connection"
            data-og-composer-status={controller.connectionNotice.cause}
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            className="flex items-center gap-1.5 overflow-hidden px-1 pt-1.5 text-og-control text-og-fg-muted"
          >
            {/* Offline waits on the device, so nothing spins. */}
            {controller.connectionNotice.cause === "offline" ? (
              <WifiOffIcon aria-hidden="true" className="size-3.5 shrink-0" />
            ) : (
              <LoaderCircleIcon
                aria-hidden="true"
                className="size-3.5 shrink-0 animate-og-spin motion-reduce:animate-none"
              />
            )}
            <span>{controller.connectionNotice.message}</span>
          </motion.p>
        ) : null}
      </AnimatePresence>
      {controller.draftConflict ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-2 px-1 text-og-xs text-og-status-failed">
          <span className="min-w-0 flex-1">{controller.messages.draftConflict}</span>
          <button
            type="button"
            className="underline underline-offset-2"
            onClick={() => void controller.resolveDraftConflict?.("use_remote")}
          >
            {controller.messages.useOtherDraft}
          </button>
          <button
            type="button"
            className="font-medium underline underline-offset-2"
            onClick={() => void controller.resolveDraftConflict?.("keep_mine")}
          >
            {controller.messages.keepMine}
          </button>
        </div>
      ) : null}
    </>
  );
}

export function ComposerAnnouncements() {
  const controller = useComposerController();
  return (
    <div className="sr-only">
      {controller.activeNotice ? (
        <p role={controller.activeNotice.tone === "error" ? "alert" : "status"}>
          {controller.activeNotice.message}
        </p>
      ) : controller.connectionNotice ? (
        <p role="status">{controller.connectionNotice.message}</p>
      ) : null}
      {controller.draftConflict ? <p role="alert">{controller.messages.draftConflict}</p> : null}
    </div>
  );
}

function WorkstreamPausedStrip({
  control,
  queuedAheadCount,
  open,
  busy,
  sending,
  canControlWorkspace,
  controlLinks,
  messages,
  onOpenChange,
  onResume,
  onResumeOption,
}: {
  control: EffectiveSessionControl;
  queuedAheadCount: number;
  open: boolean;
  busy: boolean;
  sending: boolean;
  canControlWorkspace: boolean;
  controlLinks: ComposerControlLinks | undefined;
  messages: ChatComposerMessages;
  onOpenChange: (open: boolean) => void;
  onResume: () => void;
  onResumeOption: (option: EffectiveSessionControl["resumeOptions"][number]) => void;
}) {
  const blocker = control.primaryBlocker;
  const cause =
    blocker?.kind === "workspace"
      ? messages.workspacePaused
      : control.directState === "paused"
        ? messages.pausedHere
        : messages.pausedBy(blocker?.displayName ?? messages.parentBlocker);
  const primary = control.resumeOptions.find((option) => option.scope === "selected");
  const broaderOptions = control.resumeOptions.filter(
    (option) =>
      option !== primary &&
      option.scope !== "selected" &&
      (option.scope !== "workspace" || canControlWorkspace),
  );
  return (
    <div className="border-b border-og-status-waiting/25 bg-og-status-waiting/[0.07]">
      <div className="flex min-w-0 items-center gap-2 px-3 py-2">
        <PauseIcon className="size-3.5 shrink-0 text-og-status-waiting" />
        <button
          type="button"
          className="min-w-0 flex-1 text-left"
          onClick={() => onOpenChange(!open)}
          aria-expanded={open}
        >
          <span className="block truncate text-og-xs font-medium text-og-fg">{cause}</span>
          <span className="block truncate text-[11px] text-og-fg-muted">
            {queuedAheadCount > 0
              ? messages.queuedAhead(queuedAheadCount)
              : sending
                ? messages.resumingAndSending
                : messages.nextMessageResumes}
          </span>
        </button>
        <button
          type="button"
          aria-label={messages.resumeThisWorkstream}
          className="inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-og-md border border-og-primary-border bg-og-primary px-2.5 text-og-xs font-medium text-og-primary-fg hover:bg-og-primary-hover disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-11"
          disabled={busy}
          onClick={onResume}
        >
          {busy ? (
            <LoaderCircleIcon className="size-3.5 animate-og-spin" />
          ) : (
            <PlayIcon className="size-3.5 fill-current" />
          )}
          <span className="og-composer-resume-label-long hidden min-[400px]:inline">
            {messages.resumeThisWorkstream}
          </span>
          <span className="og-composer-resume-label-short min-[400px]:hidden">
            {messages.resumeShort}
          </span>
        </button>
        <button
          type="button"
          className="inline-flex size-8 shrink-0 items-center justify-center rounded-og-md text-og-fg-muted hover:bg-og-surface-2 pointer-coarse:size-11"
          onClick={() => onOpenChange(!open)}
          aria-label={open ? messages.hidePauseDetails : messages.showPauseDetails}
        >
          <ChevronDownIcon className={cn("size-3.5 transition-transform", open && "rotate-180")} />
        </button>
      </div>
      {open ? (
        <div className="border-t border-og-status-waiting/20 px-3 pb-3 pt-2">
          <ul className="grid gap-2" aria-label={messages.pauseReasonsLabel}>
            {control.blockers.map((entry, index) => (
              <li
                key={`${entry.kind}-${entry.sessionId ?? "workspace"}-${entry.revision}`}
                className="text-og-xs"
              >
                <span className="font-medium text-og-fg">
                  {index === 0 ? messages.pausedByLabel : messages.alsoPausedByLabel}
                </span>
                {blockerHref(entry, controlLinks) ? (
                  <a
                    href={blockerHref(entry, controlLinks)}
                    className="font-medium text-og-fg underline decoration-og-border-strong underline-offset-2 hover:text-og-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40"
                  >
                    {entry.displayName}
                  </a>
                ) : (
                  <span className="font-medium text-og-fg">{entry.displayName}</span>
                )}
                {entry.reason ? <span className="text-og-fg-muted"> · {entry.reason}</span> : null}
                {entry.actor ? <span className="text-og-fg-subtle"> · {entry.actor}</span> : null}
                {entry.changedAt ? (
                  <span className="text-og-fg-subtle">
                    {" "}
                    · {messages.formatRelativeTime(entry.changedAt)}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
          {broaderOptions.length > 0 ? (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {broaderOptions.map((option) => (
                <ComposerTip
                  key={`${option.scope}-${option.targetId ?? "selected"}`}
                  tip={option.impactCopy}
                >
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onResumeOption(option)}
                    className="rounded-og-md border border-og-border bg-og-surface-1 px-2 py-1 text-og-xs text-og-fg-muted hover:bg-og-surface-2 hover:text-og-fg pointer-coarse:min-h-10"
                  >
                    <span className="block font-medium">
                      {option.scope === "workspace"
                        ? messages.resumeWorkspace
                        : messages.resumeFromSession}
                    </span>
                    <span className="block text-[10px] text-og-fg-subtle">
                      {option.selectedStateAfter === "active"
                        ? messages.sessionCanRun
                        : messages.stillPausedBy(
                            option.remainingPrimaryBlocker?.displayName ?? messages.narrowerPause,
                          )}
                    </span>
                  </button>
                </ComposerTip>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
