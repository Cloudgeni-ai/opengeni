/** The local dev stack the seed writes to: safety gate, credentials and API client. */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OWNER } from "./people";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

export function fail(message: string): never {
  console.error(`dev-seed-design-preview: ${message}`);
  process.exit(1);
}

function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const values: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match) values[match[1]!] = match[2]!.replace(/^['"]|['"]$/g, "");
  }
  return values;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

// ---------------------------------------------------------------------------
// Safety gate
// ---------------------------------------------------------------------------
if (!flag("--yes")) {
  fail("refusing to run without --yes (this writes fake data into the local dev stack).");
}
export const runtime = readEnvFile(resolve(repositoryRoot, ".env.runtime"));
if (!runtime.OPENGENI_API_PORT) {
  fail("no .env.runtime with OPENGENI_API_PORT; start this worktree's stack with `bun run dev`.");
}
const stackApi = `http://127.0.0.1:${runtime.OPENGENI_API_PORT}`;
export const API = (option("--api") ?? stackApi).replace(/\/$/, "");
{
  const url = new URL(API);
  if (!LOOPBACK.has(url.hostname)) fail(`API ${API} is not loopback.`);
  if (url.port !== runtime.OPENGENI_API_PORT) {
    fail(`API ${API} is not this worktree's dev stack (port ${runtime.OPENGENI_API_PORT}).`);
  }
}
export const migrationsUrl = runtime.OPENGENI_MIGRATIONS_DATABASE_URL;
if (migrationsUrl && !LOOPBACK.has(new URL(migrationsUrl).hostname)) {
  fail("the worktree database URL is not loopback.");
}

const clientConfig = (await (await fetch(`${API}/v1/config/client`)).json()) as {
  apiContractRevision: string;
  productAccessMode: string;
};
if (clientConfig.productAccessMode !== "managed") {
  fail(`API product access mode is ${clientConfig.productAccessMode}; expected managed.`);
}
export const CONTRACT = clientConfig.apiContractRevision;
// Browser origin the web dev server serves; Better Auth checks it on cookie requests.
export const ORIGIN =
  readEnvFile(resolve(repositoryRoot, ".env")).OPENGENI_PUBLIC_BASE_URL ?? "http://127.0.0.1:3000";

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------
export const credentialsPath =
  option("--credentials") ?? resolve(homedir(), ".config/opengeni-design-preview/credentials");
export const credentials = readEnvFile(credentialsPath);
if (!credentials.OWNER_PASSWORD || !credentials.PEOPLE_PASSWORD) {
  credentials.OWNER_EMAIL = "bendik@acme.dev";
  credentials.OWNER_PASSWORD ||= randomBytes(18).toString("base64url");
  credentials.PEOPLE_PASSWORD ||= randomBytes(18).toString("base64url");
  mkdirSync(dirname(credentialsPath), { recursive: true, mode: 0o700 });
  writeFileSync(
    credentialsPath,
    [
      "# Opengeni design-preview stack (local fake data only).",
      `# Sign in at ${ORIGIN}`,
      `URL=${ORIGIN}`,
      `OWNER_EMAIL=${credentials.OWNER_EMAIL}`,
      `OWNER_PASSWORD=${credentials.OWNER_PASSWORD}`,
      "# Every other seeded @acme.dev person uses this password.",
      `PEOPLE_PASSWORD=${credentials.PEOPLE_PASSWORD}`,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  chmodSync(credentialsPath, 0o600);
  console.log(`Wrote credentials to ${credentialsPath}`);
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
export class Client {
  cookie: string | null = null;
  constructor(readonly label: string) {}

  async request<T = any>(
    method: string,
    path: string,
    body?: unknown,
    options: { allow?: number[] } = {},
  ): Promise<{ status: number; body: T; headers: Headers }> {
    const headers: Record<string, string> = { origin: ORIGIN };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (method !== "GET") headers["x-opengeni-api-contract"] = CONTRACT;
    if (this.cookie) headers.cookie = this.cookie;
    const response = await fetch(`${API}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = response.headers.getSetCookie?.() ?? [];
    for (const value of setCookie) {
      const pair = value.split(";")[0]!;
      // An https public origin makes Better Auth use the __Secure- cookie prefix.
      if (/^(?:__Secure-)?better-auth\.session_token=/.test(pair)) this.cookie = pair;
    }
    const text = await response.text();
    let parsed: any = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // keep text
    }
    if (!response.ok && !(options.allow ?? []).includes(response.status)) {
      throw new Error(
        `[${this.label}] ${method} ${path} -> ${response.status}: ${text.slice(0, 600)}`,
      );
    }
    return {
      status: response.status,
      body: parsed as T,
      headers: response.headers,
    };
  }
  get<T = any>(path: string) {
    return this.request<T>("GET", path).then((r) => r.body);
  }
  post<T = any>(path: string, body?: unknown) {
    return this.request<T>("POST", path, body ?? {}).then((r) => r.body);
  }
  put<T = any>(path: string, body: unknown) {
    return this.request<T>("PUT", path, body).then((r) => r.body);
  }
  patch<T = any>(path: string, body: unknown) {
    return this.request<T>("PATCH", path, body).then((r) => r.body);
  }
  del(path: string) {
    return this.request("DELETE", path, undefined, { allow: [404] });
  }
}

export async function signIn(name: string, email: string, password: string): Promise<Client> {
  const client = new Client(name);
  const signInResult = await client.request(
    "POST",
    "/v1/auth/sign-in/email",
    { email, password },
    { allow: [401, 403] },
  );
  if (signInResult.status === 200 && client.cookie) return client;
  await client.request("POST", "/v1/auth/sign-up/email", {
    name,
    email,
    password,
  });
  if (!client.cookie) {
    await client.request("POST", "/v1/auth/sign-in/email", { email, password });
  }
  if (!client.cookie) fail(`could not obtain a session for ${email}`);
  console.log(`  signed up ${name} <${email}>`);
  return client;
}

// Email sign-in is throttled per email and source (10 per 15 minutes), and the
// web dev server proxies the owner's browser from the same loopback source, so
// reruns reuse a cached owner session instead of signing in again.
const sessionCachePath = resolve(dirname(credentialsPath), "owner-session");
export async function ownerClient(): Promise<Client> {
  if (existsSync(sessionCachePath)) {
    const cached = new Client(OWNER.name);
    cached.cookie = readFileSync(sessionCachePath, "utf8").trim();
    const session = await cached.request("GET", "/v1/auth/get-session", undefined, {
      allow: [401, 403],
    });
    if (session.status === 200 && session.body?.user?.email === OWNER.email) return cached;
  }
  const client = await signIn(OWNER.name, OWNER.email, credentials.OWNER_PASSWORD!);
  writeFileSync(sessionCachePath, `${client.cookie}\n`, { mode: 0o600 });
  return client;
}

export const log = (message: string) => console.log(message);
