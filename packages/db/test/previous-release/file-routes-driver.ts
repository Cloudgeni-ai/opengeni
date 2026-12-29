// Runs in its own process with the previous release's tree (see
// file-read-through-previous-release-postgres.test.ts). Every module, and
// every dependency of those modules, is loaded from that tree, so the routes
// below are the previous release's own API file routes, queries and RLS scope
// statement, unchanged, against whatever schema DATABASE_URL has.
//
// Input (PREVIOUS_RELEASE_INPUT, JSON): the tree, the runtime database URL,
// the delegation secret, the workspace, the readers and the requests to make.
// Output (stdout, one JSON line): each request's status, the ids each reader
// lists, and the object keys any route signed a download URL for.
import { join } from "node:path";
import { pathToFileURL } from "node:url";

type Input = {
  tree: string;
  databaseUrl: string;
  secret: string;
  accountId: string;
  workspaceId: string;
  readers: { name: string; subjectId: string; principalKind: "human_session" | "service" }[];
  requests: { method: "GET" | "POST"; path: string }[];
};

const input = JSON.parse(process.env.PREVIOUS_RELEASE_INPUT ?? "") as Input;
const api = join(input.tree, "apps/api");
// oxlint-disable-next-line typescript/no-explicit-any -- modules of another release
const load = async (specifier: string): Promise<any> =>
  await import(
    specifier.startsWith("/")
      ? pathToFileURL(specifier).href
      : pathToFileURL(Bun.resolveSync(specifier, api)).href
  );

const { signDelegatedAccessToken } = await load("@opengeni/contracts");
const { createDb } = await load("@opengeni/db");
const { testSettings } = await load("@opengeni/testing/settings");
const { Hono } = await load("hono");
const { registerFileRoutes } = await load(join(api, "src/routes/files.ts"));

const signed: string[] = [];
// Every object exists and reads back four bytes: a route that reaches storage
// serves the file, so only the database decides what these routes refuse.
const objectStorage = {
  bucket: "previous-release-test-bucket",
  backend: "s3-compatible",
  maxSinglePutSizeBytes: 5_000_000_000,
  async headObject() {
    return { ContentLength: 4, ContentType: "audio/mpeg", Metadata: {} };
  },
  async fileExists() {
    return true;
  },
  async getFileRange() {
    return Uint8Array.of(0xff, 0xf3, 0x44, 0xc4);
  },
  async getFileBytes() {
    return Uint8Array.of(0xff, 0xf3, 0x44, 0xc4);
  },
  async createGetUrl(args: { key: string }) {
    signed.push(args.key);
    return {
      url: `https://storage.example.test/${encodeURIComponent(args.key)}?signature=opaque`,
      expiresAt: new Date(Date.now() + 300_000),
    };
  },
};

const client = createDb(input.databaseUrl, { max: 2 });
try {
  const app = new Hono();
  registerFileRoutes(app, {
    settings: testSettings({ productAccessMode: "managed", delegationSecret: input.secret }),
    db: client.db,
    objectStorage,
    managedAuth: null,
  });
  const statuses: Record<string, Record<string, number>> = {};
  const listed: Record<string, string[]> = {};
  for (const reader of input.readers) {
    const authorization = `Bearer ${await signDelegatedAccessToken(input.secret, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      subjectId: reader.subjectId,
      permissions: ["files:read"],
      principalKind: reader.principalKind,
      exp: Math.floor(Date.now() / 1000) + 3_600,
    })}`;
    const request = (method: string, path: string) =>
      app.request(`http://x${path}`, { method, headers: { authorization } });
    statuses[reader.name] = {};
    for (const { method, path } of input.requests) {
      const response = await request(method, path);
      await response.arrayBuffer();
      statuses[reader.name]![`${method} ${path}`] = response.status;
    }
    listed[reader.name] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const query = new URLSearchParams({ limit: "50", ...(cursor ? { cursor } : {}) });
      const response = await request("GET", `/v1/workspaces/${input.workspaceId}/files?${query}`);
      if (response.status !== 200) throw new Error(`file list answered ${response.status}`);
      const body = (await response.json()) as { files: { id: string }[]; nextCursor?: string };
      listed[reader.name]!.push(...body.files.map((file) => file.id));
      if (!body.nextCursor) break;
      cursor = body.nextCursor;
    }
  }
  console.log(JSON.stringify({ statuses, listed, signed }));
} finally {
  await client.close();
}
