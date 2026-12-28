import { describe, expect, test } from "bun:test";
import { getSettings } from "../src";

const direct = "postgres://app:p%40ss%2Fword@db.example:5432/opengeni";

describe("database pooler", () => {
  test("changes nothing when unset", () => {
    const settings = getSettings({
      OPENGENI_DATABASE_URL: direct,
      OPENGENI_DATABASE_POOLER_URL: " ",
    });
    expect(settings.databaseUrl).toBe(direct);
    expect(settings.databaseNotificationUrl).toBeUndefined();
    expect(settings.databasePreparedStatements).toBeUndefined();
  });

  test("sends the pools to the pooler and keeps LISTEN direct", () => {
    const settings = getSettings({
      OPENGENI_DATABASE_URL: `${direct}?sslmode=require&connect_timeout=5`,
      OPENGENI_DATABASE_POOLER_URL: "postgres://pooler:6432",
    });
    // Same login, password and database; the server's TLS mode is not the pooler's.
    expect(settings.databaseUrl).toBe(
      "postgres://app:p%40ss%2Fword@pooler:6432/opengeni?connect_timeout=5",
    );
    expect(settings.databaseNotificationUrl).toBe(`${direct}?sslmode=require&connect_timeout=5`);
    // Port 6432 alone would turn them off.
    expect(settings.databasePreparedStatements).toBe(true);
  });

  test("uses the pooler's own TLS mode", () => {
    expect(
      getSettings({
        OPENGENI_DATABASE_URL: `${direct}?sslmode=verify-full&sslrootcert=/ca.crt`,
        OPENGENI_DATABASE_POOLER_URL: "postgres://pooler:6432?sslmode=require",
      }).databaseUrl,
    ).toBe("postgres://app:p%40ss%2Fword@pooler:6432/opengeni?sslmode=require");
  });

  test("explicit settings win", () => {
    const settings = getSettings({
      OPENGENI_DATABASE_URL: direct,
      OPENGENI_DATABASE_POOLER_URL: "postgres://pooler:6432",
      OPENGENI_DATABASE_NOTIFICATION_URL: "postgres://app:x@replica:5432/opengeni",
      OPENGENI_DATABASE_PREPARED_STATEMENTS: "false",
    });
    expect(settings.databaseNotificationUrl).toBe("postgres://app:x@replica:5432/opengeni");
    expect(settings.databasePreparedStatements).toBe(false);
  });

  test.each([
    "pooler:6432",
    "http://pooler:6432",
    "postgres://user:hunter2@pooler:6432",
    "postgres://pooler:6432/other",
  ])("rejects %s without repeating it", (value) => {
    let message = "";
    try {
      getSettings({ OPENGENI_DATABASE_URL: direct, OPENGENI_DATABASE_POOLER_URL: value });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("OPENGENI_DATABASE_POOLER_URL");
    expect(message).not.toContain("hunter2");
  });

  test("a database URL with several hosts is refused without showing its password", () => {
    let message = "";
    try {
      getSettings({
        OPENGENI_DATABASE_URL: "postgres://app:hunter2@a:5432,b:5432/opengeni",
        OPENGENI_DATABASE_POOLER_URL: "postgres://pooler:6432",
      });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("OPENGENI_DATABASE_URL");
    expect(message).not.toContain("hunter2");
  });
});
