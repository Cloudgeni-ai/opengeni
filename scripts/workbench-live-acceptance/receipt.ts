import type { WorkspaceCaptureManifest } from "@opengeni/sdk";
import { readFile } from "node:fs/promises";
import { sha256 } from "./args";

export type CaptureApiRegionalProbeRequest = {
  schemaVersion: "opengeni/workbench-capture-api-regional-probe-request/v1";
  apiUrl: string;
  environment: "staging" | "production";
  sourceSha: string;
  runId: string;
  workspaceId: string;
  sessionId: string;
  captureRevision: number;
  captureTurnId: string;
  repetitions: number;
  region: string;
  apiImage: string;
  cookieHeader: string;
};

export type CaptureApiRegionalProbeResult = {
  schemaVersion: "opengeni/workbench-capture-api-regional-probe/v1";
  apiOrigin: string;
  environment: "staging" | "production";
  sourceSha: string;
  runId: string;
  workspaceId: string;
  sessionId: string;
  captureRevision: number;
  captureTurnId: string;
  sampleCount: number;
  region: string;
  apiImage: string;
  decodedBytes: number;
  contentEncoding: "gzip";
  samplesMs: number[];
};

export type Check = {
  id: string;
  status: "passed";
  observedAt: string;
  detail: string;
};

export type Measurement = {
  sampleCount: number;
  unit: "ms";
  p50: number;
  p75: number;
  p95: number;
  p99: number;
  worst: number;
};

export type BrowserRequestFailure = {
  method: string;
  errorText: string;
  path: string;
  resourceType: string;
};

export type BrowserProblems = {
  console: string[];
  page: string[];
  failedRequests: BrowserRequestFailure[];
  badResponses: string[];
  channelA: string[];
};

export type Artifact = { file: string; sha256: string; sizeBytes: number };

export type LiveReceipt = {
  schemaVersion: "opengeni/workbench-live-acceptance/v1";
  generatedAt: string;
  environment: "staging" | "production";
  sourceSha: string;
  runId: string;
  deployment: { apiOrigin: string; webOrigin: string; deploymentRevision: string };
  workspaceId: string;
  sessionId: string;
  captureRevision: number;
  captureStats: WorkspaceCaptureManifest["stats"];
  captureApiRegionProbe: Omit<
    CaptureApiRegionalProbeResult,
    "workspaceId" | "sessionId" | "captureRevision" | "samplesMs"
  >;
  checks: Check[];
  measurements: {
    captureApiResponse: Measurement;
    captureUsableWorkbench: Measurement;
    controlCancellation: Measurement;
  };
  artifacts: Artifact[];
  knownDefects: [];
  failures: [];
};

export type ManagedSession = { user?: { id?: unknown; email?: unknown } };

export function sessionUrl(webUrl: string, workspaceId: string, sessionId: string): string {
  return `${webUrl}/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}`;
}

export function measurement(values: number[]): Measurement {
  if (values.length === 0) throw new Error("measurement requires samples");
  const sorted = [...values].sort((left, right) => left - right);
  return {
    sampleCount: sorted.length,
    unit: "ms",
    p50: round(percentile(sorted, 0.5)),
    p75: round(percentile(sorted, 0.75)),
    p95: round(percentile(sorted, 0.95)),
    p99: round(percentile(sorted, 0.99)),
    worst: round(sorted.at(-1)!),
  };
}

function percentile(sorted: number[], ratio: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)]!;
}

export function round(value: number): number {
  return Math.round(value * 100) / 100;
}

export async function getJson<T>(url: URL, headers: Record<string, string> = {}): Promise<T> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`${url.pathname} returned HTTP ${response.status}`);
  return (await response.json()) as T;
}

export async function artifact(path: string, root: string): Promise<Artifact> {
  const bytes = await readFile(path);
  return {
    file: path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path,
    sha256: sha256(bytes),
    sizeBytes: bytes.byteLength,
  };
}

export function pass(checks: Check[], id: string, detail: string): void {
  checks.push({ id, status: "passed", observedAt: new Date().toISOString(), detail });
}

export function progress(message: string): void {
  process.stdout.write(
    `${JSON.stringify({ status: "running", at: new Date().toISOString(), message })}\n`,
  );
}
