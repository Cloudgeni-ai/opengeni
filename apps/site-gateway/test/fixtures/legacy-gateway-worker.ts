/**
 * A Worker for test/site-db-relocation.miniflare.test.ts: the real gateway,
 * plus a test-only path that reaches a Site's legacy Durable Object (plain
 * `idFromName(siteId)`) the way an earlier gateway release did, with no
 * location headers, or as the Site's EU object would (`x-test-role: relay`).
 *
 * `POST /_test/legacy/<siteId>/<path>` → the legacy object's `/<path>`.
 *
 * `POST /_test/legacy/<siteId>/test/refuse-erase` with `{ "refuse": true }`
 * makes that legacy object refuse to be erased, as an unreachable one would.
 */
import gateway, { SiteDatabase as GatewaySiteDatabase } from "../../src/index";
import type { DurableObjectStateLike } from "../../src/site-database";
import { SITE_DB_ROLE_HEADER, SITE_DB_SITE_HEADER } from "../../src/site-db-location";
import type { GatewayEnv, WaitUntil } from "../../src/env";

const REFUSE_ERASE_KEY = "test:refuse-erase";

export class SiteDatabase extends GatewaySiteDatabase {
  private readonly testState: DurableObjectStateLike;

  constructor(state: DurableObjectStateLike, env: { SITE_DB?: unknown; ENVIRONMENT?: string }) {
    super(state, env);
    this.testState = state;
  }

  override async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const kv = this.testState.storage.kv;
    if (path === "/test/refuse-erase") {
      const body = (await request.json()) as { refuse?: boolean };
      if (body.refuse === true) kv.put(REFUSE_ERASE_KEY, true);
      else kv.delete(REFUSE_ERASE_KEY);
      return Response.json({ ok: true });
    }
    if (path === "/relocation/erase" && kv.get<boolean>(REFUSE_ERASE_KEY) === true)
      return Response.json(
        { error: { code: "unavailable", message: "The legacy object is unreachable" } },
        { status: 503 },
      );
    return await super.fetch(request);
  }
}

type Namespace = {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(input: string, init?: RequestInit): Promise<Response> };
};

export default {
  async fetch(request: Request, env: GatewayEnv, ctx: WaitUntil): Promise<Response> {
    const url = new URL(request.url);
    const legacy = /^\/_test\/legacy\/([0-9a-f-]{36})\/([a-z/-]+)$/u.exec(url.pathname);
    if (!legacy) return gateway.fetch(request, env, ctx);
    const [, site, path] = legacy;
    const namespace = env.SITE_DB as Namespace;
    const headers = new Headers({ "content-type": "application/json" });
    const role = request.headers.get("x-test-role");
    if (role) {
      headers.set(SITE_DB_ROLE_HEADER, role);
      headers.set(SITE_DB_SITE_HEADER, site!);
    }
    return namespace.get(namespace.idFromName(site!)).fetch(`https://site-db.internal/${path}`, {
      method: "POST",
      headers,
      body: await request.arrayBuffer(),
    });
  },
};
