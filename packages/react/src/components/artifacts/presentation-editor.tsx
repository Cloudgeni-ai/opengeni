import { useMemo } from "react";
import { useOpenGeniText } from "../../messages/runtime";
import { ArtifactSurface } from "./artifact-surface";
import { PresentationEditorCore } from "./presentation-editor/editor-core";
import { presentationViewFromProjection } from "./presentation-editor/projection-view";
import type {
  PresentationArtifactSurfaceProps,
  PresentationCommit,
  PresentationEditorProps,
  PresentationProjectionArtifactSurfaceProps,
  PresentationProjectionEditorProps,
} from "./presentation-editor/types";

export * from "./presentation-editor/projection-view";
export { PresentationSlideCanvas } from "./presentation-editor/slide-canvas";
export type {
  PresentationCommit,
  PresentationCommitHandler,
  PresentationProjectionPosition,
  PresentationProjectionFill,
  PresentationProjectionLine,
  PresentationProjectionTextStyle,
  PresentationProjectionTextRun,
  PresentationProjectionTextParagraph,
  PresentationProjectionRichText,
  PresentationProjectionElementMetadata,
  PresentationProjectionShape,
  PresentationProjectionChartSeries,
  PresentationProjectionChart,
  PresentationProjectionImage,
  PresentationProjectionTableCell,
  PresentationProjectionTable,
  PresentationProjectionGroup,
  PresentationProjectionConnector,
  PresentationProjectionElement,
  PresentationSlideProjection,
  PresentationEditorProjection,
  PresentationProjectionEditorProps,
  PresentationProjectionArtifactSurfaceProps,
  PresentationEditorProps,
  PresentationArtifactSurfaceProps,
} from "./presentation-editor/types";

/** Compatibility adapter for the public authoring model. */
export function PresentationEditor(props: PresentationEditorProps) {
  return <PresentationEditorCore {...props} />;
}

/**
 * Projection-first editor. It creates only a disposable render view; all
 * durable mutations leave through the async command port.
 */
export function PresentationProjectionEditor({
  projection,
  commit,
  onCommandError,
  onSlideChange,
  onSelectionChange,
  readOnly = false,
  ...props
}: PresentationProjectionEditorProps) {
  const view = useMemo(() => presentationViewFromProjection(projection), [projection]);
  return (
    <PresentationEditorCore
      {...props}
      presentation={view.presentation}
      revision={projection.revision}
      readOnly={readOnly || !commit}
      onCommit={
        commit
          ? (command) => commit({ ...command, revision: projection.revision } as PresentationCommit)
          : undefined
      }
      onCommandError={onCommandError}
      onSlideChange={(slide, index) => {
        const projected = view.slideById.get(slide.id);
        if (projected) onSlideChange?.(projected, index);
      }}
      onSelectionChange={(object, slide) => {
        const projectedSlide = view.slideById.get(slide.id);
        if (!projectedSlide) return;
        onSelectionChange?.(
          object ? (view.elementById.get(object.id) ?? null) : null,
          projectedSlide,
        );
      }}
    />
  );
}

/** Artifact chrome plus the editor, for drop-in SDK embedding. */
export function PresentationArtifactSurface({
  presentation,
  title: titleProp,
  showHeader,
  subtitle,
  actions,
  busy,
  className,
  ...editorProps
}: PresentationArtifactSurfaceProps) {
  const t = useOpenGeniText();
  const title =
    titleProp === undefined ? t("artifacts.presentationEditor.presentation") : titleProp;
  const count = presentation.slides.items.length;
  return (
    <ArtifactSurface
      modality="presentation"
      title={title}
      showHeader={showHeader}
      subtitle={subtitle ?? t("counts.slides", { count })}
      actions={actions}
      busy={busy}
      className={className}
    >
      <PresentationEditor {...editorProps} presentation={presentation} />
    </ArtifactSurface>
  );
}

/** Artifact chrome over the projection-first editor. */
export function PresentationProjectionArtifactSurface({
  projection,
  title: titleProp,
  showHeader,
  subtitle,
  actions,
  busy,
  className,
  ...editorProps
}: PresentationProjectionArtifactSurfaceProps) {
  const t = useOpenGeniText();
  const title =
    titleProp === undefined ? t("artifacts.presentationEditor.presentation") : titleProp;
  const count = projection.slides.length;
  return (
    <ArtifactSurface
      modality="presentation"
      title={title}
      showHeader={showHeader}
      subtitle={subtitle ?? t("counts.slides", { count })}
      actions={actions}
      busy={busy}
      className={className}
    >
      <PresentationProjectionEditor {...editorProps} projection={projection} />
    </ArtifactSurface>
  );
}
