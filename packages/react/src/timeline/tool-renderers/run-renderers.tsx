import { CameraIcon } from "lucide-react";
import { useOpenGeniText } from "../../messages/runtime";
import { useTimelineComputeLabel } from "../compute-label";
import { retainedScreenshotMetadata } from "../parsers";
import type { ToolRendererProps } from "../registry";
import { mcpToolLeaf } from "../tool-display-name";
import { applyPatchPresentation } from "../tool-presentation/patches";
import { askPresentation, runOnPresentation } from "../tool-presentation/coordination";
import { execPresentation, writeStdinPresentation } from "../tool-presentation/commands";
import { machinePresentation } from "../tool-presentation/machines";
import { webSearchPresentation } from "../tool-presentation/web-search";
import { GenericRenderer } from "./generic-renderers";
import { ICON_SIZE, PresentedToolRow } from "./presented-row";
import { RetainedSessionImageDisclosure } from "./session-images";

export function ExecRenderer({ item }: ToolRendererProps) {
  const msg = useOpenGeniText();
  const computeLabel = useTimelineComputeLabel();
  return (
    <PresentedToolRow presentation={execPresentation(msg, item, { computeLabel })} item={item} />
  );
}

export function WriteStdinRenderer({ item }: ToolRendererProps) {
  const msg = useOpenGeniText();
  return <PresentedToolRow presentation={writeStdinPresentation(msg, item)} item={item} />;
}

export function ApplyPatchRenderer({ item }: ToolRendererProps) {
  const msg = useOpenGeniText();
  const presentation = applyPatchPresentation(msg, item);
  return presentation ? (
    <PresentedToolRow presentation={presentation} item={item} />
  ) : (
    <GenericRenderer item={item} />
  );
}

export function WebSearchRenderer({ item }: ToolRendererProps) {
  const msg = useOpenGeniText();
  return <PresentedToolRow presentation={webSearchPresentation(msg, item)} item={item} />;
}

export function AskRenderer({ item }: ToolRendererProps) {
  const msg = useOpenGeniText();
  return <PresentedToolRow presentation={askPresentation(msg, item)} item={item} />;
}

export function RunOnRenderer({ item }: ToolRendererProps) {
  const msg = useOpenGeniText();
  return <PresentedToolRow presentation={runOnPresentation(msg, item)} item={item} />;
}

/**
 * Finding machines, moving onto one and back, and using its screen. A look at
 * the screen, or an action on it, shows the screenshot it took.
 */
export function MachineRenderer({ item, loadRetainedScreenshot }: ToolRendererProps) {
  const msg = useOpenGeniText();
  const presentation = machinePresentation(msg, item);
  const retained = mcpToolLeaf(item.name).startsWith("computer_")
    ? retainedScreenshotMetadata(item.output)
    : null;
  if (!retained?.available) return <PresentedToolRow presentation={presentation} item={item} />;
  return (
    <RetainedSessionImageDisclosure
      artifact={retained}
      load={loadRetainedScreenshot}
      title={presentation.title}
      caption={presentation.title}
      noun="screenshot"
      icon={<CameraIcon className={ICON_SIZE} />}
      lightboxLabel={msg("timeline.toolRenderers.screenshot")}
      batched={null}
      failed={item.status === "failed"}
      cancelled={item.status === "cancelled"}
    />
  );
}
