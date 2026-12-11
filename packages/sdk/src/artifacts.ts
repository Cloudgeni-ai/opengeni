/** Artifact-only API client entry; keeps unrelated SDK surfaces out of editor bundles. */
export { OpenGeniClient } from "./artifact-client";
export {
  EDITABLE_ARTIFACT_EXPORT_DEADLINE_MS,
  EDITABLE_ARTIFACT_PDF_EXPORT_DEADLINE_MS,
  EDITABLE_ARTIFACT_OFFICE_FORMAT,
  exportEditableArtifact,
} from "./editable-artifact-export";
export type {
  EditableArtifactExport,
  EditableArtifactExportClient,
  ExportEditableArtifactOptions,
} from "./editable-artifact-export";
export type {
  CreateEditableArtifactMaterializationRequest,
  CreateEditableArtifactResourceRequest,
  EditableArtifactListResource,
  EditableArtifactMaterializationFormat,
  EditableArtifactMaterializationJobResource,
  EditableArtifactMaterializationResultResource,
  EditableArtifactPinnedVersionResource,
  EditableArtifactResource,
  ListSessionEditableArtifactResourcesOptions,
  PinEditableArtifactVersionRequest,
  ReadEditableArtifactMaterializationOptions,
  ReadEditableArtifactResourceOptions,
} from "./editable-artifact-resources";
export type {
  FetchLike,
  FetchResponse,
  GetSessionOptions,
  OpenGeniClientOptions,
  OpenGeniRequestOptions,
} from "./client";
