import { createHash } from "node:crypto";
import { ANTIGRAVITY_BASE_URL } from "./constants";
import { antigravityGeminiQuota, type AntigravityQuotaWindow } from "./quota";
import { GO_HTTP_USER_AGENT, antigravityWire } from "./wire";

/**
 * What the official Antigravity CLI identifies itself as. The version and its
 * build number are deployment settings so they can follow CLI releases.
 */
export type AntigravityClientIdentity = { version: string; build: string };

export const ANTIGRAVITY_ACCOUNT_TRACK = "consumer";
export const ANTIGRAVITY_AICODE_URL = "https://aicode.googleapis.com";
export const ANTIGRAVITY_BUSINESS_AICODE_URL = "https://businessaicode.googleapis.com";
export const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
export const ANTIGRAVITY_TRAJECTORY_SOURCE = "CORTEX_TRAJECTORY_SOURCE_CLI";

function goOs(): string {
  return process.platform === "win32" ? "windows" : process.platform;
}

function goArch(): string {
  return (
    ({ x64: "amd64", ia32: "386", arm64: "arm64", arm: "arm" } as Record<string, string>)[
      process.arch
    ] ?? process.arch
  );
}

export function isAntigravityClientIdentity(
  identity: Partial<AntigravityClientIdentity> | undefined,
): identity is AntigravityClientIdentity {
  return (
    typeof identity?.version === "string" &&
    /^\d+\.\d+\.\d+$/u.test(identity.version) &&
    typeof identity.build === "string" &&
    /^\d{1,20}$/u.test(identity.build)
  );
}

/** The CLI's own User-Agent. Sign-in calls are sent before an auth method is chosen. */
export function antigravityUserAgent(identity: AntigravityClientIdentity, signedIn = true): string {
  return (
    `antigravity/cli/${identity.version} (aidev_client; os_type=${goOs()}; arch=${goArch()}; ` +
    `cl=${identity.build}${signedIn ? `; auth_method=${ANTIGRAVITY_ACCOUNT_TRACK}` : ""})`
  );
}

/** Headers of a CLI request to a Google AI Code service. */
export function antigravityHeaders(
  identity: AntigravityClientIdentity,
  accessToken: string,
  options: { json?: boolean; gzip?: boolean; signedIn?: boolean } = {},
): Record<string, string> {
  return {
    "User-Agent": antigravityUserAgent(identity, options.signedIn ?? true),
    Authorization: `Bearer ${accessToken}`,
    ...(options.gzip ? { "Content-Encoding": "gzip" } : {}),
    ...(options.json ? { "Content-Type": "application/json" } : {}),
    "X-Aicode-Account-Track": ANTIGRAVITY_ACCOUNT_TRACK,
  };
}

function digest(seed: string, label: string): Buffer {
  return createHash("sha256")
    .update("opengeni-antigravity-ids-v1\0")
    .update(label)
    .update("\0")
    .update(seed)
    .digest();
}

/** A random-looking (version 4 shaped) UUID that is stable for its seed. */
export function antigravityDerivedUuid(seed: string, label: string): string {
  const bytes = digest(seed, label).subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The CLI's per-conversation session id: a signed 64-bit integer written in decimal. Its sign and
 * magnitude are uniformly random there (positive and negative, 18 or 19 digits); this one is
 * stable for its seed.
 */
export function antigravityDerivedSessionId(seed: string): string {
  return BigInt.asIntN(64, digest(seed, "session").readBigUInt64BE(0)).toString();
}

export type AntigravityConversationIds = {
  cascadeId: string;
  trajectoryId: string;
  sessionId: string;
  seed: string;
};

/** One Opengeni conversation is one CLI conversation (cascade and trajectory). */
export function antigravityConversationIds(seed: string): AntigravityConversationIds {
  return {
    cascadeId: antigravityDerivedUuid(seed, "cascade"),
    trajectoryId: antigravityDerivedUuid(seed, "trajectory"),
    sessionId: antigravityDerivedSessionId(seed),
    seed,
  };
}

type Content = { role: "user" | "model"; parts: Record<string, unknown>[] };

const isReply = (content: Content) =>
  content.parts.some((part) => Object.hasOwn(part, "functionResponse"));

/**
 * The CLI numbers every conversation item as a step. A request generates the
 * step after the last one; each later user turn is an inbound edge, and the
 * previous turn's execution is named by its own id.
 */
export function antigravityStepFacts(contents: Content[]) {
  const edges: number[] = [];
  for (let index = 1; index < contents.length; index++) {
    const current = contents[index]!;
    const next = contents[index + 1];
    if (current.role !== "user") continue;
    const startsAfterModel = contents.slice(0, index).some((item) => item.role === "model");
    if (startsAfterModel && next?.role !== "user") edges.push(index);
  }
  return {
    lastStepIndex: contents.length - 1,
    step: contents.length,
    generated: contents.filter((item) => item.role === "model" && !isReply(item)).length,
    edges,
  };
}

export function antigravityRequestId(
  ids: AntigravityConversationIds,
  contents: Content[],
  now: number,
) {
  return `agent/${ids.cascadeId}/${now}/${ids.trajectoryId}/${antigravityStepFacts(contents).step}`;
}

/** The CLI's request labels, in the sorted order its JSON encoder writes a map. */
export function antigravityLabels(
  ids: AntigravityConversationIds,
  contents: Content[],
  modelEnum: string,
): Record<string, string> {
  const facts = antigravityStepFacts(contents);
  const labels: Record<string, string> = {
    cascade_id: ids.cascadeId,
    ...(facts.edges.length
      ? {
          inbound_edges: facts.edges.map((edge) => `${edge}=`).join(","),
          last_execution_id: antigravityDerivedUuid(
            ids.seed,
            `execution:${facts.edges.length - 1}`,
          ),
        }
      : {}),
    last_step_index: String(facts.lastStepIndex),
    model_enum: modelEnum,
    request_id: `${ids.trajectoryId}-${facts.generated}`,
    root_cascade_id: ids.cascadeId,
    trajectory_id: ids.trajectoryId,
    trajectory_source: ANTIGRAVITY_TRAJECTORY_SOURCE,
    used_claude: "false",
    used_claude_conservative: "false",
    used_non_gemini_model: "false",
  };
  return Object.fromEntries(
    Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

export type AntigravityModelFacts = { modelEnum: string; maxOutputTokens: number };

/** Model facts the service reports per account; kept from each discovery. */
const modelFacts = new Map<string, AntigravityModelFacts>();

export function rememberAntigravityModels(models: unknown) {
  if (!models || typeof models !== "object" || Array.isArray(models)) return;
  for (const [slug, raw] of Object.entries(models as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object") continue;
    const { model, maxOutputTokens } = raw as Record<string, unknown>;
    if (
      typeof model === "string" &&
      /^[A-Z0-9_]{1,64}$/u.test(model) &&
      typeof maxOutputTokens === "number" &&
      Number.isSafeInteger(maxOutputTokens) &&
      maxOutputTokens > 0
    )
      modelFacts.set(slug, { modelEnum: model, maxOutputTokens });
  }
}

export function antigravityModelFacts(slug: string): AntigravityModelFacts | undefined {
  return modelFacts.get(slug);
}

/**
 * `gemini-…-low|medium|high|xhigh` is the CLI's thinking level for that model. The service
 * names three levels; the CLI sends the fourth as the number 100 (observed for every
 * `-xhigh` model).
 */
export function antigravityThinkingLevel(
  slug: string,
): "LOW" | "MEDIUM" | "HIGH" | 100 | undefined {
  const suffix = /-(low|medium|high|xhigh)$/u.exec(slug)?.[1];
  return suffix === "xhigh"
    ? 100
    : (suffix?.toUpperCase() as "LOW" | "MEDIUM" | "HIGH" | undefined);
}

type Call = { method: "GET" | "POST"; url: string; body?: unknown; go?: boolean; auth?: boolean };

async function drain(response: Response): Promise<unknown> {
  const text = await response.text().catch(() => "");
  if (!response.ok) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The calls the CLI makes before it sends each turn: account and tier checks,
 * admin controls, quota, the model list, experiments and the AI Code config,
 * plus the profile it shows. Only the model facts and the quota summary are
 * kept; failures are ignored here because the turn's own request reports them.
 * Telemetry is never imitated. Returns the summary's Gemini windows (null when
 * it was not read), which explain a later usage-limit refusal of the turn.
 */
export async function antigravityTurnPreamble(input: {
  identity: AntigravityClientIdentity;
  accessToken: string;
  projectId: string;
  trajectoryId: string;
  newConversation: boolean;
  signal?: AbortSignal;
  /** Receives the quota summary; awaited after the calls, its failure ignored. */
  onQuotaSummary?: (summary: unknown) => Promise<void> | void;
}): Promise<{ quota: AntigravityQuotaWindow[] | null }> {
  const { identity, accessToken, projectId, signal } = input;
  let recorded: Promise<void> | undefined;
  let quotaWindows: AntigravityQuotaWindow[] | null = null;
  const cloud = (method: string, body: unknown): Call => ({
    method: "POST",
    url: `${ANTIGRAVITY_BASE_URL}/v1internal:${method}`,
    body,
  });
  const send = async (call: Call) => {
    signal?.throwIfAborted();
    const body =
      call.body === undefined ? undefined : new TextEncoder().encode(JSON.stringify(call.body));
    const headers = call.go
      ? {
          "User-Agent": GO_HTTP_USER_AGENT,
          ...(call.auth === false ? {} : { Authorization: `Bearer ${accessToken}` }),
        }
      : antigravityHeaders(identity, accessToken, { json: body !== undefined });
    try {
      return await drain(
        await antigravityWire.request({
          method: call.method,
          url: call.url,
          headers,
          ...(body ? { body } : {}),
          ...(signal ? { signal } : {}),
        }),
      );
    } catch (error) {
      signal?.throwIfAborted();
      void error;
      return undefined;
    }
  };
  const profile = async () => {
    const user = await send({ method: "GET", url: GOOGLE_USERINFO_URL, go: true });
    const picture = (user as { picture?: unknown } | undefined)?.picture;
    if (typeof picture !== "string") return;
    let url: URL;
    try {
      url = new URL(picture);
    } catch {
      return;
    }
    if (url.protocol === "https:" && url.hostname.endsWith(".googleusercontent.com"))
      await send({ method: "GET", url: url.href, go: true, auth: false });
  };
  const project = { project: projectId };
  const load = cloud("loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY" } });
  await Promise.all([
    profile(),
    (async () => {
      await send(load);
      await send(cloud("fetchAdminControls", project));
      await send(cloud("fetchUserInfo", project));
      const quota = await send(cloud("retrieveUserQuotaSummary", project));
      quotaWindows = antigravityGeminiQuota(quota);
      const record = input.onQuotaSummary;
      if (quota !== undefined && record)
        recorded = Promise.resolve()
          .then(() => record(quota))
          .catch(() => undefined);
      const models = await send(cloud("fetchAvailableModels", project));
      rememberAntigravityModels((models as { models?: unknown } | undefined)?.models);
    })(),
  ]);
  const config: Call = { method: "GET", url: `${ANTIGRAVITY_AICODE_URL}/v1alpha:fetchConfig` };
  await Promise.all([
    profile(),
    (async () => {
      await send(cloud("listExperiments", project));
      await Promise.all([send(config), send(config)]);
      await send(load);
      await send(cloud("fetchUserInfo", project));
    })(),
  ]);
  if (input.newConversation)
    await send(cloud("writeTrajectoryAcls", { trajectoryId: input.trajectoryId }));
  await send(load);
  await recorded;
  return { quota: quotaWindows };
}

/** How often the CLI re-reads its AI Code configuration while it runs. */
export const ANTIGRAVITY_CONFIG_POLL_MS = 60_000;

/** One AI Code configuration read, as the CLI's background poll makes it. */
export async function antigravityPollConfig(input: {
  identity: AntigravityClientIdentity;
  accessToken: string;
  signal?: AbortSignal;
}) {
  try {
    await drain(
      await antigravityWire.request({
        method: "GET",
        url: `${ANTIGRAVITY_AICODE_URL}/v1alpha:fetchConfig`,
        headers: antigravityHeaders(input.identity, input.accessToken),
        ...(input.signal ? { signal: input.signal } : {}),
      }),
    );
  } catch (error) {
    input.signal?.throwIfAborted();
    void error;
  }
}

/** The model list alone, when a request needs model facts no turn has fetched yet. */
export async function antigravityFetchModels(input: {
  identity: AntigravityClientIdentity;
  accessToken: string;
  projectId: string;
  signal?: AbortSignal;
}) {
  try {
    const response = await antigravityWire.request({
      method: "POST",
      url: `${ANTIGRAVITY_BASE_URL}/v1internal:fetchAvailableModels`,
      headers: antigravityHeaders(input.identity, input.accessToken, { json: true }),
      body: new TextEncoder().encode(JSON.stringify({ project: input.projectId })),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const value = (await drain(response)) as { models?: unknown } | undefined;
    rememberAntigravityModels(value?.models);
  } catch (error) {
    input.signal?.throwIfAborted();
    void error;
  }
}
