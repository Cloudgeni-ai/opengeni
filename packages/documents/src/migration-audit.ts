import { createHash } from "node:crypto";

export function validateDocumentMigrationAuditLimit(value: number | undefined): number {
  const limit = value ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("document migration audit limit must be between 1 and 100");
  }
  return limit;
}

type DocumentMigrationAuditCursor = { timestamp: string | null; id: string };

function documentMigrationAuditCursorScope(parts: string[]): string {
  return createHash("sha256")
    .update(JSON.stringify(["document-migration-audit", 1, ...parts]), "utf8")
    .digest("hex")
    .slice(0, 32);
}

export function encodeDocumentMigrationAuditCursor(
  parts: string[],
  cursor: DocumentMigrationAuditCursor,
): string {
  return Buffer.from(
    JSON.stringify({
      v: 1,
      s: documentMigrationAuditCursorScope(parts),
      t: cursor.timestamp,
      i: cursor.id,
    }),
    "utf8",
  ).toString("base64url");
}

export function decodeDocumentMigrationAuditCursor(
  value: string,
  parts: string[],
  requireTimestamp: boolean,
): DocumentMigrationAuditCursor {
  try {
    if (!value || value.length > 1_024) throw new Error("cursor length");
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) throw new Error("cursor encoding");
    const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    if (
      Object.keys(parsed).sort().join(",") !== "i,s,t,v" ||
      parsed.v !== 1 ||
      parsed.s !== documentMigrationAuditCursorScope(parts) ||
      typeof parsed.i !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        parsed.i,
      ) ||
      (requireTimestamp
        ? typeof parsed.t !== "string" || !Number.isFinite(new Date(parsed.t).getTime())
        : parsed.t !== null)
    ) {
      throw new Error("cursor payload");
    }
    return {
      timestamp: typeof parsed.t === "string" ? parsed.t : null,
      id: parsed.i,
    };
  } catch {
    // No cause: the API answers by the innermost message, which must stay this one.
    throw new Error("invalid document migration audit cursor");
  }
}
