import { CameraIcon, CameraOffIcon, LockIcon, MousePointer2Icon } from "lucide-react";
import { tryParseJson } from "../../lib/format";
import { type OpenGeniText, useOpenGeniText } from "../../messages/runtime";
import { mediaPreviewFact, retainedScreenshotMetadata, screenshotDataUrl } from "../parsers";
import type { ToolRendererProps } from "../registry";
import {
  ActivityDisclosure,
  BodyNote,
  MediaEmpty,
  MediaSkeleton,
  ScreenshotFigure,
  Thumbnail,
} from "../shared";
import { mcpToolLeaf } from "../tool-display-name";
import { GenericRenderer } from "./generic-renderers";
import { ICON_SIZE } from "./presented-row";
import { RetainedSessionImageDisclosure } from "./session-images";

/* ---- computer_call --------------------------------------------------------- */

type ComputerAction = {
  type?: string;
  x?: number;
  y?: number;
  text?: string;
  keys?: string[];
  button?: string;
};

function computerVerb(msg: OpenGeniText, action: ComputerAction | undefined): string {
  if (!action || !action.type) {
    return msg("timeline.toolRenderers.acted");
  }
  switch (action.type) {
    case "screenshot":
      return msg("timeline.toolRenderers.screenshot");
    case "click":
      return msg("timeline.toolRenderers.clickedXY", { x: action.x, y: action.y });
    case "double_click":
      return msg("timeline.toolRenderers.doubleClickedXY", { x: action.x, y: action.y });
    case "move":
      return msg("timeline.toolRenderers.movedXY", { x: action.x, y: action.y });
    case "scroll":
      return msg("timeline.toolRenderers.scrolled");
    case "type": {
      const t = action.text ?? "";
      return msg("timeline.toolRenderers.typedSliceValue", {
        slice: t.slice(0, 28),
        value: t.length > 28 ? "…" : "",
      });
    }
    case "keypress":
      return msg("timeline.toolRenderers.pressedJoin", { join: (action.keys ?? []).join("+") });
    case "drag":
      return msg("timeline.toolRenderers.dragged");
    case "wait":
      return msg("timeline.toolRenderers.waited");
    default:
      return action.type;
  }
}

/** Coerce a function-tool arguments payload into the ComputerAction fields. */
function asComputerArgs(args: unknown): Partial<ComputerAction> {
  if (!args) {
    return {};
  }
  const parsed = typeof args === "string" ? tryParseJson(args) : args;
  if (!parsed || typeof parsed !== "object") {
    return {};
  }
  const record = parsed as Record<string, unknown>;
  return {
    ...(typeof record.x === "number" ? { x: record.x } : {}),
    ...(typeof record.y === "number" ? { y: record.y } : {}),
    ...(typeof record.text === "string" ? { text: record.text } : {}),
    ...(Array.isArray(record.keys) ? { keys: record.keys as string[] } : {}),
    ...(typeof record.button === "string" ? { button: record.button } : {}),
  };
}

export function ComputerCallRenderer({ item, loadRetainedScreenshot }: ToolRendererProps) {
  const msg = useOpenGeniText();
  const raw = (item.raw ?? {}) as {
    action?: ComputerAction;
    actions?: ComputerAction[];
    providerData?: { approvalStatus?: string };
  };
  // Function-mode computer tools (computer_screenshot / computer_click / …,
  // used on codex + chat-wire providers since the explicit tool-transport
  // change) carry the action in the tool NAME + arguments instead of raw.action.
  // Normalize them into the same ComputerAction shape so one renderer serves
  // every transport.
  const functionAction: ComputerAction | undefined =
    !raw.action && item.name.startsWith("computer_") && item.name !== "computer_call"
      ? {
          type: item.name.slice("computer_".length),
          ...asComputerArgs(item.arguments),
        }
      : undefined;
  const action = raw.action ?? functionAction;
  const actions = raw.actions ?? (action ? [action] : []);
  const verb = computerVerb(msg, action);
  const out = item.output;
  const running = item.status === "running";
  const rejected = raw.providerData?.approvalStatus === "rejected";
  const readOnly = typeof out === "string" && out.includes("read-only");
  const shotUrl = screenshotDataUrl(out);
  const retained = retainedScreenshotMetadata(out);
  const omittedMedia = mediaPreviewFact(out);
  const empty = out === "" || out == null;
  const batched = actions.length > 1 ? actions.map((a) => computerVerb(msg, a)).join(" · ") : null;
  // Fold the batched-action count into the title (one media affordance per row),
  // rather than a separate "+N more" mono label competing beside the thumbnail.
  const countSuffix = actions.length > 1 ? ` ·${actions.length}` : "";
  const isShot = action?.type === "screenshot";

  if (running) {
    return (
      <ActivityDisclosure
        icon={
          isShot ? (
            <CameraIcon className={ICON_SIZE} />
          ) : (
            <MousePointer2Icon className={ICON_SIZE} />
          )
        }
        iconTone="running"
        title={verb}
        running
        media={<MediaSkeleton />}
      >
        <BodyNote>{msg("timeline.toolRenderers.capturingFrame")}</BodyNote>
      </ActivityDisclosure>
    );
  }

  if (readOnly) {
    return (
      <ActivityDisclosure
        icon={<MousePointer2Icon className={ICON_SIZE} />}
        iconTone="failed"
        title={verb}
        chip={{ tone: "bad", text: "read-only" }}
        preview="write actions disabled"
      >
        <BodyNote tone="error">{msg("timeline.toolRenderers.computerUseIsReadOnly")}</BodyNote>
      </ActivityDisclosure>
    );
  }

  if (rejected) {
    return (
      <ActivityDisclosure
        icon={<LockIcon className={ICON_SIZE} />}
        iconTone="muted"
        title={verb}
        preview={msg("timeline.toolRenderers.approvalRejectedThisActionDid2")}
      >
        <BodyNote>{msg("timeline.toolRenderers.approvalRejectedThisActionDid")}</BodyNote>
      </ActivityDisclosure>
    );
  }

  const isFailed = item.status === "failed";
  const isCancelled = item.status === "cancelled";

  if (retained) {
    if (!retained.available) {
      const state =
        retained.reason === "expired" || retained.reason === "deleted"
          ? retained.reason
          : "unavailable";
      return (
        <ActivityDisclosure
          icon={<CameraOffIcon className={ICON_SIZE} />}
          iconTone={isFailed ? "failed" : "muted"}
          title={`${verb}${countSuffix} · ${state}`}
          failed={isFailed}
          cancelled={isCancelled}
          preview={`screenshot ${state}`}
          media={<MediaEmpty />}
        >
          <BodyNote tone={isFailed ? "error" : undefined}>
            {msg("timeline.toolRenderers.screenshotStateReplaceall", {
              state,
              replaceAll: retained.reason.replaceAll("_", " "),
            })}
          </BodyNote>
        </ActivityDisclosure>
      );
    }
    return (
      <RetainedSessionImageDisclosure
        artifact={retained}
        load={loadRetainedScreenshot}
        title={`${verb}${countSuffix}`}
        caption={`${verb}${countSuffix}`}
        noun="screenshot"
        icon={<CameraIcon className={ICON_SIZE} />}
        lightboxLabel={msg("timeline.toolRenderers.screenshot")}
        batched={batched}
        failed={isFailed}
        cancelled={isCancelled}
      />
    );
  }

  if (shotUrl) {
    const caption = `${verb}${actions.length > 1 ? ` (+${actions.length - 1} more)` : ""}`;
    return (
      <ActivityDisclosure
        icon={
          isShot ? (
            <CameraIcon className={ICON_SIZE} />
          ) : (
            <MousePointer2Icon className={ICON_SIZE} />
          )
        }
        iconTone={isFailed ? "failed" : "accent"}
        title={`${verb}${countSuffix}`}
        failed={isFailed}
        cancelled={isCancelled}
        media={<Thumbnail src={shotUrl} caption={caption} />}
      >
        <ScreenshotFigure src={shotUrl} caption={caption} />
        {batched ? (
          <BodyNote>{msg("timeline.toolRenderers.batchedBatched", { batched })}</BodyNote>
        ) : null}
      </ActivityDisclosure>
    );
  }

  if (omittedMedia) {
    return (
      <ActivityDisclosure
        icon={<CameraOffIcon className={ICON_SIZE} />}
        iconTone={isFailed ? "failed" : "muted"}
        title={msg("timeline.toolRenderers.verbCountsuffixImageOmittedNot", { verb, countSuffix })}
        failed={isFailed}
        cancelled={isCancelled}
        preview={msg("timeline.toolRenderers.inlineImageOmittedNotRetained")}
        media={<MediaEmpty />}
      >
        <BodyNote>
          {msg("timeline.toolRenderers.theInlineMediatypeOutputWas", {
            mediaType: omittedMedia.mediaType,
          })}
        </BodyNote>
        {batched ? (
          <BodyNote>{msg("timeline.toolRenderers.batchedBatched", { batched })}</BodyNote>
        ) : null}
      </ActivityDisclosure>
    );
  }

  if (empty) {
    return (
      <ActivityDisclosure
        icon={<CameraOffIcon className={ICON_SIZE} />}
        iconTone={isFailed ? "failed" : "muted"}
        title={verb}
        failed={isFailed}
        cancelled={isCancelled}
        media={<MediaEmpty />}
      >
        <BodyNote>
          {isFailed
            ? msg("timeline.toolRenderers.computerCallFailedNoImage")
            : isCancelled
              ? msg("timeline.toolRenderers.computerCallInterruptedNoImage")
              : msg("timeline.toolRenderers.noImageTheSessionReturned")}
        </BodyNote>
      </ActivityDisclosure>
    );
  }

  // a non-screenshot action whose output is not an image (click/keypress)
  return (
    <ActivityDisclosure
      icon={<MousePointer2Icon className={ICON_SIZE} />}
      iconTone={isFailed ? "failed" : "accent"}
      title={verb}
      failed={isFailed}
      cancelled={isCancelled}
      preview={batched ?? undefined}
      expandable={batched != null}
    >
      {batched ? <BodyNote>{batched}</BodyNote> : null}
    </ActivityDisclosure>
  );
}

/** Browser tool images share authenticated screenshot loading, with their own media kind. */
export function BrowserScreenshotRenderer(props: ToolRendererProps) {
  const msg = useOpenGeniText();
  const { item, loadRetainedScreenshot } = props;
  const leaf = mcpToolLeaf(item.name);
  const title =
    leaf === "browser_observe"
      ? msg("timeline.toolRenderers.observedBrowser")
      : leaf === "browser_act"
        ? msg("timeline.toolRenderers.usedBrowser")
        : msg("timeline.toolRenderers.browserScreenshot");
  const retained = retainedScreenshotMetadata(item.output);
  const isFailed = item.status === "failed";
  const isCancelled = item.status === "cancelled";

  if (item.status === "running" && leaf === "browser_screenshot") {
    return (
      <ActivityDisclosure
        icon={<CameraIcon className={ICON_SIZE} />}
        iconTone="running"
        title={title}
        running
        media={<MediaSkeleton />}
      >
        <BodyNote>{msg("timeline.toolRenderers.capturingFrame")}</BodyNote>
      </ActivityDisclosure>
    );
  }

  if (!retained) return <GenericRenderer {...props} />;
  if (!retained.available) {
    const state =
      retained.reason === "expired" || retained.reason === "deleted"
        ? retained.reason
        : "unavailable";
    return (
      <ActivityDisclosure
        icon={<CameraOffIcon className={ICON_SIZE} />}
        iconTone={isFailed ? "failed" : "muted"}
        title={`${title} · ${state}`}
        failed={isFailed}
        cancelled={isCancelled}
        preview={`screenshot ${state}`}
        media={<MediaEmpty />}
      >
        <BodyNote tone={isFailed ? "error" : undefined}>
          {msg("timeline.toolRenderers.screenshotStateReplaceall", {
            state,
            replaceAll: retained.reason.replaceAll("_", " "),
          })}
        </BodyNote>
      </ActivityDisclosure>
    );
  }
  return (
    <RetainedSessionImageDisclosure
      artifact={retained}
      load={loadRetainedScreenshot}
      title={title}
      caption={title}
      noun="screenshot"
      icon={<CameraIcon className={ICON_SIZE} />}
      lightboxLabel={msg("timeline.toolRenderers.browserScreenshot")}
      batched={null}
      failed={isFailed}
      cancelled={isCancelled}
    />
  );
}
