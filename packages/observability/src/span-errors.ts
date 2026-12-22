import type { Attributes } from "./values";

export type TelemetrySpanError = {
  type: string;
  statusCode?: number;
  statusMessage: string;
};

/**
 * External OTLP projection. It intentionally exports only error class/status
 * metadata and never mutates canonical Opengeni errors, events, or history.
 */
export function projectSpanErrorForTelemetry(error: unknown): TelemetrySpanError {
  const statusCode = errorStatusCode(error);
  return {
    type: "OperationError",
    ...(statusCode === undefined ? {} : { statusCode }),
    statusMessage: statusCode === undefined ? "operation failed" : `HTTP ${statusCode}`,
  };
}

function errorStatusCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  try {
    const value = (error as { status?: unknown; statusCode?: unknown }).status;
    const statusCode =
      Number.isInteger(value) && typeof value === "number"
        ? value
        : (error as { statusCode?: unknown }).statusCode;
    return Number.isInteger(statusCode) &&
      typeof statusCode === "number" &&
      statusCode >= 100 &&
      statusCode <= 599
      ? statusCode
      : undefined;
  } catch {
    // OTLP projection must never mask the exact internal failure.
    return undefined;
  }
}

export function errorToAttributes(error: TelemetrySpanError): Attributes {
  return {
    "error.type": error.type,
    ...(error.statusCode === undefined ? {} : { "error.status_code": error.statusCode }),
  };
}
