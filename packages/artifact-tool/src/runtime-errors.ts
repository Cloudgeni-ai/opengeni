export type ArtifactRuntimeErrorCode =
  | "ARTIFACT_RUNTIME_INCOMPATIBLE"
  | "ARTIFACT_RUNTIME_INTEGRITY"
  | "ARTIFACT_RUNTIME_MANIFEST_INVALID"
  | "ARTIFACT_RUNTIME_PROJECTION_PARITY"
  | "ARTIFACT_RUNTIME_UNAVAILABLE"
  | "ARTIFACT_RUNTIME_UNSUPPORTED_TARGET";

export class ArtifactRuntimeError extends Error {
  readonly code: ArtifactRuntimeErrorCode;

  constructor(code: ArtifactRuntimeErrorCode, message: string, options?: ErrorOptions) {
    super(`[${code}] ${message}`, options);
    this.name = "ArtifactRuntimeError";
    this.code = code;
  }
}

export function incompatible(message: string): never {
  throw new ArtifactRuntimeError("ARTIFACT_RUNTIME_INCOMPATIBLE", message);
}

export function invalid(message: string): never {
  throw new ArtifactRuntimeError("ARTIFACT_RUNTIME_MANIFEST_INVALID", message);
}

export function integrity(message: string): never {
  throw new ArtifactRuntimeError("ARTIFACT_RUNTIME_INTEGRITY", message);
}
