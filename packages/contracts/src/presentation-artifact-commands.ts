/** Canonical identity-free OGAPC001/OGAPQ001/OGAPV001 presentation ABI. */

export * from "./presentation-artifact-commands/commands";
export {
  PRESENTATION_ARTIFACT_COMMAND_VERSION,
  PRESENTATION_ARTIFACT_QUERY_VERSION,
  PRESENTATION_ARTIFACT_QUERY_RESPONSE_VERSION,
  PRESENTATION_ARTIFACT_COMMAND_MAX_BYTES,
  PRESENTATION_ARTIFACT_COMMAND_MAX_COMMANDS,
  PRESENTATION_ARTIFACT_QUERY_MAX_BYTES,
  PRESENTATION_ARTIFACT_QUERY_RESPONSE_MAX_BYTES,
  PRESENTATION_ARTIFACT_QUERY_MAX_NODES,
  PRESENTATION_ARTIFACT_QUERY_MAX_SLIDES,
  PRESENTATION_ARTIFACT_QUERY_MAX_TEXT_BYTES,
  PRESENTATION_ARTIFACT_MAX_COORDINATE,
  PRESENTATION_ARTIFACT_MAX_NAME_BYTES,
  PRESENTATION_ARTIFACT_MAX_TEXT_BYTES,
  PRESENTATION_ARTIFACT_MAX_TEXT_PARAGRAPHS,
  PRESENTATION_ARTIFACT_MAX_TEXT_RUNS,
  PRESENTATION_ARTIFACT_MAX_TABLE_ROWS,
  PRESENTATION_ARTIFACT_MAX_TABLE_COLUMNS,
  PRESENTATION_ARTIFACT_MAX_TABLE_CELLS,
  PRESENTATION_ARTIFACT_MAX_CHART_SERIES,
  PRESENTATION_ARTIFACT_MAX_CHART_POINTS,
  PRESENTATION_ARTIFACT_MAX_GROUP_CHILDREN,
} from "./presentation-artifact-commands/constants";
export * from "./presentation-artifact-commands/query";
export {
  type PresentationArtifactProjectedNode,
  type PresentationArtifactResolvedNode,
  type PresentationArtifactSlideLayoutFacts,
  type PresentationArtifactSlideCatalogItem,
  type PresentationArtifactEditorSceneNode,
  type PresentationArtifactQueryResponse,
  type PresentationArtifactSlideCatalogResponse,
  type PresentationArtifactEditorSlideResponse,
  encodePresentationArtifactQueryResponse,
  decodePresentationArtifactQueryResponse,
  assertCanonicalPresentationArtifactQueryResponseBytes,
} from "./presentation-artifact-commands/query-response";
export * from "./presentation-artifact-commands/types";
