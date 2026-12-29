import { afterAll, beforeAll, expect, test } from "bun:test";
import postgres from "postgres";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, type Database } from "../src";
import { withBuiltinNamesOnly } from "../src/builtin-names";
import { provisionRoles } from "../src/provision-roles";
import {
  createRuntimeDatabaseCatalogPostureCache,
  inspectRuntimeDatabasePosture,
} from "../src/runtime-posture/inspection";

// The startup inspection and role provisioning use PostgreSQL's built-in names
// only, whatever search_path the connection has, and leave that path alone.

const targetSchema = "og_data";
const BUILTIN_PATH = "pg_catalog, pg_temp";
const realTest = test.skipIf(process.env.OPENGENI_REQUIRE_REAL_DB !== "1");
let fixture: RestrictedRuntimeTestDatabase;

beforeAll(async () => {
  if (process.env.OPENGENI_REQUIRE_REAL_DB !== "1") return;
  const acquired = await acquireRestrictedRuntimeTestDatabase("builtin-names", targetSchema);
  if (!acquired) throw new Error("Real PostgreSQL is required for the built-in names test");
  fixture = acquired;
}, 180_000);

afterAll(async () => {
  await fixture?.release();
}, 180_000);

realTest(
  "the startup inspection reads with built-in names and restores the caller's path",
  async () => {
    const client = createDb(fixture.appUrl, { max: 1 });
    const driver = (client.db as unknown as { $client: postgres.Sql }).$client;
    let statement = "";
    driver.options.debug = (_connection, query) => void (statement = query);
    const callerPath = async (tx: Database): Promise<string> => {
      const [row] = (await tx.execute(
        "select current_setting('search_path') as path",
      )) as unknown as Array<{ path: string }>;
      return row!.path;
    };
    try {
      for (const path of ['"$user", public', `${targetSchema}, public`]) {
        await client.db.transaction(async (outer) => {
          const tx = outer as unknown as Database;
          await tx.execute(`set local search_path = ${path}`);
          const queries: Array<{ path: string; text: string }> = [];
          const recording = new Proxy(tx, {
            get(target, property) {
              if (property !== "transaction") return Reflect.get(target, property);
              return (run: (inner: Database) => Promise<unknown>, config: never) =>
                target.transaction(async (inner) => {
                  const database = inner as unknown as Database;
                  return await run(
                    new Proxy(database, {
                      get(innerTarget, name) {
                        if (name !== "execute") return Reflect.get(innerTarget, name);
                        return async (query: Parameters<Database["execute"]>[0]) => {
                          const before = await callerPath(database);
                          const result = await innerTarget.execute(query);
                          const text = statement;
                          // Skip the statements that change the path themselves.
                          if (before === (await callerPath(database))) {
                            queries.push({ path: before, text });
                          }
                          return result;
                        };
                      },
                    }),
                  );
                }, config);
            },
          });
          const posture = await inspectRuntimeDatabasePosture(recording, {
            rlsStrategy: "force",
            targetSchema,
          });
          expect(posture.targetRoutines.length).toBeGreaterThan(0);
          expect(queries.length).toBeGreaterThan(5);
          // Only the fully qualified signature query may use the caller's path.
          expect(
            queries
              .filter((query) => query.path !== BUILTIN_PATH)
              .filter((query) => !query.text.includes("operator(pg_catalog.=)"))
              .map((query) => query.text),
          ).toEqual([]);
          expect(await callerPath(tx)).toBe(path);
        });
      }
    } finally {
      await client.close();
    }
  },
  60_000,
);

realTest(
  "the startup inspection needs no built-in function it did not need before",
  async () => {
    const { admin } = fixture;
    const client = createDb(fixture.appUrl, { max: 1 });
    const inspect = () =>
      inspectRuntimeDatabasePosture(client.db, { rlsStrategy: "force", targetSchema });
    try {
      const before = await inspect();
      await admin.unsafe(
        `revoke execute on function pg_catalog.concat(variadic "any") from public`,
      );
      expect(await inspect()).toEqual(before);
    } finally {
      await admin.unsafe(`grant execute on function pg_catalog.concat(variadic "any") to public`);
      await client.close();
    }
  },
  60_000,
);

realTest(
  "routine signatures and the cached report follow the caller's path",
  async () => {
    const { admin } = fixture;
    const client = createDb(fixture.appUrl, { max: 1 });
    const cache = createRuntimeDatabaseCatalogPostureCache();
    const signatures = async (path: string): Promise<(string | undefined)[]> =>
      await client.db.transaction(async (outer) => {
        const tx = outer as unknown as Database;
        await tx.execute(`set local search_path = ${path}`);
        const posture = await inspectRuntimeDatabasePosture(
          tx,
          { rlsStrategy: "force", targetSchema },
          cache,
        );
        return [posture.targetRoutines, posture.privateRoutines].map(
          (routines) => routines.find(({ name }) => name.startsWith("signature_probe("))?.name,
        );
      });
    await admin.unsafe(`
      create type ${targetSchema}.signature_kind as enum ('one');
      create function ${targetSchema}.signature_probe(${targetSchema}.signature_kind)
        returns integer language sql as 'select 1';
      create function opengeni_private.signature_probe(${targetSchema}.signature_kind)
        returns integer language sql as 'select 1';
    `);
    try {
      const short = "signature_probe(signature_kind)";
      const qualified = `signature_probe(${targetSchema}.signature_kind)`;
      // One cache for both paths: a report made for one is not reused for the other.
      expect(await signatures(`${targetSchema}, public`)).toEqual([short, short]);
      expect(await signatures("public")).toEqual([qualified, qualified]);
      expect(await signatures(`${targetSchema}, public`)).toEqual([short, short]);
    } finally {
      await admin.unsafe(`
        drop function opengeni_private.signature_probe(${targetSchema}.signature_kind);
        drop function ${targetSchema}.signature_probe(${targetSchema}.signature_kind);
        drop type ${targetSchema}.signature_kind;
      `);
      await client.close();
    }
  },
  60_000,
);

realTest(
  "role provisioning changes permissions with built-in names",
  async () => {
    const { admin } = fixture;
    await admin.unsafe(`
    create schema provisioning_paths;
    create table provisioning_paths.seen (path text not null);
    create function provisioning_paths.record() returns event_trigger language plpgsql as $$
      begin
        insert into provisioning_paths.seen values (current_setting('search_path'));
      end $$;
    create event trigger provisioning_paths on ddl_command_end
      execute function provisioning_paths.record();
  `);
    try {
      await provisionRoles(fixture.adminUrl, {
        targetSchema,
        rlsStrategy: "force",
        appRole: "opengeni_app",
        appPassword: new URL(fixture.appUrl).password,
        hostExportPassword: "host-export",
        artifactOutboxDispatcherPassword: "dispatcher",
        artifactMaterializerPassword: "materializer",
        temporalPassword: "",
      });
      const paths = await admin<{ path: string }[]>`
      select distinct path from provisioning_paths.seen order by path
    `;
      expect(paths.map(({ path }) => path)).toEqual([BUILTIN_PATH]);
    } finally {
      await admin.unsafe(`
      drop event trigger provisioning_paths;
      drop schema provisioning_paths cascade;
    `);
    }
  },
  120_000,
);

realTest(
  "a wrapped connection leaves the session's own path alone",
  async () => {
    const connection = postgres(fixture.adminUrl, { max: 1 });
    const sql = withBuiltinNamesOnly(connection);
    try {
      const [before] = await connection<{ path: string }[]>`
      select current_setting('search_path') as path
    `;
      const [tagged] = await sql<{ path: string; value: string }[]>`
      select current_setting('search_path') as path, ${"kept"}::text as value
    `;
      expect(tagged).toEqual({ path: BUILTIN_PATH, value: "kept" });
      const [raw] = await sql.unsafe<{ path: string }[]>(
        "select current_setting('search_path') as path",
      );
      expect(raw).toEqual({ path: BUILTIN_PATH });
      const [inTransaction] = await sql.begin(
        async (tx) => await tx`select current_setting('search_path') as path`,
      );
      expect(inTransaction).toEqual({ path: BUILTIN_PATH });
      const failure = await sql.unsafe("select 1 / 0").then(
        () => null,
        (error: { code?: string }) => error.code,
      );
      expect(failure).toBe("22012");
      const [after] = await connection<{ path: string }[]>`
      select current_setting('search_path') as path
    `;
      expect(after).toEqual(before!);
    } finally {
      await connection.end();
    }
  },
  60_000,
);
