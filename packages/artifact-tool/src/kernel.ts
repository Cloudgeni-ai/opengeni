export type ArtifactModality = "spreadsheet" | "presentation" | "document";
export type ArtifactKernelCapabilities = {
  modality: ArtifactModality;
  modelSchemaVersion: number;
  operationSchemaVersion: number;
  inspect: boolean;
  calculate: boolean;
  layout: boolean;
  renderFormats: readonly string[];
  importFormats: readonly string[];
  exportFormats: readonly string[];
  collaboration: boolean;
};

export type ArtifactCommand = {
  code: string;
  targetId?: string;
  precondition?: {
    objectRevision?: number;
    exists?: boolean;
  };
  payload?: unknown;
};
