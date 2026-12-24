/** Refusals that name their reason, and failures of the engine rather than the file. */
const PASSED_THROUGH_ERROR_NAMES = new Set([
  "ArtifactLimitError",
  "ArtifactRuntimeError",
  "DocxImportError",
  "PresentationSecurityError",
  "SpreadsheetSecurityError",
  "UnsupportedArtifactFeatureError",
  "UnsupportedPresentationFeatureError",
]);

function isStackOverflow(error: unknown): boolean {
  return error instanceof RangeError && /call stack|recursion/i.test(error.message);
}

/**
 * Builds the editable model from an Office file that passed its package checks.
 * The model's own argument checks throw plain errors, so a value it won't take
 * is reported as a refusal of the file rather than as a programming error.
 */
export function modelOfficeSource<T>(build: () => T, refuse: (detail: string) => Error): T {
  try {
    return build();
  } catch (error) {
    if (error instanceof Error && PASSED_THROUGH_ERROR_NAMES.has(error.name)) throw error;
    // The text of a TypeError can be the JavaScript engine's, which helps nobody.
    const detail = isStackOverflow(error)
      ? ": its content is too long or nested too deeply"
      : error instanceof Error && !(error instanceof TypeError) && error.message
        ? `: ${error.message}`
        : "";
    const refusal = refuse(detail);
    Object.defineProperty(refusal, "cause", { value: error, enumerable: false });
    throw refusal;
  }
}
