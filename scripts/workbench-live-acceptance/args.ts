import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { MINIMUM_STEER_REPETITIONS } from "../workbench-acceptance-contract";
import { DEFAULT_CONTROL_BUDGET_MS } from "./constants";

const shaPattern = /^[0-9a-f]{40}$/;

const runIdPattern = /^[a-z0-9][a-z0-9-]{2,63}$/;

export type LiveAcceptanceArgs = {
  apiUrl: string;
  webUrl: string;
  environment: "staging" | "production";
  sourceSha: string;
  runId: string;
  model: string;
  backend: "modal";
  workspaceId?: string;
  outputDir: string;
  /** Capture API reads and fresh-browser navigations: no model usage. */
  repetitions: number;
  /** Real Steer cancellations: each costs two model turns. */
  steerRepetitions: number;
  sessionTimeoutMs: number;
  coldTimeoutMs: number;
  /** Wall-clock budget for all Steer repetitions and the final Pause. */
  controlBudgetMs: number;
  captureApiRegionProbeCommand: string;
  captureApiRegion: string;
  captureApiImage: string;
};

export function parseLiveAcceptanceArgs(argv: string[]): LiveAcceptanceArgs {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!flag?.startsWith("--")) throw new Error(`unexpected argument ${flag ?? "<missing>"}`);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
    if (values.has(flag)) throw new Error(`${flag} may be supplied only once`);
    values.set(flag, value);
    index += 1;
  }
  const allowed = new Set([
    "--api-url",
    "--web-url",
    "--environment",
    "--source-sha",
    "--run-id",
    "--model",
    "--backend",
    "--workspace-id",
    "--output-dir",
    "--repetitions",
    "--steer-repetitions",
    "--session-timeout-ms",
    "--cold-timeout-ms",
    "--control-budget-ms",
    "--capture-api-region-probe-command",
    "--capture-api-region",
    "--capture-api-image",
  ]);
  for (const flag of values.keys()) if (!allowed.has(flag)) throw new Error(`unknown flag ${flag}`);

  const apiUrl = httpsOrigin(required(values, "--api-url"), "--api-url");
  const webUrl = httpsOrigin(required(values, "--web-url"), "--web-url");
  const environment = required(values, "--environment");
  if (environment !== "staging" && environment !== "production") {
    throw new Error("--environment must be staging or production");
  }
  const sourceSha = required(values, "--source-sha");
  if (!shaPattern.test(sourceSha)) throw new Error("--source-sha must be a full lowercase SHA");
  const runId = required(values, "--run-id");
  if (!runIdPattern.test(runId)) throw new Error("--run-id must be 3-64 lowercase safe characters");
  const model = required(values, "--model").trim();
  if (!model) throw new Error("--model must not be empty");
  const backend = values.get("--backend") ?? "modal";
  if (backend !== "modal") throw new Error("live workbench acceptance requires --backend modal");
  const repetitions = integer(values.get("--repetitions") ?? "100", "--repetitions", 100);
  const captureApiRegionProbeCommand = required(values, "--capture-api-region-probe-command");
  if (/\0|[\r\n]/.test(captureApiRegionProbeCommand)) {
    throw new Error("--capture-api-region-probe-command is invalid");
  }
  const captureApiRegion = required(values, "--capture-api-region");
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(captureApiRegion)) {
    throw new Error("--capture-api-region must be a lowercase deployment region");
  }
  const captureApiImage = required(values, "--capture-api-image");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*@sha256:[0-9a-f]{64}$/.test(captureApiImage)) {
    throw new Error("--capture-api-image must be a digest-pinned image reference");
  }
  return {
    apiUrl,
    webUrl,
    environment,
    sourceSha,
    runId,
    model,
    backend,
    ...(values.get("--workspace-id") ? { workspaceId: values.get("--workspace-id")! } : {}),
    outputDir: resolve(values.get("--output-dir") ?? `.agent/evidence/workbench-${runId}`),
    repetitions,
    steerRepetitions: integer(
      values.get("--steer-repetitions") ?? String(MINIMUM_STEER_REPETITIONS),
      "--steer-repetitions",
      MINIMUM_STEER_REPETITIONS,
    ),
    sessionTimeoutMs: integer(
      values.get("--session-timeout-ms") ?? "900000",
      "--session-timeout-ms",
      60_000,
    ),
    coldTimeoutMs: integer(
      values.get("--cold-timeout-ms") ?? "900000",
      "--cold-timeout-ms",
      60_000,
    ),
    controlBudgetMs: integer(
      values.get("--control-budget-ms") ?? String(DEFAULT_CONTROL_BUDGET_MS),
      "--control-budget-ms",
      60_000,
    ),
    captureApiRegionProbeCommand: resolve(captureApiRegionProbeCommand),
    captureApiRegion,
    captureApiImage,
  };
}

export function parseProtectedEmails(value: string): ReadonlySet<string> {
  const emails = value
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  if (emails.length === 0 || emails.some((email) => !email.includes("@"))) {
    throw new Error("OPENGENI_ACCEPTANCE_PROTECTED_EMAILS must list valid protected accounts");
  }
  return new Set(emails);
}

export function assertDedicatedCanaryEmail(
  actual: unknown,
  expected: string,
  protectedEmails: ReadonlySet<string>,
): string {
  if (typeof actual !== "string" || !actual.includes("@")) {
    throw new Error("managed session did not expose a valid email");
  }
  const normalized = actual.trim().toLowerCase();
  const normalizedExpected = expected.trim().toLowerCase();
  if (protectedEmails.has(normalized) || protectedEmails.has(normalizedExpected)) {
    throw new Error("protected manually used account is forbidden for acceptance mutations");
  }
  if (normalized !== normalizedExpected) {
    throw new Error("managed session email does not match the dedicated canary allowlist");
  }
  return normalized;
}

export function parseCookieHeader(header: string): Array<{ name: string; value: string }> {
  const cookies = header
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const separator = part.indexOf("=");
      if (separator <= 0) throw new Error("acceptance cookie header is malformed");
      return { name: part.slice(0, separator), value: part.slice(separator + 1) };
    });
  if (cookies.length === 0) throw new Error("acceptance cookie header is empty");
  return cookies;
}

function required(values: Map<string, string>, flag: string): string {
  const value = values.get(flag)?.trim();
  if (!value) throw new Error(`${flag} is required`);
  return value;
}

function integer(value: string, flag: string, minimum: number): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new Error(`${flag} must be an integer >= ${minimum}`);
  }
  return parsed;
}

function httpsOrigin(value: string, flag: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error(`${flag} must be a credential-free HTTPS origin`);
  }
  return url.origin;
}

export function secret(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`required secret ${name} is not configured`);
  return value;
}

export function safePath(value: string): string {
  try {
    return new URL(value).pathname;
  } catch {
    return "[invalid-url]";
  }
}

export function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
