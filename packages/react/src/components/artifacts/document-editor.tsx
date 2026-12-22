import { useMemo } from "react";
import { useOpenGeniText } from "../../messages/runtime";
import { ArtifactSurface } from "./artifact-surface";
import { DocumentEditorCore, mapDocumentCommit } from "./document-editor/editor-core";
import { documentViewFromProjection } from "./document-editor/projection-view";
import type {
  DocumentArtifactSurfaceProps,
  DocumentEditorProps,
  DocumentProjectionArtifactSurfaceProps,
  DocumentProjectionEditorProps,
} from "./document-editor/types";
import { asDocumentView } from "./document-editor/view-model";

export * from "./document-editor/types";

/** Compatibility adapter for the public authoring model. */
export function DocumentEditor(props: DocumentEditorProps) {
  return <DocumentEditorCore {...props} document={asDocumentView(props.document)} />;
}

/** Projection-first document editor with one async command boundary. */
export function DocumentProjectionEditor({
  projection,
  commit,
  onCommandError,
  onSelectionChange,
  readOnly = false,
  ...props
}: DocumentProjectionEditorProps) {
  const view = useMemo(() => documentViewFromProjection(projection), [projection]);
  return (
    <DocumentEditorCore
      {...props}
      document={view.document}
      revisionToken={projection.revision}
      readOnly={readOnly || !commit}
      onCommandError={onCommandError}
      blockIdForView={(blockId) => view.externalIdByInternal.get(blockId) ?? blockId}
      onSelectionChange={(selection) =>
        onSelectionChange?.({
          ...selection,
          blockId: view.externalIdByInternal.get(selection.blockId) ?? selection.blockId,
        })
      }
      onCommit={(command) => commit?.(mapDocumentCommit(command, view.externalIdByInternal))}
    />
  );
}

/** Artifact chrome plus the reusable document editor. */
export function DocumentArtifactSurface({
  document,
  title,
  showHeader,
  subtitle,
  busy,
  className,
  editorClassName,
  ...editorProps
}: DocumentArtifactSurfaceProps) {
  const t = useOpenGeniText();
  return (
    <ArtifactSurface
      modality="document"
      title={title}
      showHeader={showHeader}
      subtitle={subtitle}
      busy={busy}
      className={className}
    >
      <DocumentEditor
        {...editorProps}
        document={document}
        ariaLabel={t("artifacts.documentEditor.titleDocument", { title })}
        className={editorClassName}
      />
    </ArtifactSurface>
  );
}

/** Artifact chrome over the projection-first document editor. */
export function DocumentProjectionArtifactSurface({
  projection,
  title,
  showHeader,
  subtitle,
  actions,
  busy,
  className,
  editorClassName,
  ...editorProps
}: DocumentProjectionArtifactSurfaceProps) {
  const t = useOpenGeniText();
  return (
    <ArtifactSurface
      modality="document"
      title={title}
      showHeader={showHeader}
      subtitle={subtitle}
      actions={actions}
      busy={busy}
      className={className}
    >
      <DocumentProjectionEditor
        {...editorProps}
        projection={projection}
        ariaLabel={t("artifacts.documentEditor.titleDocument", { title })}
        className={editorClassName}
      />
    </ArtifactSurface>
  );
}
