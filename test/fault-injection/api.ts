import type { Cluster, ManagedProcess } from "./cluster";
import type { Rng } from "./rng";

/**
 * The workload's HTTP client: every call goes to a random live API process.
 * Calls carry idempotency keys, so a call whose answer was lost (the API was
 * killed, stopped or cut off mid-request) is retried against another API
 * until it gets a definite answer or its deadline passes.
 */
export type ApiResult = {
  status: number;
  body: unknown;
  api: string;
  attempts: number;
};

export class ApiUnavailable extends Error {}

export class ApiClient {
  /** The default workspace (the local access mode's), never moved. */
  workspaceId = "";
  /** Every workspace the workload uses: the default one first. */
  workspaces: string[] = [];

  constructor(
    private readonly cluster: Cluster,
    private readonly rng: Rng,
  ) {}

  private pickApi(): ManagedProcess | undefined {
    const live = this.cluster.liveApis();
    return live.length === 0 ? undefined : this.rng.pick(live);
  }

  async init(deadlineMs = 120_000): Promise<void> {
    const result = await this.raw("GET", "/v1/access/me", undefined, deadlineMs);
    this.workspaceId = (result.body as { defaultWorkspaceId: string }).defaultWorkspaceId;
    this.workspaces = [this.workspaceId];
  }

  /** Create `count` more workspaces in the default account. */
  async addWorkspaces(count: number, prefix: string): Promise<string[]> {
    const created: string[] = [];
    for (let index = 1; index <= count; index += 1) {
      const result = await this.raw(
        "POST",
        "/v1/workspaces",
        { name: `${prefix} ${index}` },
        120_000,
      );
      if (result.status !== 201) {
        throw new Error(
          `creating workspace ${index} failed: HTTP ${result.status} ${JSON.stringify(result.body).slice(0, 300)}`,
        );
      }
      created.push((result.body as { id: string }).id);
    }
    this.workspaces.push(...created);
    return created;
  }

  /** A workspace-scoped call (path below /v1/workspaces/:workspaceId), in the default workspace unless given. */
  async call(
    method: string,
    path: string,
    body?: unknown,
    deadlineMs = 90_000,
    workspaceId = this.workspaceId,
  ): Promise<ApiResult> {
    return await this.raw(method, `/v1/workspaces/${workspaceId}${path}`, body, deadlineMs);
  }

  async raw(method: string, path: string, body: unknown, deadlineMs: number): Promise<ApiResult> {
    const deadline = Date.now() + deadlineMs;
    let attempts = 0;
    let lastError = "";
    while (Date.now() < deadline) {
      const api = this.pickApi();
      if (!api) {
        await Bun.sleep(250);
        continue;
      }
      attempts += 1;
      try {
        const response = await fetch(`${this.cluster.apiBase(api)}${path}`, {
          method,
          headers: { "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(Math.min(20_000, Math.max(1_000, deadline - Date.now()))),
        });
        const text = await response.text();
        // An API whose database is unreachable answers 5xx: try another.
        if (response.status >= 500) {
          lastError = `${api.name} HTTP ${response.status}: ${text.slice(0, 200)}`;
          await Bun.sleep(200 + this.rng.int(0, 300));
          continue;
        }
        let parsed: unknown = text;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          // Keep the text.
        }
        return { status: response.status, body: parsed, api: api.name, attempts };
      } catch (error) {
        lastError = `${api.name}: ${error instanceof Error ? error.message : String(error)}`;
        await Bun.sleep(200 + this.rng.int(0, 300));
      }
    }
    throw new ApiUnavailable(`${method} ${path} had no definite answer: ${lastError}`);
  }
}
