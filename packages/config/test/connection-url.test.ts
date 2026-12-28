import { describe, expect, test } from "bun:test";
import { inspect } from "node:util";
import {
  assertConnectionSettings,
  assertDatabaseUrl,
  assertNatsUrl,
  isInvalidConnectionSetting,
  retryStartupDependency,
} from "../src/index";

const NAME = "OPENGENI_MIGRATIONS_DATABASE_URL";

function refusal(run: () => void): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("the value was accepted");
}

describe("assertDatabaseUrl", () => {
  test.each([
    "postgres://user:s3cretpw@db.internal:port/app",
    "postgres://user:s3cretpw@db.internal:99999/app",
    "postgres://user:s3cret#pw@db.internal/app",
    "postgres://user:s3cret/pw@db.internal/app",
    "postgres://user:s3cret?pw@db.internal/app",
    "postgres://user:s3cret%zz@db.internal/app",
    '"postgres://user:s3cretpw@db.internal/app"',
    "s3cretpw",
    // The driver accepts these, but reads part of the password as the port,
    // path or host.
    "postgres://user:12/s3cretpw@db.internal/app",
    "postgres://user:12?s3cretpw@db.internal/app",
    "postgres://user:12#s3cretpw@db.internal/app",
    "postgres://user:s3@cret/pw@db.internal/app",
    "postgres://user:s3@cret/pw@db.internal",
    "postgres://user:s3@cret/pw@db:5432",
    "postgres://user:p@s3cret,pw@db.internal/app",
    "postgres://user:p@s3cret%2Cpw@db.internal/app",
    "postgres://user:s3cret@$`x@db.internal/app",
    "postgres://user:12?a=1&s3cret@db.internal",
    "user:s3cretpw@db.internal/app",
    "postgres:/user:s3cretpw@db.internal/app",
  ])("refuses %s and names only the setting", (url) => {
    const error = refusal(() => assertDatabaseUrl(url, NAME));
    const printed = `${error.stack} ${inspect(error, { depth: 9, showHidden: true })} ${JSON.stringify(error)}`;
    expect(error.message).toStartWith(`${NAME} is not a valid postgres:// URL`);
    expect(error.message).toContain("A database name containing @ can also cause this");
    expect(error).toMatchObject({ code: `INVALID_${NAME}` });
    expect(error.cause).toBeUndefined();
    expect(isInvalidConnectionSetting(error)).toBe(true);
    for (const part of ["s3cret", "s3@", "db.internal", "user:"])
      expect(printed).not.toContain(part);
  });

  test.each([
    undefined,
    "",
    "postgres://user:pw@db:5432/app",
    "postgresql://user:pw@db/app?sslmode=require",
    " postgres://user:pw@db/app",
    "postgres://db/app",
    "postgres://user:pw@one:5432,two:5433/app",
    "postgres://user:pw@%2Fvar%2Frun%2Fpostgresql/app",
    "postgres://user:p%2Fw%40%23@db/app",
    "postgres://user:p@w@db/app",
    "postgres://user:p:w,x[y@db/app",
    "postgres://user:p,w@one:5432,two:5433/app",
    "postgres://user:p$&w@db/app",
    "postgres://user:pw@[::1]:5432/app",
    "postgres://db/app?user=name@tenant",
    "postgres://user:pw@db/my@app",
    "postgres://user:p@w@db:5432/my@app?sslmode=require",
    "postgres://user:pw@db/app?options=a@b",
  ])("accepts %s", (url) => {
    expect(() => assertDatabaseUrl(url, NAME)).not.toThrow();
  });

  test("finds the setting's name when the caller has only the URL", () => {
    const url = "postgres://user:s3cretpw@db.internal:port/app";
    const before = process.env[NAME];
    try {
      process.env[NAME] = url;
      expect(refusal(() => assertDatabaseUrl(url)).message).toStartWith(`${NAME} is not`);
    } finally {
      if (before === undefined) delete process.env[NAME];
      else process.env[NAME] = before;
    }
    expect(refusal(() => assertDatabaseUrl(url)).message).toStartWith("The database URL is not");
  });
});

describe("assertNatsUrl", () => {
  test.each([
    "nats://user:12/s3cretpw@bus:4222",
    "user:12#s3cretpw@bus",
    "nats://u:1?s3cretpw@bus",
    "nats://user:31337s3cretpw@bus:4222",
    "nats://user:p@s3cretpw\\x@bus:4222",
    "nats://one:4222,nats://user:12/s3cretpw@bus:4222",
  ])("refuses %s", (url) => {
    const error = refusal(() => assertNatsUrl(url));
    expect(error.message).toStartWith("OPENGENI_NATS_URL is not a valid nats:// URL");
    expect(inspect(error)).not.toContain("s3cretpw");
  });

  test.each([
    undefined,
    "",
    "nats://bus:4222",
    "bus",
    "bus:4222",
    "::1",
    "tls://user:pw@bus:4222",
    "nats://user:pw1@bus:4222",
    "nats://user:1pw@[::1]:4222",
    "nats://user:pw@one:4222,nats://user:pw@two:4222",
  ])("accepts %s", (url) => {
    expect(() => assertNatsUrl(url)).not.toThrow();
  });
});

test("a process names the setting that is wrong", () => {
  const good = "postgres://user:pw@db/app";
  const bad = "postgres://user:s3cretpw@db:port/app";
  expect(() => assertConnectionSettings({ databaseUrl: bad })).toThrow(/^OPENGENI_DATABASE_URL is/);
  expect(() =>
    assertConnectionSettings({ databaseUrl: good, databaseNotificationUrl: bad }),
  ).toThrow(/^OPENGENI_DATABASE_NOTIFICATION_URL is/);
  expect(() =>
    assertConnectionSettings({ databaseUrl: good, natsUrl: "nats://bus:4222" }),
  ).not.toThrow();
});

test("a malformed setting is not retried at startup", async () => {
  let attempts = 0;
  await expect(
    retryStartupDependency("database", async () => {
      attempts += 1;
      assertDatabaseUrl("postgres://user:s3cretpw@db:port/app", NAME);
    }),
  ).rejects.toThrow(NAME);
  expect(attempts).toBe(1);
});
