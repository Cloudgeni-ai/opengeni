import type { ToolReviewStatus } from "@opengeni/sdk";
import { ImageIcon } from "lucide-react";
import { lazy, useMemo } from "react";
import { LazyPart } from "../../components/lazy-part";
import { ToolActionReviewCard } from "../../components/tool-action-review";
import { useHasToolReview, useRecordedToolReview } from "../../components/tool-review-history";
import { tryParseJson } from "../../lib/format";
import { useShowPurchasePrompts } from "../../lib/purchase-presentation";
import { type OpenGeniText, useOpenGeniText } from "../../messages/runtime";
import { toolActionTitleInWords } from "../../tool-action-wording";
import { redactDeep, signedValuesDeep } from "../credential-redaction";
import { KnowledgeReceiptRow } from "../knowledge-receipt";
import { parseToolArgs, retainedToolResultImages, unwrapMcpOutput } from "../parsers";
import { isBillingAppAction, paymentPageOf } from "../payment-page";
import { ConnectorLogoIcon, useToolConnectorLogo } from "../provider-logo";
import type { ToolRendererProps } from "../registry";
import { ActivityDisclosure, type DisclosureChip, PayloadBlock } from "../shared";
import { useTimelineSkillTitles } from "../skill-titles";
import { useToolDetails } from "../tool-details";
import { toolIcon } from "../tool-icon";
import { genericToolIconKind } from "../tool-presentation/step-icons";
import { toolRowPresentation } from "../tool-presentation";
import { ICON_SIZE, PresentedBody, PresentedToolRow, RunningPreview } from "./presented-row";
import { RetainedSessionImageDisclosure } from "./session-images";

/**
 * Baseline craft for unmatched tools: family icon + title-cased leaf + honest
 * status preview (Running… / Done / error snippet). No argument-field sniffing —
 * JSON stays in the expandable body only.
 *
 * A tool the shared presenter knows but no dedicated renderer claims (screen
 * steps such as `cua_get_desktop_state`, `interaction_discover`) still reads
 * the way the presenter words it, so the web row and other renderers agree.
 */
export function UnreviewedGenericRenderer({ item, loadRetainedScreenshot }: ToolRendererProps) {
  const msg = useOpenGeniText();
  const details = useToolDetails();
  const logo = useToolConnectorLogo(item.display);
  const skillTitles = useTimelineSkillTitles();
  const { images, output } = retainedToolResultImages(item.output);
  if (images.length === 0 || item.status === "running") {
    return (
      <PresentedToolRow
        presentation={toolRowPresentation(msg, item, { skillTitles })}
        item={item}
        logo={logo}
      />
    );
  }
  // A tool that returned images shows them like a viewed image, with its
  // ordinary result text (and any further images) in the expanded body.
  const presentation = toolRowPresentation(msg, { ...item, output }, { details, skillTitles });
  const Icon = toolIcon(presentation.icon);
  const [first, ...rest] = images;
  return (
    <RetainedSessionImageDisclosure
      artifact={first!}
      load={loadRetainedScreenshot}
      title={presentation.title}
      caption={presentation.title}
      noun="image"
      icon={<ConnectorLogoIcon src={logo} fallback={<Icon className={ICON_SIZE} />} />}
      lightboxLabel={presentation.title}
      batched={null}
      failed={presentation.failed ?? false}
      cancelled={presentation.cancelled ?? false}
    >
      <PresentedBody body={presentation.body} />
      {rest.map((image, index) => (
        <RetainedSessionImageDisclosure
          key={image.artifactId}
          artifact={image}
          load={loadRetainedScreenshot}
          title={msg("timeline.toolRenderers.imageIndex", { index: index + 2 })}
          caption={`${presentation.title}, image ${index + 2}`}
          noun="image"
          icon={<ImageIcon className={ICON_SIZE} />}
          lightboxLabel={presentation.title}
          batched={null}
          failed={false}
          cancelled={false}
        />
      ))}
    </RetainedSessionImageDisclosure>
  );
}

/* ---- request_human_input --------------------------------------------------- */

/* ---- run_on ---------------------------------------------------------------- */

/* ---- generic fallback (first-party MCP, external MCP, unknown) ------------- */

/**
 * Baseline craft for unmatched tools: family icon + title-cased leaf + honest
 * status preview (Running… / Done / error snippet). No argument-field sniffing —
 * JSON stays in the expandable body only.
 */
export function GenericRenderer(props: ToolRendererProps) {
  const reviewed = useHasToolReview(props.item.callId);
  if (reviewed && props.item.callId) return <ReviewedGenericRenderer {...props} />;
  return <UnreviewedGenericRenderer {...props} />;
}

/** Settled review states earn one quiet gutter word; success and waiting stay chip-free. */
const REVIEW_CHIP = (msg: OpenGeniText): Partial<Record<ToolReviewStatus, DisclosureChip>> => ({
  rejected: { tone: "interrupted", text: msg("timeline.chip.declined") },
  cancelled: { tone: "interrupted", text: msg("timeline.toolRenderers.notRun") },
  expired: { tone: "interrupted", text: msg("timeline.chip.expired") },
  stale: { tone: "interrupted", text: msg("timeline.toolRenderers.notRun") },
  revoked: { tone: "interrupted", text: msg("timeline.toolRenderers.notRun") },
  blocked: { tone: "interrupted", text: msg("timeline.chip.blocked") },
  unknown: { tone: "bad", text: msg("timeline.toolRenderers.outcomeUnknown") },
  partial: { tone: "bad", text: msg("timeline.toolRenderers.partlyDone") },
  failed: { tone: "bad", text: msg("timeline.chip.failed") },
});

/**
 * A call that went through approval keeps the ordinary row shape, titled with
 * what was approved. The expanded body is the saved review plus the result.
 */
function ReviewedGenericRenderer(props: ToolRendererProps) {
  const msg = useOpenGeniText();
  const { item } = props;
  const { review: savedReview, onViewDetails } = useRecordedToolReview(item.callId);
  // The saved review comes from the approval history, not the tool call, so it
  // gets the same credential redaction before it is shown in the timeline.
  const review = useMemo(
    () =>
      savedReview
        ? redactDeep(
            savedReview,
            signedValuesDeep([savedReview, item.arguments, item.output, item.raw]),
          )
        : null,
    [savedReview, item.arguments, item.output, item.raw],
  );
  const logo = useToolConnectorLogo(item.display);
  if (!review) return <UnreviewedGenericRenderer {...props} />;
  const ReviewIcon = toolIcon(genericToolIconKind(item.name));
  const icon = <ConnectorLogoIcon src={logo} fallback={<ReviewIcon className={ICON_SIZE} />} />;
  const waiting = review.status === "pending";
  const running =
    !waiting &&
    (review.status === "executing" || review.status === "approved") &&
    item.status === "running";
  const { text: outText, isError } = unwrapMcpOutput(retainedToolResultImages(item.output).output);
  const chip =
    REVIEW_CHIP(msg)[review.status] ??
    (isError && !running && !waiting
      ? ({ tone: "bad", text: msg("timeline.chip.error") } as const)
      : undefined);
  return (
    <ActivityDisclosure
      icon={icon}
      iconTone={chip?.tone === "bad" ? "failed" : waiting ? "accent" : "muted"}
      title={toolActionTitleInWords(msg, review.toolName, review.title)}
      running={running}
      chip={chip}
      preview={
        waiting ? (
          msg("timeline.toolRenderers.waitingForYourApproval")
        ) : running ? (
          <RunningPreview>{msg("timeline.toolRenderers.running")}</RunningPreview>
        ) : item.display?.connector ? (
          // The logo names the connector; only a second account needs words.
          (item.display.accountLabel ?? undefined)
        ) : (
          (review.accountLabel ?? undefined)
        )
      }
    >
      <div className="py-1" data-approval-id={item.callId} data-review-origin="history">
        <ToolActionReviewCard
          bare
          review={{ ...review, availableActions: [] }}
          onViewDetails={onViewDetails}
        />
      </div>
      {outText ? (
        <PayloadBlock
          label={msg("timeline.toolRenderers.result")}
          value={outText}
          failed={isError}
        />
      ) : null}
    </ActivityDisclosure>
  );
}

/* ---- the default registry -------------------------------------------------- */

// Few chats ever show a payment page, so its card and payment glyphs load
// only when one does instead of with every conversation.
const LazyPaymentPageCard = lazy(() =>
  import("../payment-page-card").then((module) => ({ default: module.PaymentPageCard })),
);

/** An app action that opened a payment page shows it as a button; every other one reads as usual. */
export function AppActionCallRenderer(props: ToolRendererProps) {
  const showPurchasePrompts = useShowPurchasePrompts();
  if (!showPurchasePrompts && isBillingAppAction(props.item)) return null;
  const page = paymentPageOf(props.item);
  return page ? (
    <LazyPart>
      <LazyPaymentPageCard page={page} />
    </LazyPart>
  ) : (
    <GenericRenderer {...props} />
  );
}

export function KnowledgeSaveRenderer({ item }: ToolRendererProps) {
  const output = unwrapMcpOutput(item.output);
  const parsed = tryParseJson(output.text);
  if (item.status === "running" || output.isError || !parsed || typeof parsed !== "object")
    return <GenericRenderer item={item} />;
  const value = parsed as Record<string, unknown>;
  const receipt = (value.status === "retained" ? value.receipt : value) as
    | Record<string, unknown>
    | undefined;
  if (
    !receipt ||
    typeof receipt.entryId !== "string" ||
    !["published", "pending", "rejected", "archived"].includes(String(receipt.outcome))
  )
    return <GenericRenderer item={item} />;
  const args = parseToolArgs(item.arguments);
  const entry = args.entry as Record<string, unknown> | undefined;
  return (
    <KnowledgeReceiptRow
      outcome={receipt.outcome as "published" | "pending" | "rejected" | "archived"}
      entryId={receipt.entryId}
      title={
        typeof entry?.title === "string"
          ? entry.title
          : typeof value.filename === "string"
            ? value.filename
            : undefined
      }
      source={value.status === "retained" || value.retained === true}
    />
  );
}
