export class EditableArtifactPersistenceError extends Error {
  constructor(
    readonly code:
      | "not_found"
      | "conflict"
      | "corrupt_history"
      | "history_limit"
      | "outbox_lease_conflict"
      | "transient",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "EditableArtifactPersistenceError";
  }
}

export function corrupt(message: string): EditableArtifactPersistenceError {
  return new EditableArtifactPersistenceError("corrupt_history", message);
}

export function conflict(message: string): EditableArtifactPersistenceError {
  return new EditableArtifactPersistenceError("conflict", message);
}

export function outboxLeaseConflict(): EditableArtifactPersistenceError {
  return new EditableArtifactPersistenceError(
    "outbox_lease_conflict",
    "Live outbox record is not leased by this publisher",
  );
}

export function mapPersistenceError(error: unknown, message: string): Error {
  if (error instanceof EditableArtifactPersistenceError) return error;
  const code = errorCode(error);
  if (code === "23503" || code === "23505" || code === "23514" || code === "23P01") {
    return new EditableArtifactPersistenceError("conflict", message, { cause: error });
  }
  if (
    code === "40001" ||
    code === "40P01" ||
    code === "55P03" ||
    code === "57014" ||
    code.startsWith("08") ||
    code === "57P01" ||
    code === "57P02" ||
    code === "57P03"
  ) {
    return new EditableArtifactPersistenceError("transient", message, { cause: error });
  }
  return error instanceof Error ? error : new Error(message, { cause: error });
}

export function errorCode(error: unknown): string {
  const seen = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < 8 && current !== null && current !== undefined; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const value = objectProperty(current, "code");
    if (typeof value === "string" && /^[0-9A-Z]{5}$/.test(value)) return value;
    current = objectProperty(current, "cause");
  }
  return "";
}

function objectProperty(value: unknown, key: string): unknown {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) {
    return undefined;
  }
  return Reflect.get(value, key);
}
