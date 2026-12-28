import type { DraftTimelineAnnotation } from "@opengeni/sdk";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import type { CSSProperties, ReactNode } from "react";
import { cn } from "../../lib/cn";
import { prefersReducedMotion } from "../../lib/motion";
import { copySelectionWithoutPageStyles } from "../../lib/selection-clipboard";
import type { OpenGeniText } from "../../messages/runtime";
import { FoldMemoryProvider, LightboxProvider } from "../../timeline";
import { AgentIdentityProvider, type ResolveSessionTitle } from "../../timeline/agent-identity";
import {
  AllowancePresentationProvider,
  type RenderAllowanceExhausted,
} from "../../timeline/allowance-exhausted-row";
import { TimelineComputeLabelProvider } from "../../timeline/compute-label";
import { EntranceAnimationProvider } from "../../timeline/entrance";
import { MessageSenderContext, type RenderMessageSender } from "../../timeline/message-sender";
import { ProviderLogoProvider } from "../../timeline/provider-logo";
import { SeenActivityIdsProvider } from "../../timeline/seen-activity-ids";
import { ShimmerText } from "../../timeline/shimmer-text";
import { TimelineSkillTitlesProvider } from "../../timeline/skill-titles";
import type { AllowanceLabels } from "../../usage/allowance-copy";
import type { ArtifactLinkScope } from "../artifact-link-scope";
import { LazyPart } from "../lazy-part";
import { OpenGeniLinkProvider, type OpenGeniLinkResolver } from "../open-geni-links";
import {
  TimelineBeforeLayout,
  captureTimelineAnchor,
  timelineHasSelection,
} from "../timeline-anchor";
import { TimelineAnnotationSourceRootContext } from "../timeline-annotation-reveal-context";
import { TimelineSearchRevealContext } from "../timeline-search";
import { captureTimelineSettlement } from "../timeline-settlement";
import { TooltipProvider } from "../tooltip";
import { LOADING_CHIP_CLASS, NAV_BUTTON_CLASS, NAV_FADE } from "./chrome";
import {
  AgentSignalsContext,
  LatestAgentMessageContext,
  LiveNoteFoldContext,
  MessageRepositoriesVisibleContext,
  TimelineAnnotationMarkers,
  TimelineAnnotationSelection,
  UnloadedStepTurnsContext,
} from "./contexts";
import type { TimelineFollow } from "./follow";
import { TimelineGroupEntry } from "./group";
import { timelineGroupItemIds } from "./group-identity";
import type { LiveFolds } from "./live-folds";
import type { TimelinePin } from "./pin";
import type { ReaderInput } from "./reader-input";
import type { ReadingState } from "./reading-state";
import type { TimelineScroll } from "./scroll";
import { eventFromScrollerDom, maxScrollOf, requestFrame } from "./scroll-geometry";
import type { TimelineSource } from "./source";

/** The timeline itself. */
export function MessageTimelineView({
  source,
  reading,
  folds,
  pin,
  input,
  follow,
  scroll,
  resolveLink,
  artifactScope,
  renderMessageSender,
  onOpenSession,
  resolveSessionTitle,
  renderAllowanceExhausted,
  allowanceExhaustedLabels,
  resolveProviderLogo,
  computeLabel,
  autoFollow,
  showMessageRepositories,
  onAnnotate,
  floatingControls,
  draftAnnotations,
  onDraftAnnotationSelect,
  hasOlder,
  loadingOlder,
  onJumpToStart,
  loadingOldest,
  hasNewer,
  loadingNewer,
  trailingState,
  emptyState,
  className,
  t,
  agentSignals,
}: {
  source: TimelineSource;
  reading: ReadingState;
  folds: LiveFolds;
  pin: TimelinePin;
  input: ReaderInput;
  follow: TimelineFollow;
  scroll: TimelineScroll;
  resolveLink: OpenGeniLinkResolver | undefined;
  artifactScope: ArtifactLinkScope | undefined;
  renderMessageSender: RenderMessageSender | undefined;
  onOpenSession: ((sessionId: string) => void) | undefined;
  resolveSessionTitle: ResolveSessionTitle | undefined;
  renderAllowanceExhausted: RenderAllowanceExhausted | undefined;
  allowanceExhaustedLabels: Partial<AllowanceLabels> | undefined;
  resolveProviderLogo: ((providerDomain: string) => string | null | undefined) | undefined;
  computeLabel: string | null;
  autoFollow: boolean;
  showMessageRepositories: boolean;
  onAnnotate: ((annotation: DraftTimelineAnnotation) => void) | undefined;
  floatingControls: boolean;
  draftAnnotations: readonly DraftTimelineAnnotation[] | undefined;
  onDraftAnnotationSelect: ((id: string) => void) | undefined;
  hasOlder: boolean;
  loadingOlder: boolean;
  onJumpToStart: (() => void | Promise<void>) | undefined;
  loadingOldest: boolean;
  hasNewer: boolean;
  loadingNewer: boolean;
  trailingState: ReactNode;
  emptyState: ReactNode;
  className: string | undefined;
  t: OpenGeniText;
  agentSignals: boolean;
}) {
  const {
    scrollRef,
    resolvedItems,
    latestAgentMessageId,
    searchItem,
    searchRevealKey,
    newerBoundaryKey,
    newerRetryButtonRef,
    newerRetryPending,
    newerFailure,
    requestNewer,
    readingAnchorRef,
    settlementRef,
    stopSettlement,
    readableTurns,
    annotationSources,
  } = source;
  const {
    topSentinelRef,
    bottomSentinelRef,
    pinned,
    releaseProgress,
    olderPrefetchArmed,
    underfillSettledAttempt,
    underfillRetryReadyRef,
    questionNav,
    jumpPillShown,
    revealed,
    pinnedRef,
    pendingJumpToStartRef,
    jumpToStartSeqRef,
    jumpToStartLoadingRef,
    disclosureKeepsUnpinnedRef,
    disclosureToggleRef,
    tipGapBeforeCommitRef,
    pendingReaderLeaveRef,
    foldMemoryRef,
    heldStartTop,
    topBeforeCommitRef,
  } = reading;
  const {
    reportLiveFold,
    seenActivityIdsRef,
    underfillRetryReady,
    bulkRender,
    groups,
    liveNoteFolds,
    turnsWithOutput,
    skillTitles,
    unloadedStepTurns,
  } = folds;
  const { applyPinned, revealedRef, releasePinFromReader, touchPositionRef } = pin;
  const { onWheel, onPointerDown, onKeyDown, timelineGroupEntryContext } = input;
  const { requestOlderIfUnderfilled, jumpToQuestion, returnToTip } = follow;
  const { onScroll } = scroll;

  // Stays while an older page loads: reaching the top starts that load, so the
  // press it is there for comes in the middle of it.
  const jumpToStartShown =
    !!onJumpToStart &&
    olderPrefetchArmed &&
    (hasOlder || heldStartTop !== null) &&
    !loadingOldest &&
    !underfillRetryReady;
  const questionNavButton = questionNav ? (
    <motion.button
      key="question-nav"
      {...NAV_FADE}
      type="button"
      data-og-question-nav=""
      data-og-jump-to-question=""
      title={t("messageTimeline.backToYourMessage")}
      onClick={() => jumpToQuestion(questionNav.key)}
      className={NAV_BUTTON_CLASS}
    >
      <ArrowUpIcon aria-hidden className="size-4" />
      <span className="sr-only">{t("messageTimeline.backToYourMessage")}</span>
    </motion.button>
  ) : null;
  const jumpToLatestButton = jumpPillShown ? (
    <motion.button
      key="jump-to-latest"
      {...NAV_FADE}
      type="button"
      data-og-jump-to-latest=""
      title={t("messageTimeline.jumpToLatest")}
      onClick={returnToTip}
      className={NAV_BUTTON_CLASS}
    >
      <ArrowDownIcon aria-hidden className="size-4" />
      <span className="sr-only">{t("messageTimeline.jumpToLatest")}</span>
    </motion.button>
  ) : null;

  const timeline = (
    <AllowancePresentationProvider
      render={renderAllowanceExhausted}
      labels={allowanceExhaustedLabels}
    >
      <LightboxProvider>
        <FoldMemoryProvider value={foldMemoryRef.current}>
          <LiveNoteFoldContext.Provider value={reportLiveFold}>
            <SeenActivityIdsProvider value={seenActivityIdsRef.current}>
              <TimelineComputeLabelProvider value={computeLabel ?? null}>
                <EntranceAnimationProvider value={false}>
                  <TooltipProvider delayDuration={400}>
                    <TimelineAnnotationSourceRootContext.Provider value={scrollRef}>
                      <div
                        className={cn("og-root relative flex min-h-0 flex-col", className)}
                        // Sticky insets start at the scroller's padded content edge
                        // (pt-16). Subtract exactly that padding so an expanded work
                        // header pins flush to the scrollport. Pinning it lower left a
                        // band of scrolling rows visible above the header, which then
                        // looked like it floated over the middle of the timeline.
                        style={{ "--og-work-header-top": "-4rem" } as CSSProperties}
                      >
                        {onAnnotate ? (
                          <LazyPart onLoadFailure="hide">
                            <TimelineAnnotationSelection
                              rootRef={scrollRef}
                              sources={annotationSources}
                              onAnnotate={onAnnotate}
                            />
                          </LazyPart>
                        ) : null}
                        {/* Pinned: anchoring off so the tip-follow camera owns the motion.
          Unpinned: native scroll anchoring holds the reader's place. */}
                        <div
                          ref={scrollRef}
                          data-og-timeline-scroller=""
                          data-og-bottom-follow={
                            autoFollow && pinned && !hasNewer ? "true" : "false"
                          }
                          tabIndex={-1}
                          onScroll={onScroll}
                          onWheel={onWheel}
                          // Copy selected text without the timeline's colours and
                          // backgrounds; the browser would otherwise paste them along.
                          onCopy={(event) =>
                            copySelectionWithoutPageStyles(event, event.currentTarget)
                          }
                          onTouchStart={(event) => {
                            stopSettlement();
                            const touch = event.touches.length === 1 ? event.touches[0] : undefined;
                            touchPositionRef.current = touch
                              ? { x: touch.clientX, y: touch.clientY }
                              : null;
                          }}
                          onTouchMove={(event) => {
                            const touch = event.touches[0];
                            const previous = touchPositionRef.current;
                            if (!touch || !previous || event.touches.length !== 1) {
                              touchPositionRef.current = null;
                              return;
                            }
                            const deltaX = previous.x - touch.clientX;
                            const deltaY = previous.y - touch.clientY;
                            if (Math.max(Math.abs(deltaX), Math.abs(deltaY)) < 4) return;
                            touchPositionRef.current = { x: touch.clientX, y: touch.clientY };
                            onWheel({
                              deltaX,
                              deltaY,
                              target: event.target,
                              currentTarget: event.currentTarget,
                            });
                          }}
                          onTouchEnd={() => {
                            touchPositionRef.current = null;
                          }}
                          onTouchCancel={() => {
                            touchPositionRef.current = null;
                          }}
                          onClickCapture={(event) => {
                            if (!eventFromScrollerDom(event)) return;
                            const target =
                              event.target instanceof Element
                                ? event.target.closest("button[aria-expanded]")
                                : null;
                            // An in-place disclosure keeps its toggle where the reader
                            // left it. A menu or dialog opener changes nothing here.
                            const popup = target?.getAttribute("aria-haspopup");
                            if (target && (popup === null || popup === "false")) {
                              if (target.hasAttribute("data-og-work-header")) {
                                const key = target
                                  .closest("[data-og-group-key]")
                                  ?.getAttribute("data-og-group-key");
                                const work = groups.find((entry) => entry.key === key)?.group;
                                releaseProgress(work?.kind === "activity" ? work.id : null);
                              }
                              releasePinFromReader();
                              disclosureKeepsUnpinnedRef.current = true;
                              disclosureToggleRef.current = {
                                element: target,
                                expandedAtClick: target.getAttribute("aria-expanded"),
                              };
                            }
                          }}
                          onFocusCapture={(event) => {
                            // Focus is not reading position: pressing a card's button
                            // (Chromium focuses it) or a card handing focus to the next
                            // one leaves follow alone. Focus that scrolls the view away
                            // from the tip unpins through the scroll path like any
                            // other navigation. Only a settle ease yields to it.
                            if (
                              readableTurns &&
                              event.target !== event.currentTarget &&
                              eventFromScrollerDom(event)
                            ) {
                              stopSettlement();
                            }
                          }}
                          onPointerDown={onPointerDown}
                          onKeyDown={onKeyDown}
                          style={
                            groups.length > 0 && !revealed ? { visibility: "hidden" } : undefined
                          }
                          className={cn(
                            // tabIndex=-1 is programmatic only — never paint a focus ring on
                            // the whole scroller (click + Shift used to flash a blue outline).
                            "min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-16 pb-6 sm:px-6 outline-hidden",
                            autoFollow && pinned && !hasNewer
                              ? "[overflow-anchor:none]"
                              : "[overflow-anchor:auto]",
                          )}
                        >
                          <TimelineBeforeLayout
                            capture={() => {
                              // Selectionchange can arrive after this commit: a fresh
                              // selection still owns the view before React moves it.
                              if (readableTurns && timelineHasSelection(scrollRef.current)) {
                                releasePinFromReader();
                              }
                              readingAnchorRef.current =
                                !pinnedRef.current && scrollRef.current
                                  ? captureTimelineAnchor(scrollRef.current)
                                  : null;
                              topBeforeCommitRef.current = scrollRef.current?.scrollTop ?? null;
                              tipGapBeforeCommitRef.current = scrollRef.current
                                ? maxScrollOf(scrollRef.current) - scrollRef.current.scrollTop
                                : null;
                              settlementRef.current =
                                readableTurns &&
                                autoFollow &&
                                pinnedRef.current &&
                                revealedRef.current &&
                                !hasNewer &&
                                !pendingReaderLeaveRef.current &&
                                !disclosureKeepsUnpinnedRef.current &&
                                !prefersReducedMotion() &&
                                scrollRef.current
                                  ? captureTimelineSettlement(scrollRef.current, groups)
                                  : null;
                            }}
                          >
                            <div className="relative mx-auto flex w-full max-w-3xl flex-col gap-5">
                              <AnimatePresence>
                                {loadingOlder ||
                                loadingOldest ||
                                jumpToStartShown ||
                                underfillRetryReady ? (
                                  // Reserved top gutter: controls scroll with history and cannot
                                  // cover a disclosure, except while older rows that landed under
                                  // a reader at the control leave it where they saw it
                                  // (`heldStartTop`). Visibility never changes content height.
                                  <motion.div
                                    initial={{ opacity: 0, y: -6 }}
                                    animate={{ opacity: 1, y: 0 }}
                                    exit={{ opacity: 0, y: -6 }}
                                    transition={{ duration: 0.15, ease: "easeOut" }}
                                    data-og-loading-older=""
                                    aria-live="polite"
                                    className="pointer-events-none absolute inset-x-0 -top-11 bottom-0 z-10"
                                  >
                                    <div
                                      className="flex justify-center"
                                      style={
                                        heldStartTop === null
                                          ? undefined
                                          : {
                                              position: "sticky",
                                              // Sticky insets start below the scroller's pt-16.
                                              top: `calc(${heldStartTop}px - 4rem)`,
                                            }
                                      }
                                    >
                                      {loadingOldest || (loadingOlder && !jumpToStartShown) ? (
                                        <span className={LOADING_CHIP_CLASS}>
                                          <ShimmerText>
                                            {loadingOldest
                                              ? t("messageTimeline.jumpingToStart")
                                              : t("messageTimeline.loadingEarlierActivity")}
                                          </ShimmerText>
                                        </span>
                                      ) : null}
                                      {loadingOlder && jumpToStartShown ? (
                                        <span className="sr-only">
                                          {t("messageTimeline.loadingEarlierActivity")}
                                        </span>
                                      ) : null}
                                      {jumpToStartShown || underfillRetryReady ? (
                                        <button
                                          type="button"
                                          data-og-retry={underfillRetryReady || undefined}
                                          data-og-jump-to-start={!underfillRetryReady || undefined}
                                          onClick={() => {
                                            const node = scrollRef.current;
                                            if (underfillRetryReady) {
                                              if (node && underfillRetryReadyRef.current) {
                                                // AnimatePresence retains this handler during
                                                // exit. Current authorization plus the exact
                                                // attempt check prevent stale dispatch.
                                                requestOlderIfUnderfilled(
                                                  node,
                                                  underfillSettledAttempt!,
                                                );
                                              }
                                              return;
                                            }
                                            applyPinned(false);
                                            pendingJumpToStartRef.current = true;
                                            const seq = ++jumpToStartSeqRef.current;
                                            void Promise.resolve(onJumpToStart!()).then(
                                              () => {
                                                // Replaced by a jump to the latest message: its
                                                // reader is no longer going to the start.
                                                if (jumpToStartSeqRef.current !== seq) return;
                                                // The commit that swaps in the oldest window consumes
                                                // the flag against the new DOM; this write covers the
                                                // already-committed order and the no-window-change
                                                // case (jumping within the current window).
                                                const scroller = scrollRef.current ?? node;
                                                if (scroller) {
                                                  scroller.scrollTop = 0;
                                                }
                                                // A host may resolve without ever changing the
                                                // window (already on the oldest page): clear the
                                                // flag, or a LATER prepend would spuriously jump
                                                // the reader to the top. A window that is still on
                                                // its way (a transition can take many frames) keeps
                                                // it until the commit that ends `loadingOldest`.
                                                requestFrame(() => {
                                                  if (
                                                    jumpToStartSeqRef.current === seq &&
                                                    !jumpToStartLoadingRef.current
                                                  ) {
                                                    pendingJumpToStartRef.current = false;
                                                  }
                                                });
                                              },
                                              () => {
                                                if (jumpToStartSeqRef.current === seq) {
                                                  pendingJumpToStartRef.current = false;
                                                }
                                              },
                                            );
                                          }}
                                          className="pointer-events-auto rounded-full border border-og-border bg-og-surface-3/90 og-raised px-3 py-1.5 text-og-control shadow-og-md backdrop-blur"
                                        >
                                          {underfillRetryReady ? (
                                            underfillSettledAttempt?.[2]?.tailPreserved ? (
                                              t("messageTimeline.loadEarlierActivity")
                                            ) : (
                                              t("messageTimeline.retryEarlierActivity")
                                            )
                                          ) : (
                                            <ShimmerText active={loadingOlder}>
                                              {t("messageTimeline.jumpToStart")}
                                            </ShimmerText>
                                          )}
                                        </button>
                                      ) : null}
                                    </div>
                                  </motion.div>
                                ) : null}
                              </AnimatePresence>
                              {!groups.length
                                ? (emptyState ?? (
                                    <p className="py-10 text-center text-og-menu text-og-fg-subtle">
                                      {t("messageTimeline.noActivityYet")}
                                    </p>
                                  ))
                                : null}
                              {hasOlder && olderPrefetchArmed ? (
                                // Overlaid, not a layout row: mounting/unmounting the sentinel
                                // must never shift content (that shift was itself a wobble).
                                // End at the scroll origin above the pt-16 gutter so the
                                // observer and scrollTop cooldown share the same 400px band.
                                <div
                                  ref={topSentinelRef}
                                  data-og-top-sentinel=""
                                  data-og-timeline-chrome=""
                                  aria-hidden="true"
                                  className="pointer-events-none absolute inset-x-0 -top-16 h-px -translate-y-full"
                                />
                              ) : null}
                              {groups.map(({ group, key, entranceEnabled }, index) => {
                                return (
                                  <TimelineSearchRevealContext.Provider
                                    key={key}
                                    value={
                                      searchItem &&
                                      timelineGroupItemIds(group).includes(searchItem.id)
                                        ? searchRevealKey
                                        : null
                                    }
                                  >
                                    <TimelineGroupEntry
                                      groupKey={key}
                                      group={group}
                                      nextGroup={groups[index + 1]?.group}
                                      startupDismissed={
                                        group.kind === "activity" &&
                                        group.items.some(
                                          (item) => item.turnId && turnsWithOutput.has(item.turnId),
                                        )
                                      }
                                      entranceEnabled={entranceEnabled}
                                      liveEntranceEnabled={
                                        group.kind === "activity" ? !bulkRender : undefined
                                      }
                                      noteFolded={
                                        group.kind === "item"
                                          ? liveNoteFolds.get(group.item.id)
                                          : undefined
                                      }
                                      context={timelineGroupEntryContext}
                                    />
                                  </TimelineSearchRevealContext.Provider>
                                );
                              })}
                              {groups.length > 0 && trailingState ? (
                                <div data-og-timeline-trailing-state="">{trailingState}</div>
                              ) : null}
                              {hasNewer && newerFailure?.key === newerBoundaryKey ? (
                                <div
                                  data-og-newer-error=""
                                  className="flex flex-col items-center gap-2 px-4 py-3 text-center text-og-menu text-og-fg-muted"
                                >
                                  <p role="status" className="max-w-prose [overflow-wrap:anywhere]">
                                    {t("messageTimeline.couldnTLoadLaterActivity", {
                                      message: newerFailure.message,
                                    })}
                                  </p>
                                  <button
                                    ref={newerRetryButtonRef}
                                    type="button"
                                    data-og-retry-newer=""
                                    className="min-h-11 rounded-og-md border border-og-border px-3 py-2 text-og-fg hover:bg-og-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-og-accent"
                                    aria-disabled={loadingNewer || newerRetryPending}
                                    aria-busy={newerRetryPending}
                                    onClick={() => requestNewer(true)}
                                  >
                                    {newerRetryPending
                                      ? t("messageTimeline.retryingLaterActivity")
                                      : t("messageTimeline.retryLaterActivity")}
                                  </button>
                                </div>
                              ) : null}
                              {hasNewer ? (
                                <div
                                  ref={bottomSentinelRef}
                                  data-og-bottom-sentinel=""
                                  data-og-timeline-chrome=""
                                  aria-hidden="true"
                                  className="h-px w-full"
                                />
                              ) : null}
                            </div>
                          </TimelineBeforeLayout>
                          {floatingControls ? (
                            // Room at the end so the last row scrolls clear of the
                            // controls floating over the bottom edge. Constant, so
                            // nothing moves when they come and go.
                            <div
                              data-og-timeline-floating-room=""
                              data-og-timeline-chrome=""
                              aria-hidden="true"
                              className="h-6.75 w-full"
                            />
                          ) : null}
                        </div>
                        {draftAnnotations && draftAnnotations.length > 0 ? (
                          <LazyPart onLoadFailure="hide">
                            <TimelineAnnotationMarkers
                              rootRef={scrollRef}
                              annotations={draftAnnotations}
                              onSelect={onDraftAnnotationSelect}
                            />
                          </LazyPart>
                        ) : null}

                        <div
                          data-og-timeline-nav="top"
                          className={cn(
                            "pointer-events-none absolute inset-x-0 z-10 flex justify-center",
                            questionNav?.belowHeader ? "top-10 pointer-coarse:top-13" : "top-3",
                          )}
                        >
                          <AnimatePresence>
                            {floatingControls ? null : questionNavButton}
                          </AnimatePresence>
                        </div>
                        <div
                          data-og-timeline-nav="bottom"
                          className={cn(
                            "pointer-events-none absolute inset-x-0 z-10 flex flex-col items-center gap-2",
                            // Above the floating lane, which holds the jump buttons.
                            floatingControls ? "bottom-12.75" : "bottom-3",
                          )}
                        >
                          <AnimatePresence>
                            {loadingNewer ? (
                              <motion.div
                                key="loading-newer"
                                {...NAV_FADE}
                                data-og-loading-newer=""
                                aria-live="polite"
                                className="flex max-w-full justify-center"
                              >
                                <span className={LOADING_CHIP_CLASS}>
                                  <ShimmerText>
                                    {t("messageTimeline.loadingLaterActivity")}
                                  </ShimmerText>
                                </span>
                              </motion.div>
                            ) : null}
                            {floatingControls ? null : jumpToLatestButton}
                          </AnimatePresence>
                        </div>
                        {floatingControls ? (
                          <div
                            // Room for both, filled from the bottom: ↓ keeps its
                            // place when ↑ comes or goes, and empty room lets
                            // touches through to the conversation. 7px up, level
                            // with the floating chips.
                            data-og-timeline-nav="stack"
                            className="pointer-events-none absolute right-3 bottom-1.75 z-10 flex h-19 w-8 flex-col items-center justify-end gap-3"
                          >
                            <AnimatePresence>
                              {questionNavButton}
                              {jumpToLatestButton}
                            </AnimatePresence>
                          </div>
                        ) : null}
                      </div>
                    </TimelineAnnotationSourceRootContext.Provider>
                  </TooltipProvider>
                </EntranceAnimationProvider>
              </TimelineComputeLabelProvider>
            </SeenActivityIdsProvider>
          </LiveNoteFoldContext.Provider>
        </FoldMemoryProvider>
      </LightboxProvider>
    </AllowancePresentationProvider>
  );
  // Agent-authored object links resolve through the host, never the console.
  return (
    <OpenGeniLinkProvider resolveLink={resolveLink} artifactScope={artifactScope}>
      <MessageSenderContext.Provider value={renderMessageSender}>
        <AgentIdentityProvider
          items={resolvedItems}
          resolveSessionTitle={resolveSessionTitle}
          onOpenSession={onOpenSession}
        >
          <ProviderLogoProvider value={resolveProviderLogo}>
            <AgentSignalsContext.Provider value={agentSignals}>
              <LatestAgentMessageContext.Provider value={latestAgentMessageId}>
                <UnloadedStepTurnsContext.Provider value={unloadedStepTurns}>
                  <MessageRepositoriesVisibleContext.Provider value={showMessageRepositories}>
                    <TimelineSkillTitlesProvider value={skillTitles}>
                      {timeline}
                    </TimelineSkillTitlesProvider>
                  </MessageRepositoriesVisibleContext.Provider>
                </UnloadedStepTurnsContext.Provider>
              </LatestAgentMessageContext.Provider>
            </AgentSignalsContext.Provider>
          </ProviderLogoProvider>
        </AgentIdentityProvider>
      </MessageSenderContext.Provider>
    </OpenGeniLinkProvider>
  );
}
