import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { resolve } from "node:path";
import {
  drainPooler,
  poolerServer,
  poolerSettingsFromEnvironment,
  renderPoolerConfig,
  renderPoolerMetrics,
  renderPoolerUsers,
  waitForAnotherPooler,
} from "../src/pooler-agent";

const url = "postgres://app:s3cret@db.example:5433/opengeni";
const settings = (environment: Record<string, string> = {}) =>
  poolerSettingsFromEnvironment({ OPENGENI_DATABASE_URL: url, ...environment });

describe("pooler configuration", () => {
  test("shares transactions between clients and never repeats the password", () => {
    const lines = renderPoolerConfig(settings({ OPENGENI_POOLER_POOL_SIZE: "50" })).split("\n");
    expect(lines).toContain("* = host='db.example' port=5433 dbname='opengeni'");
    expect(lines).toContain("pool_mode = transaction");
    expect(lines).toContain("default_pool_size = 50");
    expect(lines).toContain("min_pool_size = 4");
    expect(lines).toContain("reserve_pool_size = 7");
    expect(lines).toContain("auth_type = scram-sha-256");
    expect(lines.join("\n")).not.toContain("s3cret");
  });

  test("keeps no more connections open than the pool may hold", () => {
    expect(renderPoolerConfig(settings({ OPENGENI_POOLER_POOL_SIZE: "2" }))).toContain(
      "min_pool_size = 2\n",
    );
  });

  test("quotes unusual names and passwords, and refuses a line break", () => {
    const odd = settings({ OPENGENI_DATABASE_URL: "postgres://app:x@db:5432/it%27s%20here" });
    expect(renderPoolerConfig(odd)).toContain("dbname='it''s here'");
    expect(renderPoolerUsers("app", 'a"b')).toBe('"app" "a""b"\n');
    expect(() => renderPoolerUsers("app", "a\nb")).toThrow("line break");
  });

  test.each([
    ["", "disable"],
    ["?sslmode=require", "require"],
    ["?ssl=true", "require"],
    ["?ssl=prefer", "prefer"],
    ["?sslmode=verify-full&ssl=true", "verify-full"],
  ])("reads the server's TLS mode from %p", (query, mode) => {
    expect(poolerServer(`${url}${query}`).tlsMode).toBe(mode);
  });

  test("verifies the server only with a CA file", () => {
    const verified = { OPENGENI_DATABASE_URL: `${url}?sslmode=verify-full` };
    expect(() => renderPoolerConfig(settings(verified))).toThrow("server CA file");
    const text = renderPoolerConfig(
      settings({ ...verified, OPENGENI_POOLER_SERVER_CA_FILE: "/ca.crt" }),
    );
    expect(text).toContain("server_tls_sslmode = verify-full\nserver_tls_ca_file = /ca.crt\n");
  });

  test("a client certificate makes TLS mandatory and needs its key", () => {
    const certificate = { OPENGENI_POOLER_CLIENT_CERTIFICATE_FILE: "/tls.crt" };
    expect(() => settings(certificate)).toThrow("set together");
    expect(
      renderPoolerConfig(settings({ ...certificate, OPENGENI_POOLER_CLIENT_KEY_FILE: "/tls.key" })),
    ).toContain("client_tls_sslmode = require");
  });

  test("errors name the setting and never its value", () => {
    expect(() => settings({ OPENGENI_POOLER_POOL_SIZE: "many" })).toThrow(
      "OPENGENI_POOLER_POOL_SIZE must be a whole number",
    );
    for (const broken of ["postgres://app:s3cret@a,b:x/db", `${url}?sslmode=s3cret`]) {
      let message = "";
      try {
        poolerServer(broken);
      } catch (error) {
        message = String(error);
      }
      expect(message).toContain("OPENGENI_DATABASE_URL");
      expect(message).not.toContain("s3cret");
    }
  });
});

test("a drain closes idle clients, then lets a waiting one go before the pooler stops", async () => {
  const drain = async (leaveAfterRounds: number) => {
    const commands: string[] = [];
    let rounds = 0;
    const console = {
      run: async (command: string) => {
        if (command === "SHOW CLIENTS") {
          return rounds >= leaveAfterRounds ? [] : [{ database: "opengeni" }];
        }
        if (command.startsWith("SET client_idle_timeout = '")) rounds += 1;
        commands.push(command);
        return [];
      },
      close: async () => undefined,
    };
    const { remaining } = await drainPooler(console, { database: "opengeni", roundMs: 5 });
    return { commands, remaining };
  };
  // PgBouncer keeps a client that waits for a connection for two minutes, longer
  // than the pod may take, so that wait is cut short before the shutdown.
  const stop = [
    "SET client_idle_timeout = 0",
    "SET query_wait_timeout = 1",
    "SHUTDOWN WAIT_FOR_SERVERS",
  ];
  expect(await drain(2)).toEqual({
    commands: ["SET client_idle_timeout = '1'", "SET client_idle_timeout = '0.5'", ...stop],
    remaining: 0,
  });
  const busy = await drain(Number.POSITIVE_INFINITY);
  expect(busy.remaining).toBe(1);
  expect(busy.commands).toHaveLength(5 + stop.length);
  expect(busy.commands.slice(-3)).toEqual(stop);
});

test("a drain does not count the agent's own looks as clients", async () => {
  const look = { database: "opengeni", application_name: "database-pooler:1" };
  const console = {
    run: async (command: string) => (command === "SHOW CLIENTS" ? [look] : []),
    close: async () => undefined,
  };
  expect(await drainPooler(console, { database: "opengeni", roundMs: 5 })).toEqual({
    remaining: 0,
  });
});

test("a stopping pooler looks until another one serves, and stops waiting in time", async () => {
  let looks = 0;
  const wait = async (serves: () => Promise<boolean>, waitMs = 5_000) => {
    looks = 0;
    return waitForAnotherPooler({ giveUpAt: Date.now() + waitMs, serves, pauseMs: 1 });
  };
  // Only four answers in a row end the wait: one that fails or reaches this
  // pooler again starts the count over.
  const answers = [...Array(10).fill(false), true, true, true, false, true, true, true, "fails"];
  const spread = async () => {
    const answer = answers[looks++];
    if (answer === "fails") throw new Error("nobody answers");
    return answer ?? true;
  };
  expect(await wait(spread)).toBe(true);
  expect(looks).toBe(answers.length + 4);
  expect(await wait(async () => false, 50)).toBe(false);
  expect(await wait(() => Promise.reject(new Error("nobody answers")), 50)).toBe(false);
  // A look gets at most 5 s, and never more than what is left.
  const allowed: number[] = [];
  const slow = async (withinMs: number) => {
    allowed.push(withinMs);
    await Bun.sleep(20);
    return false;
  };
  expect(await waitForAnotherPooler({ giveUpAt: Date.now() + 100, serves: slow, pauseMs: 1 })).toBe(
    false,
  );
  expect(Math.max(...allowed)).toBeLessThanOrEqual(100);
  await waitForAnotherPooler({
    giveUpAt: Date.now() + 60_000,
    serves: async (withinMs) => allowed.push(withinMs) > 0,
    pauseMs: 1,
  });
  expect(Math.max(...allowed)).toBe(5_000);
});

test("the pooler's metrics add up its pools and leave its own console out", () => {
  const text = renderPoolerMetrics(
    "opengeni",
    [
      { database: "opengeni", cl_active: "3", sv_active: "2", maxwait: "1" },
      { database: "opengeni", cl_active: "4", sv_active: "1", maxwait: "2" },
      { database: "pgbouncer", cl_active: "9", sv_active: "9", maxwait: "9" },
    ],
    [{ database: "opengeni", total_xact_count: "10", total_wait_time: "2500000" }],
  );
  expect(text).toContain("\nopengeni_database_pooler_clients_active 7\n");
  expect(text).toContain("\nopengeni_database_pooler_servers_active 3\n");
  expect(text).toContain("\nopengeni_database_pooler_client_wait_seconds 2\n");
  expect(text).toContain("\nopengeni_database_pooler_transactions_total 10\n");
  expect(text).toContain("\nopengeni_database_pooler_wait_seconds_total 2.5\n");
});

/**
 * Behind a transaction pooler the next transaction runs on any connection, so
 * runtime code cannot keep anything on "its" session. These run on a direct
 * connection of their own. The unanswered-query check opens one per check and
 * sets nothing on it before it has ruled out a pooler.
 */
const DIRECT_CONNECTION_ONLY = new Set([
  "packages/db/src/database/unanswered-queries.ts",
  "packages/db/src/migrate.ts",
  "packages/db/src/migration-upgrade-lock.ts",
  "packages/db/src/lifecycle-fact-backfill.ts",
]);

test("runtime code keeps no state on a database session", async () => {
  const root = resolve(import.meta.dir, "../../..");
  const sessionState = [
    /set_config\((?:[^()]|\([^()]*\))*,\s*false\s*,?\s*\)/i,
    /pg_(?:try_)?advisory_(?:lock|unlock)/i,
    /\bcreate\s+temp(?:orary)?\s+table\b/i,
    /(?:sql(?:<[^`]*>)?|unsafe(?:<[^(]*>)?\(|execute\()\s*["'`]\s*set\s+(?:session\b|role\b|time\s+zone\b|[a-z_.]+\s+to\b|(?:search_path|[a-z_]+_timeout)\b)/i,
  ];
  const found: string[] = [];
  let files = 0;
  for await (const path of new Glob("{packages,apps}/*/src/**/*.ts").scan({ cwd: root })) {
    if (path.startsWith("packages/testing/") || /\.test\.ts$/.test(path)) continue;
    files += 1;
    const source = await Bun.file(resolve(root, path)).text();
    if (sessionState.some((pattern) => pattern.test(source))) found.push(path);
  }
  expect(files).toBeGreaterThan(1_000);
  // An exempt file that no longer needs it leaves the list.
  expect(found.sort()).toEqual([...DIRECT_CONNECTION_ONLY].sort());
}, 60_000);
