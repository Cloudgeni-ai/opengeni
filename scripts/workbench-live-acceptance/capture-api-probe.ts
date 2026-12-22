import type { CaptureApiRegionalProbeRequest, CaptureApiRegionalProbeResult } from "./receipt";

export async function runCaptureApiRegionalProbe(
  command: string,
  request: CaptureApiRegionalProbeRequest,
): Promise<CaptureApiRegionalProbeResult> {
  const child = Bun.spawn([process.execPath, command], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: captureApiRegionalProbeEnvironment(process.env),
  });
  const timeout = setTimeout(() => child.kill(), 300_000);
  timeout.unref();
  child.stdin.write(JSON.stringify(request));
  child.stdin.end();
  let stdout: string;
  let stderr: string;
  let exitCode: number;
  try {
    [stdout, stderr, exitCode] = await Promise.all([
      readBoundedText(child.stdout, 256 * 1024, "capture API regional probe output"),
      readBoundedText(child.stderr, 256 * 1024, "capture API regional probe diagnostics"),
      child.exited,
    ]);
  } catch (error) {
    child.kill();
    await child.exited.catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  if (exitCode !== 0) {
    const detail = maskKnownPublicEvidenceValues(stderr, [request.cookieHeader])
      .trim()
      .slice(0, 2_048);
    throw new Error(
      `capture API regional probe failed with exit code ${exitCode}${detail ? `: ${detail}` : ""}`,
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    throw new Error("capture API regional probe did not return one JSON object");
  }
  return validateCaptureApiRegionalProbeResult(value, request);
}

/**
 * Mask exact values already known to this public CI/release evidence sink.
 * This intentionally does not scan arbitrary Opengeni content for patterns.
 */
export function maskKnownPublicEvidenceValues(
  value: string,
  knownSecretValues: readonly string[],
): string {
  const secrets = [...new Set(knownSecretValues.filter((candidate) => candidate.length > 0))].sort(
    (left, right) => right.length - left.length,
  );
  return secrets.reduce(
    (result, knownSecretValue) => result.replaceAll(knownSecretValue, "[masked]"),
    value,
  );
}

export function captureApiRegionalProbeEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !entry[0].startsWith("OPENGENI_ACCEPTANCE_"),
    ),
  );
}

async function readBoundedText(
  stream: ReadableStream<Uint8Array>,
  maximumBytes: number,
  label: string,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maximumBytes) throw new Error(`${label} exceeded 256 KiB`);
      text += decoder.decode(next.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

export function validateCaptureApiRegionalProbeResult(
  value: unknown,
  request: CaptureApiRegionalProbeRequest,
): CaptureApiRegionalProbeResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("capture API regional probe result is not an object");
  }
  const result = value as Record<string, unknown>;
  const expectedKeys = [
    "apiImage",
    "apiOrigin",
    "captureRevision",
    "captureTurnId",
    "contentEncoding",
    "decodedBytes",
    "environment",
    "region",
    "runId",
    "sampleCount",
    "samplesMs",
    "schemaVersion",
    "sessionId",
    "sourceSha",
    "workspaceId",
  ];
  if (JSON.stringify(Object.keys(result).sort()) !== JSON.stringify(expectedKeys)) {
    throw new Error("capture API regional probe result fields are invalid");
  }
  const exact: Array<[keyof CaptureApiRegionalProbeResult, unknown]> = [
    ["schemaVersion", "opengeni/workbench-capture-api-regional-probe/v1"],
    ["apiOrigin", new URL(request.apiUrl).origin],
    ["environment", request.environment],
    ["sourceSha", request.sourceSha],
    ["runId", request.runId],
    ["workspaceId", request.workspaceId],
    ["sessionId", request.sessionId],
    ["captureRevision", request.captureRevision],
    ["captureTurnId", request.captureTurnId],
    ["sampleCount", request.repetitions],
    ["region", request.region],
    ["apiImage", request.apiImage],
    ["contentEncoding", "gzip"],
  ];
  for (const [key, expected] of exact) {
    if (result[key] !== expected) throw new Error(`capture API regional probe ${key} mismatch`);
  }
  if (!Number.isSafeInteger(result.decodedBytes) || Number(result.decodedBytes) < 1) {
    throw new Error("capture API regional probe decoded byte count is invalid");
  }
  if (!Array.isArray(result.samplesMs) || result.samplesMs.length !== request.repetitions) {
    throw new Error("capture API regional probe sample count mismatch");
  }
  if (
    result.samplesMs.some(
      (sample) =>
        typeof sample !== "number" || !Number.isFinite(sample) || sample <= 0 || sample > 60_000,
    )
  ) {
    throw new Error("capture API regional probe samples are invalid");
  }
  return result as CaptureApiRegionalProbeResult;
}
