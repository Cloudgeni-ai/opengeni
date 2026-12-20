import { describe, expect, test } from "bun:test";
import { getErrorReportingSettings, getSettings } from "../src";

const SECRET_KEY = "a1b2c3publickeysecretish";

describe("error reporting settings", () => {
  test("are off unless OPENGENI_SENTRY_DSN is set; blank values count as unset", () => {
    for (const source of [
      {},
      { OPENGENI_SENTRY_DSN: "", OPENGENI_SENTRY_ENVIRONMENT: "" },
      { OPENGENI_SENTRY_DSN: "   ", OPENGENI_SENTRY_ENVIRONMENT: "  " },
    ]) {
      const settings = getErrorReportingSettings(source);
      expect(settings.sentryDsn).toBeUndefined();
      expect(settings.sentryEnvironment).toBeUndefined();
    }
    expect(getSettings({}).sentryDsn).toBeUndefined();
  });

  test("accept Sentry, self-hosted Sentry and GlitchTip DSNs", () => {
    for (const dsn of [
      `https://${SECRET_KEY}@o123.ingest.sentry.io/4504`,
      `https://${SECRET_KEY}:legacysecret@sentry.example.com/12`,
      `http://${SECRET_KEY}@glitchtip.internal:8000/3`,
      `https://${SECRET_KEY}@errors.example.com/prefix/7`,
    ]) {
      expect(getErrorReportingSettings({ OPENGENI_SENTRY_DSN: dsn }).sentryDsn).toBe(dsn);
      expect(getSettings({ OPENGENI_SENTRY_DSN: dsn }).sentryDsn).toBe(dsn);
    }
  });

  test("reject malformed DSNs without echoing the value", () => {
    for (const dsn of [
      `not a url ${SECRET_KEY}`,
      `https://sentry.example.com/${SECRET_KEY}`,
      `ftp://${SECRET_KEY}@sentry.example.com/1`,
      `https://${SECRET_KEY}@sentry.example.com/`,
      `https://${SECRET_KEY}@sentry.example.com/1?x=1`,
    ]) {
      for (const parse of [getErrorReportingSettings, getSettings]) {
        let message = "";
        try {
          parse({ OPENGENI_SENTRY_DSN: dsn });
        } catch (error) {
          message = error instanceof Error ? `${error.message} ${error.stack}` : String(error);
        }
        expect(message).toContain("OPENGENI_SENTRY_DSN must be a Sentry-compatible DSN");
        expect(message).not.toContain(SECRET_KEY);
      }
    }
  });

  test("carry the environment, build version and revision the release tag uses", () => {
    expect(
      getErrorReportingSettings({
        OPENGENI_SENTRY_DSN: `https://${SECRET_KEY}@sentry.example.com/1`,
        OPENGENI_SENTRY_ENVIRONMENT: "staging",
        OPENGENI_ENVIRONMENT: "production",
        OPENGENI_SERVER_VERSION: "6.57.0",
        OPENGENI_DEPLOYMENT_REVISION: "abc123",
      }),
    ).toMatchObject({
      sentryEnvironment: "staging",
      environment: "production",
      serverVersion: "6.57.0",
      deploymentRevision: "abc123",
    });
    expect(getErrorReportingSettings({ GITHUB_SHA: "def456" }).deploymentRevision).toBe("def456");
    expect(() => getErrorReportingSettings({ OPENGENI_SENTRY_ENVIRONMENT: "has space" })).toThrow(
      "OPENGENI_SENTRY_ENVIRONMENT must not contain whitespace or slashes",
    );
  });
});
