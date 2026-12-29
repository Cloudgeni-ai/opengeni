import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "notarize-apple-archive.sh");
const submissionId = "0f72a21f-25ea-46e8-8a2f-032e8157f8d5";
const submitted = `echo "created submission ID: ${submissionId}" >&2; echo "S3 upload completed successfully" >&2`;
const polled = (state: string) => `echo "poll state after 4s: ${state}" >&2`;
const requestFailed = `echo "Error: error sending request for url (https://appstoreconnect.apple.com/notary/v2/submissions/${submissionId})" >&2; exit 1`;

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "notarize-apple-archive-"));
  mkdirSync(join(directory, "bin"));
  writeFileSync(join(directory, "calls"), "");
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

/** Runs the script with an rcodesign that answers the nth wait with waits[n], then the last one. */
function notarize(submit: string, waits: string[], waitSeconds = "600") {
  const stub = join(directory, "bin", "rcodesign");
  writeFileSync(
    stub,
    [
      "#!/usr/bin/env bash",
      `echo "$*" >> "${directory}/calls"`,
      `if [ "$1" = notary-submit ]; then ${submit}; exit 0; fi`,
      `n=$(grep -c '^notary-wait' "${directory}/calls")`,
      ...waits.map((answer, index) =>
        index === waits.length - 1
          ? answer
          : `if [ "$n" = ${index + 1} ]; then ${answer}; exit 0; fi`,
      ),
    ].join("\n"),
  );
  chmodSync(stub, 0o755);
  const run = Bun.spawnSync(["bash", script, "/keys/asc.json", "Agent.app.zip"], {
    env: {
      PATH: `${join(directory, "bin")}:${process.env.PATH}`,
      NOTARY_RETRY_SECONDS: "0",
      NOTARY_WAIT_SECONDS: waitSeconds,
    },
  });
  const calls = readFileSync(join(directory, "calls"), "utf8").trim().split("\n");
  return {
    exitCode: run.exitCode,
    stderr: run.stderr.toString(),
    submits: calls.filter((call) => call.startsWith("notary-submit")),
    waits: calls.filter((call) => call.startsWith("notary-wait")),
  };
}

describe("notarize-apple-archive.sh", () => {
  test("asks about the same submission again after failed requests and never submits twice", () => {
    const run = notarize(submitted, [
      `${polled("InProgress")}; ${requestFailed}`,
      requestFailed,
      polled("Accepted"),
    ]);
    expect(run.exitCode).toBe(0);
    expect(run.submits).toEqual(["notary-submit --api-key-path /keys/asc.json Agent.app.zip"]);
    expect(run.waits).toHaveLength(3);
    for (const wait of run.waits) expect(wait).toEndWith(` ${submissionId}`);
  });

  test.each(["Invalid", "Rejected", "Unknown"])(
    "stops at once when Apple answers %s, although rcodesign exits 0",
    (state) => {
      const run = notarize(submitted, [`${polled("InProgress")}; ${polled(state)}`]);
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain(`Apple did not accept Agent.app.zip: ${state}`);
      expect(run.submits).toHaveLength(1);
      expect(run.waits).toHaveLength(1);
    },
  );

  test("stops on a rejection even when the notary log can't be fetched", () => {
    const run = notarize(submitted, [`${polled("Invalid")}; ${requestFailed}`]);
    expect(run.exitCode).toBe(1);
    expect(run.waits).toHaveLength(1);
  });

  test("an accepted archive stays accepted when only its log can't be fetched", () => {
    const run = notarize(submitted, [`${polled("Accepted")}; ${requestFailed}`]);
    expect(run.exitCode).toBe(0);
    expect(run.waits).toHaveLength(1);
  });

  test("a failed submission is not tried again, also when it got an ID", () => {
    for (const submit of ["exit 1", `${submitted}; exit 1`, "true"]) {
      writeFileSync(join(directory, "calls"), "");
      const run = notarize(submit, [polled("Accepted")]);
      expect(run.exitCode).toBe(1);
      expect(run.submits).toHaveLength(1);
      expect(run.waits).toHaveLength(0);
    }
  });

  test("fails when Apple gives no verdict before the deadline", () => {
    const run = notarize(submitted, [`sleep 0.3; ${requestFailed}`], "1");
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("no verdict from Apple within 1s");
    expect(run.submits).toHaveLength(1);
  });
});
