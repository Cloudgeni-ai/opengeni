import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import libnpmpublish from "libnpmpublish";
import {
  CanaryReceiptStore,
  CANARY_RECEIPT_FILES,
  CANARY_RESPONSE_BYTES,
  type CanaryCustody,
} from "./canary-publication-receipts";
import { PUBLISHER_RECEIPT_FILES } from "./canary-reconciliation-inputs";
import {
  CanaryWriteDeadlineExceeded,
  CanaryWriteNotConfirmed,
  CANARY_WRITE_ATTEMPTS,
  CANARY_WRITE_RESEND_WINDOW_MS,
  canarySitePins,
  canaryWriteFailureDiagnostic,
  classifyCanaryWriteFailure,
  confirmCanaryCohort,
  freezeCanaryCohort,
  publishPreparedCanaries,
  readRegistryPackage,
  type FrozenCanaryArtifact,
} from "./publish-canary";
import { repoRoot } from "./publishable-workspaces";

const roots: string[] = [];
const identity = {
  source: "a".repeat(40),
  workflowSource: "a".repeat(40),
  runId: "1234",
  attempt: "1",
};
const version = "1.0.1-canary.4";
const names = ["@opengeni/sdk", "@opengeni/react", "@opengeni/codemode", "@opengeni/ogtool"];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "canary-receipt-test-"));
  roots.push(root);
  const directory = join(root, "receipts");
  const store = new CanaryReceiptStore(directory, identity);
  const events = (selected = directory) =>
    readdirSync(selected)
      .filter((file) => file.endsWith(".json"))
      .sort()
      .map((file) => JSON.parse(readFileSync(join(selected, file), "utf8")));
  const packages = names.map((name, index) => ({
    name,
    version,
    previousLatest: "1.0.0",
    manifest: { name, version, publishConfig: { access: "public", provenance: true } },
    packed: Buffer.from(`synthetic-archive-${index}`),
  }));
  return { root, directory, store, events, packages };
}
function accepted() {
  return { ok: true, status: 201, transparencyLogUrl: "https://search.sigstore.dev/?logIndex=7" };
}
/** An npm-registry-fetch style HTTP error, as libnpmpublish throws it. */
function httpError(status: number, detail: string) {
  return Object.assign(
    new Error(`${status} Refused - PUT https://registry.example.test/package - ${detail}`),
    { code: `E${status}`, statusCode: status },
  );
}
const conflict = () => httpError(409, "Cannot publish over previously staged version");
function noWait() {
  const waits: number[] = [];
  const lines: string[] = [];
  return {
    waits,
    lines,
    options: {
      sleep: async (ms: number) => {
        waits.push(ms);
      },
      log: (line: string) => {
        lines.push(line);
      },
    },
  };
}
function metadata(pkg: { integrity: string }, ready = true) {
  return {
    "dist-tags": { latest: "1.0.0", ...(ready ? { canary: version } : {}) },
    versions: ready
      ? {
          [version]: {
            dist: {
              integrity: pkg.integrity,
              attestations: {
                url: "https://registry.example.test/attestation",
                provenance: {
                  predicateType: "https://slsa.dev/provenance/v1",
                },
              },
            },
          },
        }
      : {},
  };
}
function reader(response: (name: string) => Response): typeof readRegistryPackage {
  return (name, _request, _base, options) => {
    let snapshot: ReturnType<typeof metadata> | undefined;
    return readRegistryPackage(
      name,
      async (url, init) => {
        expect(init?.method).toBe("GET");
        expect(init?.redirect).toBe("manual");
        expect(init?.credentials).toBe("omit");
        expect(init?.headers).toEqual({ accept: "application/json", "cache-control": "no-cache" });
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        if (options?.receiptVersion === undefined) {
          expect(String(url)).toBe(
            `https://registry.example.test/${encodeURIComponent(name)}?write=true`,
          );
          return response(name);
        }
        if (String(url).includes("/dist-tags")) {
          expect(String(url)).toBe(
            `https://registry.example.test/-/package/${encodeURIComponent(name)}/dist-tags?write=true`,
          );
          snapshot = await response(name).json();
          return Response.json(snapshot!["dist-tags"]);
        }
        expect(String(url)).toBe(
          `https://registry.example.test/${encodeURIComponent(name)}/${version}?write=true`,
        );
        const selected = snapshot!.versions[version];
        return selected
          ? Response.json({ name, version, ...selected })
          : new Response(null, { status: 404 });
      },
      "https://registry.example.test",
      options,
    );
  };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** The publish job's writes followed by the separate confirmation job's wait. */
async function publishAndConfirm(
  cohort: readonly FrozenCanaryArtifact[],
  custody: CanaryCustody,
  token: string,
  options: NonNullable<Parameters<typeof confirmCanaryCohort>[2]> & {
    read: typeof readRegistryPackage;
    publish: typeof libnpmpublish.publish;
  },
) {
  await publishPreparedCanaries(cohort, custody, token, options.read, options.publish);
  await confirmCanaryCohort(cohort, options.read, { ...options, custody });
  return canarySitePins(cohort);
}

describe("canary acknowledgement and receipt phases", () => {
  test("TUF failure retains diagnostics without inferring no write or exposing arbitrary errors", async () => {
    expect(canaryWriteFailureDiagnostic(new Error("root was signed by 0/3 keys"))).toEqual({
      category: "tuf_root_signature_verification_failed",
    });
    expect(
      canaryWriteFailureDiagnostic(
        Object.assign(new Error("synthetic-secret-token"), { code: "E403" }),
      ),
    ).toEqual({ category: "registry_or_transport_error", code: "E403" });
    expect(
      JSON.stringify(
        canaryWriteFailureDiagnostic(
          Object.assign(new Error("synthetic-secret-token"), { code: "synthetic-secret-token" }),
        ),
      ),
    ).not.toContain("synthetic-secret-token");
    const f = fixture(),
      cohort = freezeCanaryCohort(f.packages, f.store);
    let writes = 0;
    await expect(
      publishPreparedCanaries(
        cohort,
        f.store,
        "synthetic-secret-token",
        reader((name) =>
          Response.json(
            metadata(
              cohort.find((pkg) => pkg.name === name)!,
              false,
            ),
          ),
        ),
        (async () => {
          writes++;
          throw new Error("root was signed by 0/3 keys");
        }) as typeof libnpmpublish.publish,
        120_000,
        async () => ({
          file: "/synthetic/bundle.json",
          transparencyLogUrl: "https://search.sigstore.dev/?logIndex=7",
          evidence: { file: "bundle.json", bytes: 100, sha256: "a".repeat(64) },
        }),
      ),
    ).rejects.toThrow("outcome is unknown");
    expect(writes).toBe(1);
    const prepared = f.events().find((row) => row.kind === "PROVENANCE_PREPARED");
    expect(prepared.provenance).toEqual({
      file: "bundle.json",
      bytes: 100,
      sha256: "a".repeat(64),
    });
    const unknown = f.events().find((row) => row.kind === "WRITE_UNKNOWN");
    expect(unknown).toMatchObject({
      noReplay: true,
      diagnostic: { category: "tuf_root_signature_verification_failed" },
    });
    expect(f.events().filter((row) => row.kind === "WRITE_ACKNOWLEDGED")).toHaveLength(0);
    expect(JSON.stringify(f.events())).not.toContain("synthetic-secret-token");
  });
  test("retains every acknowledgement before the next write and waits for visibility only afterward", async () => {
    const f = fixture();
    const cohort = freezeCanaryCohort(f.packages, f.store);
    const writes: string[] = [];
    const calls: string[] = [];
    let delayedReads = 0,
      elapsed = 0;
    const publish = async (
      manifest: Record<string, unknown>,
      _packed: Buffer,
      options: Record<string, unknown>,
    ) => {
      expect(f.events().filter((event) => event.kind === "WRITE_ACKNOWLEDGED")).toHaveLength(
        writes.length,
      );
      expect(f.events().filter((event) => event.kind === "COHORT_PLAN")).toHaveLength(1);
      expect(options.provenance).toBe(true);
      expect(options.retry).toEqual({ retries: 0 });
      expect(options.signal).toBeInstanceOf(AbortSignal);
      writes.push(String(manifest.name));
      calls.push("write");
      return accepted();
    };
    const pins = await publishAndConfirm(cohort, f.store, "synthetic-secret-token", {
      publish: publish as typeof libnpmpublish.publish,
      read: reader((name) => {
        const final = writes.length === cohort.length;
        calls.push(final ? "receipt" : "prewrite");
        const pkg = cohort.find((entry) => entry.name === name)!;
        if (!final) return Response.json(metadata(pkg, false));
        const ready = name !== names[0] || ++delayedReads >= 3;
        return Response.json(metadata(pkg, ready));
      }),
      now: () => elapsed,
      sleep: async (ms) => {
        elapsed += ms;
      },
      timeoutMs: 5000,
      pollIntervalMs: 1000,
      maxPollIntervalMs: 1000,
    });
    expect(writes).toEqual(names);
    expect(calls.slice(0, 8)).toEqual([
      "prewrite",
      "write",
      "prewrite",
      "write",
      "prewrite",
      "write",
      "prewrite",
      "write",
    ]);
    expect(pins).toEqual(Object.fromEntries(names.map((name) => [name, version])));
    expect(elapsed).toBe(2000);
    expect(f.events().filter((event) => event.kind === "WRITE_ACKNOWLEDGED")).toHaveLength(4);
    expect(f.events().filter((event) => event.kind === "COHORT_READS_MATCHED")).toHaveLength(1);
    expect(JSON.stringify(f.events())).not.toContain("synthetic-secret-token");
  });

  test("a bounded visibility failure retains all write acknowledgements without replay or pins", async () => {
    const f = fixture();
    const cohort = freezeCanaryCohort(f.packages, f.store);
    let writes = 0,
      elapsed = 0;
    await expect(
      publishAndConfirm(cohort, f.store, "synthetic-token", {
        publish: (async () => {
          writes++;
          return accepted();
        }) as typeof libnpmpublish.publish,
        read: reader((name) =>
          Response.json(
            metadata(
              cohort.find((pkg) => pkg.name === name)!,
              false,
            ),
          ),
        ),
        now: () => elapsed,
        sleep: async (ms) => {
          elapsed += ms;
        },
        timeoutMs: 2000,
      }),
    ).rejects.toThrow("version_pending");
    expect(writes).toBe(4);
    expect(elapsed).toBe(2000);
    expect(f.events().filter((event) => event.kind === "WRITE_ACKNOWLEDGED")).toHaveLength(4);
    expect(f.events().filter((event) => event.kind === "COHORT_READS_MATCHED")).toHaveLength(0);
    expect(f.events().filter((event) => event.kind === "SITE_PINS_WRITTEN")).toHaveLength(0);
  });

  test("prepacking refuses a bad later manifest before any intent", () => {
    const f = fixture();
    f.packages[3]!.manifest.publishConfig.access = "restricted";
    expect(() => freezeCanaryCohort(f.packages, f.store)).toThrow("invalid");
    expect(f.events()).toHaveLength(0);
  });

  test("changed packed bytes are rejected before write admission", async () => {
    const f = fixture();
    const cohort = freezeCanaryCohort(f.packages, f.store);
    cohort[0]!.packed[0] = cohort[0]!.packed[0]! ^ 1;
    let writes = 0;
    await expect(
      publishPreparedCanaries(
        cohort,
        f.store,
        "synthetic-token",
        reader(() => Response.json({})),
        (async () => {
          writes++;
          return accepted();
        }) as typeof libnpmpublish.publish,
      ),
    ).rejects.toThrow("Frozen canary archive changed");
    expect(writes).toBe(0);
    expect(f.events().filter((event) => event.kind === "WRITE_INTENT")).toHaveLength(0);
  });

  test("stable latest drift prevents the next write", async () => {
    const f = fixture();
    const cohort = freezeCanaryCohort(f.packages, f.store);
    let writes = 0;
    await expect(
      publishPreparedCanaries(
        cohort,
        f.store,
        "synthetic-token",
        reader(() => Response.json({ "dist-tags": { latest: "1.1.0" }, versions: {} })),
        (async () => {
          writes++;
          return accepted();
        }) as typeof libnpmpublish.publish,
      ),
    ).rejects.toThrow("Stable tag changed before");
    expect(writes).toBe(0);
    expect(f.events().filter((event) => event.kind === "WRITE_INTENT")).toHaveLength(0);
  });

  test("an uncertain write is resent only while npm shows it absent, then stops the remainder", async () => {
    const f = fixture();
    const cohort = freezeCanaryCohort(f.packages, f.store);
    const written: string[] = [];
    const wait = noWait();
    await expect(
      publishPreparedCanaries(
        cohort,
        f.store,
        "synthetic-secret-token",
        reader((name) =>
          Response.json(
            metadata(
              cohort.find((pkg) => pkg.name === name)!,
              false,
            ),
          ),
        ),
        (async (manifest: Record<string, unknown>, packed: Buffer) => {
          written.push(`${String(manifest.name)}:${packed.toString()}`);
          throw new Error("synthetic-secret-token");
        }) as typeof libnpmpublish.publish,
        120_000,
        undefined,
        "canary",
        wait.options,
      ),
    ).rejects.toThrow("outcome is unknown");
    // Every resend is the identical frozen archive of the first package only.
    expect(written).toEqual(
      Array<string>(CANARY_WRITE_ATTEMPTS).fill(`${names[0]}:synthetic-archive-0`),
    );
    expect(wait.waits).toEqual([5_000, 15_000, 45_000]);
    expect(f.events().filter((event) => event.kind === "WRITE_INTENT")).toHaveLength(1);
    expect(f.events().filter((event) => event.kind === "WRITE_RETRY")).toHaveLength(
      CANARY_WRITE_ATTEMPTS - 1,
    );
    expect(
      f
        .events()
        .filter((event) => event.kind === "WRITE_UNKNOWN")
        .map((event) => [event.attempt, event.noReplay]),
    ).toEqual([
      [1, false],
      [2, false],
      [3, false],
      [4, true],
    ]);
    expect(f.events().filter((event) => event.kind === "WRITE_ACKNOWLEDGED")).toHaveLength(0);
    expect(f.events().filter((event) => event.kind === "WRITE_PHASE_COMPLETE")).toHaveLength(0);
    expect(JSON.stringify(f.events())).not.toContain("synthetic-secret-token");
    // One sanitized job-log line per uncertain attempt.
    expect(wait.lines).toEqual([
      `${names[0]}@${version} write attempt 1/4 uncertain (publication_or_acknowledgement_failed); rereading npm and resending in 5s`,
      `${names[0]}@${version} write attempt 2/4 uncertain (publication_or_acknowledgement_failed); rereading npm and resending in 15s`,
      `${names[0]}@${version} write attempt 3/4 uncertain (publication_or_acknowledgement_failed); rereading npm and resending in 45s`,
      `${names[0]}@${version} write attempt 4/4 uncertain (publication_or_acknowledgement_failed); not resent`,
    ]);
  });

  test("a resend that npm accepts is acknowledged with its attempt", async () => {
    const f = fixture();
    const cohort = freezeCanaryCohort(f.packages, f.store);
    let writes = 0;
    const wait = noWait();
    await publishPreparedCanaries(
      cohort,
      f.store,
      "synthetic-token",
      reader((name) =>
        Response.json(
          metadata(
            cohort.find((pkg) => pkg.name === name)!,
            false,
          ),
        ),
      ),
      (async () => {
        if (++writes === 1) throw httpError(503, "Service Unavailable");
        return accepted();
      }) as typeof libnpmpublish.publish,
      120_000,
      undefined,
      "canary",
      wait.options,
    );
    expect(writes).toBe(names.length + 1);
    expect(wait.waits).toEqual([5_000]);
    const acks = f.events().filter((event) => event.kind === "WRITE_ACKNOWLEDGED");
    expect(acks.map((event) => event.attempt)).toEqual([2, undefined, undefined, undefined]);
    expect(f.events().find((event) => event.kind === "WRITE_UNKNOWN")).toMatchObject({
      attempt: 1,
      noReplay: false,
      diagnostic: { category: "registry_or_transport_error", code: "E503" },
    });
    expect(f.events().filter((event) => event.kind === "WRITE_PHASE_COMPLETE")).toHaveLength(1);
  });

  test("an uncertain write that npm already serves identically is not resent", async () => {
    const f = fixture();
    const cohort = freezeCanaryCohort(f.packages, f.store);
    let writes = 0;
    const wait = noWait();
    await publishPreparedCanaries(
      cohort,
      f.store,
      "synthetic-token",
      reader((name) =>
        // The first package becomes visible after its lost acknowledgement.
        Response.json(
          metadata(
            cohort.find((pkg) => pkg.name === name)!,
            writes > 0 && name === names[0],
          ),
        ),
      ),
      (async () => {
        if (++writes === 1) throw new Error("synthetic timeout");
        return accepted();
      }) as typeof libnpmpublish.publish,
      120_000,
      undefined,
      "canary",
      wait.options,
    );
    expect(writes).toBe(names.length);
    expect(f.events().filter((event) => event.kind === "WRITE_RETRY")).toHaveLength(0);
    expect(f.events().find((event) => event.kind === "WRITE_PRESENT")).toMatchObject({
      package: names[0],
      attempt: 2,
      evidence: "registry_serves_identical_archive",
    });
    expect(f.events().filter((event) => event.kind === "WRITE_PHASE_COMPLETE")).toHaveLength(1);
  });

  test("npm's conflict on a resend counts as held; the confirm job still proves its bytes", async () => {
    const f = fixture();
    const cohort = freezeCanaryCohort(f.packages, f.store);
    let writes = 0,
      elapsed = 0;
    const wait = noWait();
    const read = reader((name) => {
      const pkg = cohort.find((entry) => entry.name === name)!;
      // npm serves nothing until every write is in, as when it processes slowly.
      return Response.json(metadata(pkg, writes >= names.length + 1 && elapsed > 0));
    });
    await publishPreparedCanaries(
      cohort,
      f.store,
      "synthetic-token",
      read,
      (async () => {
        writes++;
        if (writes === 1) throw new Error("synthetic timeout after npm accepted the write");
        if (writes === 2) throw conflict();
        return accepted();
      }) as typeof libnpmpublish.publish,
      120_000,
      undefined,
      "canary",
      wait.options,
    );
    expect(writes).toBe(names.length + 1);
    expect(f.events().find((event) => event.kind === "WRITE_PRESENT")).toMatchObject({
      package: names[0],
      attempt: 2,
      evidence: "npm_reports_version_held_not_yet_served",
    });
    expect(f.events().filter((event) => event.kind === "WRITE_ACKNOWLEDGED")).toHaveLength(
      names.length - 1,
    );
    await confirmCanaryCohort(cohort, read, {
      custody: f.store,
      now: () => elapsed,
      sleep: async (ms) => {
        elapsed += ms;
      },
      timeoutMs: 5_000,
      pollIntervalMs: 1_000,
      maxPollIntervalMs: 1_000,
    });
    expect(f.events().filter((event) => event.kind === "COHORT_READS_MATCHED")).toHaveLength(1);
  });

  test("a held version with a different archive fails before the next package", async () => {
    const f = fixture();
    const cohort = freezeCanaryCohort(f.packages, f.store);
    let writes = 0;
    await expect(
      publishPreparedCanaries(
        cohort,
        f.store,
        "synthetic-token",
        reader((name) => {
          const pkg = cohort.find((entry) => entry.name === name)!;
          return Response.json(
            metadata(writes > 0 ? { integrity: "sha512-other" } : pkg, writes > 0),
          );
        }),
        (async () => {
          writes++;
          throw httpError(504, "Gateway Timeout");
        }) as typeof libnpmpublish.publish,
        120_000,
        undefined,
        "canary",
        noWait().options,
      ),
    ).rejects.toThrow("integrity differs");
    expect(writes).toBe(1);
    expect(f.events().filter((event) => event.kind === "WRITE_PRESENT")).toHaveLength(0);
  });

  test("a first write that npm calls a conflict fails closed, served or not", async () => {
    for (const servedAfterWrite of [false, true]) {
      const f = fixture();
      const cohort = freezeCanaryCohort(f.packages, f.store);
      let writes = 0;
      await expect(
        publishPreparedCanaries(
          cohort,
          f.store,
          "synthetic-token",
          reader((name) =>
            Response.json(
              metadata(
                cohort.find((pkg) => pkg.name === name)!,
                servedAfterWrite && writes > 0,
              ),
            ),
          ),
          (async () => {
            writes++;
            throw httpError(403, "You cannot publish over the previously published versions: x");
          }) as typeof libnpmpublish.publish,
          120_000,
          undefined,
          "canary",
          noWait().options,
        ),
      ).rejects.toThrow("exists before this run wrote it");
      expect(writes).toBe(1);
      expect(f.events().filter((event) => event.kind === "WRITE_PRESENT")).toHaveLength(0);
      expect(f.events().find((event) => event.kind === "WRITE_UNKNOWN").noReplay).toBe(true);
    }
  });

  test("an npm answer without confirmed provenance is never resent", async () => {
    const f = fixture();
    const cohort = freezeCanaryCohort(f.packages, f.store);
    let writes = 0;
    const wait = noWait();
    await expect(
      publishPreparedCanaries(
        cohort,
        f.store,
        "synthetic-token",
        // npm would answer a resend with a conflict; it must never get one.
        reader((name) =>
          Response.json(
            metadata(
              cohort.find((pkg) => pkg.name === name)!,
              false,
            ),
          ),
        ),
        (async () => {
          writes++;
          if (writes > 1) throw conflict();
          return { ok: true, status: 202 };
        }) as typeof libnpmpublish.publish,
        120_000,
        undefined,
        "canary",
        wait.options,
      ),
    ).rejects.toThrow("without confirmed provenance");
    expect(writes).toBe(1);
    expect(wait.waits).toEqual([]);
    expect(f.events().find((event) => event.kind === "WRITE_UNKNOWN")).toMatchObject({
      attempt: 1,
      noReplay: true,
      diagnostic: { category: "response_without_confirmed_provenance" },
    });
    expect(f.events().filter((event) => event.kind === "WRITE_PRESENT")).toHaveLength(0);
    expect(f.events().filter((event) => event.kind === "WRITE_ACKNOWLEDGED")).toHaveLength(0);
  });

  test("no resend starts that could not finish inside the publish job's window", async () => {
    const f = fixture();
    const cohort = freezeCanaryCohort(f.packages, f.store);
    let writes = 0,
      clock = 0;
    const wait = noWait();
    await expect(
      publishPreparedCanaries(
        cohort,
        f.store,
        "synthetic-token",
        reader((name) =>
          Response.json(
            metadata(
              cohort.find((pkg) => pkg.name === name)!,
              false,
            ),
          ),
        ),
        (async () => {
          writes++;
          // Every write fails only after a long wait, as npm's timeouts do.
          clock += 7 * 60_000;
          throw Object.assign(new Error("network timeout"), {
            code: "FETCH_ERROR",
            type: "request-timeout",
          });
        }) as typeof libnpmpublish.publish,
        120_000,
        undefined,
        "canary",
        { ...wait.options, now: () => clock },
      ),
    ).rejects.toThrow("no time remains in the publish job for a resend");
    // The second write fails at 14 minutes; another resend with its wait, reread
    // and full write deadline would end past the 15-minute window, so none starts.
    expect(CANARY_WRITE_RESEND_WINDOW_MS).toBe(15 * 60_000);
    expect(writes).toBe(2);
    expect(wait.waits).toEqual([5_000]);
    expect(
      f
        .events()
        .filter((event) => event.kind === "WRITE_UNKNOWN")
        .map((event) => [event.attempt, event.noReplay]),
    ).toEqual([
      [1, false],
      [2, true],
    ]);
  });

  test("a definitive refusal is not resent", async () => {
    for (const error of [
      httpError(401, "Unauthorized"),
      httpError(403, "Forbidden"),
      Object.assign(new Error("provenance subject mismatch"), { code: "EUSAGE" }),
    ]) {
      const f = fixture();
      const cohort = freezeCanaryCohort(f.packages, f.store);
      let writes = 0;
      const wait = noWait();
      await expect(
        publishPreparedCanaries(
          cohort,
          f.store,
          "synthetic-token",
          reader((name) =>
            Response.json(
              metadata(
                cohort.find((pkg) => pkg.name === name)!,
                false,
              ),
            ),
          ),
          (async () => {
            writes++;
            throw error;
          }) as typeof libnpmpublish.publish,
          120_000,
          undefined,
          "canary",
          wait.options,
        ),
      ).rejects.toThrow("refused it");
      expect(writes).toBe(1);
      expect(wait.waits).toEqual([]);
      expect(f.events().find((event) => event.kind === "WRITE_UNKNOWN").noReplay).toBe(true);
    }
  });

  test("a stable tag moved between attempts stops the resend", async () => {
    const f = fixture();
    const cohort = freezeCanaryCohort(f.packages, f.store);
    let writes = 0;
    await expect(
      publishPreparedCanaries(
        cohort,
        f.store,
        "synthetic-token",
        reader(() =>
          Response.json(
            writes > 0
              ? { "dist-tags": { latest: "1.1.0" }, versions: {} }
              : { "dist-tags": { latest: "1.0.0" }, versions: {} },
          ),
        ),
        (async () => {
          writes++;
          throw httpError(502, "Bad Gateway");
        }) as typeof libnpmpublish.publish,
        120_000,
        undefined,
        "canary",
        noWait().options,
      ),
    ).rejects.toThrow("Stable tag changed during");
    expect(writes).toBe(1);
  });

  test("classifies npm conflicts, refusals and uncertain failures", () => {
    expect(classifyCanaryWriteFailure(conflict())).toBe("conflict");
    expect(
      classifyCanaryWriteFailure(
        httpError(403, "You cannot publish over the previously published versions: 1.0.1"),
      ),
    ).toBe("conflict");
    expect(classifyCanaryWriteFailure(httpError(403, "Forbidden"))).toBe("refused");
    expect(classifyCanaryWriteFailure(Object.assign(new Error("x"), { code: "ENEEDAUTH" }))).toBe(
      "refused",
    );
    expect(classifyCanaryWriteFailure(new Error("root was signed by 0/3 keys"))).toBe("refused");
    expect(classifyCanaryWriteFailure(new CanaryWriteNotConfirmed("x"))).toBe("unconfirmed");
    for (const error of [
      httpError(500, "Internal Server Error"),
      httpError(429, "Too Many Requests"),
      httpError(422, "Unprocessable Entity"),
      Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
      Object.assign(new Error("tlog"), { code: "TLOG_CREATE_ENTRY_ERROR" }),
      new Error("Canary library publication deadline exceeded; outcome unknown"),
      new CanaryWriteDeadlineExceeded("deadline"),
      "not an error",
    ]) {
      expect(classifyCanaryWriteFailure(error)).toBe("uncertain");
    }
  });

  test("timeout and abort diagnostics keep only allowlisted fields", () => {
    // minipass-fetch's FetchError and AbortError, as npm-registry-fetch throws them.
    class FetchError extends Error {
      code = "FETCH_ERROR";
      type = "request-timeout";
      get name() {
        return "FetchError";
      }
    }
    class AbortError extends Error {
      code = "FETCH_ABORTED";
      type = "aborted";
      get name() {
        return "AbortError";
      }
    }
    expect(canaryWriteFailureDiagnostic(new FetchError("synthetic-secret-token"))).toEqual({
      category: "registry_or_transport_error",
      code: "FETCH_ERROR",
      type: "request-timeout",
      name: "FetchError",
    });
    expect(canaryWriteFailureDiagnostic(new AbortError("synthetic-secret-token"))).toEqual({
      category: "registry_or_transport_error",
      code: "FETCH_ABORTED",
      type: "aborted",
      name: "AbortError",
    });
    expect(canaryWriteFailureDiagnostic(new CanaryWriteDeadlineExceeded("x"))).toEqual({
      category: "publisher_deadline_exceeded",
    });
    expect(canaryWriteFailureDiagnostic(new CanaryWriteNotConfirmed("x"))).toEqual({
      category: "response_without_confirmed_provenance",
    });
    expect(
      canaryWriteFailureDiagnostic(
        Object.assign(new Error("x"), {
          name: "synthetic-secret-token",
          type: "synthetic-secret-token",
        }),
      ),
    ).toEqual({ category: "publication_or_acknowledgement_failed" });
  });

  test("lost acknowledgement storage leaves the original actual intent without permitting another write", async () => {
    const f = fixture();
    const cohort = freezeCanaryCohort(f.packages, f.store);
    const retained = join(f.root, "retained");
    const custody: CanaryCustody = {
      capture: (...args) => f.store.capture(...args),
      record: (kind, fields) => {
        if (kind === "WRITE_ACKNOWLEDGED") renameSync(f.directory, retained);
        return f.store.record(kind, fields);
      },
    };
    let writes = 0;
    await expect(
      publishPreparedCanaries(
        cohort,
        custody,
        "synthetic-token",
        reader((name) =>
          Response.json(
            metadata(
              cohort.find((pkg) => pkg.name === name)!,
              false,
            ),
          ),
        ),
        (async () => {
          writes++;
          return accepted();
        }) as typeof libnpmpublish.publish,
      ),
    ).rejects.toThrow("outcome is unknown");
    expect(writes).toBe(1);
    expect(f.events(retained).filter((event) => event.kind === "WRITE_INTENT")).toHaveLength(1);
    expect(f.events(retained).filter((event) => event.kind === "WRITE_ACKNOWLEDGED")).toHaveLength(
      0,
    );
  });

  test("a caller timeout is unknown even if the detached library later returns success", async () => {
    const f = fixture();
    const cohort = freezeCanaryCohort(f.packages, f.store);
    let writes = 0,
      signal: AbortSignal | undefined;
    let complete!: (value: ReturnType<typeof accepted>) => void;
    const pending = new Promise<ReturnType<typeof accepted>>((resolve) => {
      complete = resolve;
    });
    const publish = async (
      _manifest: unknown,
      _archive: unknown,
      options: { signal?: AbortSignal },
    ) => {
      writes++;
      signal = options.signal;
      return pending;
    };
    await expect(
      publishPreparedCanaries(
        cohort,
        f.store,
        "synthetic-token",
        reader((name) =>
          Response.json(
            metadata(
              cohort.find((pkg) => pkg.name === name)!,
              false,
            ),
          ),
        ),
        publish as typeof libnpmpublish.publish,
        10,
        undefined,
        "canary",
        { sleep: async () => {} },
      ),
    ).rejects.toThrow("outcome is unknown");
    expect(signal?.aborted).toBe(true);
    complete(accepted());
    await pending;
    await Bun.sleep(0);
    // Each timed-out attempt resends the same archive; none counts as acknowledged.
    expect(writes).toBe(CANARY_WRITE_ATTEMPTS);
    expect(f.events().filter((event) => event.kind === "WRITE_UNKNOWN")).toHaveLength(
      CANARY_WRITE_ATTEMPTS,
    );
    expect(f.events().filter((event) => event.kind === "WRITE_ACKNOWLEDGED")).toHaveLength(0);
  });

  test("an intent-only terminated child cannot be resumed through the same receipt directory", () => {
    const f = fixture();
    const directory = join(f.root, "child-receipts");
    const source = `import {CanaryReceiptStore} from ${JSON.stringify(join(repoRoot, "scripts/canary-publication-receipts.ts"))};
      const store = new CanaryReceiptStore(${JSON.stringify(directory)}, ${JSON.stringify(identity)});
      store.record("WRITE_INTENT", {package:"@example/package",version:"1.0.1-canary.4"}); process.exit(7);`;
    const result = spawnSync(process.execPath, ["--no-env-file", "-e", source], {
      env: { PATH: process.env.PATH ?? "" },
      encoding: "utf8",
    });
    expect(result.status).toBe(7);
    expect(f.events(directory).map((event) => event.kind)).toEqual(["WRITE_INTENT"]);
    expect(() => new CanaryReceiptStore(directory, identity)).toThrow();
  });
});

describe("strict raw receipt acceptance", () => {
  test.each(["latest", "integrity", "tag", "attestation", "predicate"] as const)(
    "never admits pins from a wrong %s receipt",
    async (field) => {
      const f = fixture();
      const cohort = freezeCanaryCohort(f.packages, f.store);
      let elapsed = 0;
      await expect(
        confirmCanaryCohort(
          cohort,
          reader((name) => {
            const current = metadata(cohort.find((pkg) => pkg.name === name)!);
            if (field === "latest") current["dist-tags"].latest = "1.1.0";
            if (field === "tag") current["dist-tags"].canary = "1.0.1-canary.3";
            if (field === "integrity") current.versions[version]!.dist.integrity = "sha512-wrong";
            if (field === "attestation")
              current.versions[version]!.dist.attestations.url = undefined as unknown as string;
            if (field === "predicate")
              current.versions[version]!.dist.attestations.provenance.predicateType =
                "https://example.test/wrong";
            return Response.json(current);
          }),
          {
            custody: f.store,
            now: () => elapsed,
            sleep: async (ms) => {
              elapsed += ms;
            },
            timeoutMs: 1000,
          },
        ),
      ).rejects.toThrow();
      expect(f.events().filter((event) => event.kind === "COHORT_READS_MATCHED")).toHaveLength(0);
    },
  );

  test("valid selected responses cannot settle after their custody passes the deadline", async () => {
    const f = fixture();
    const cohort = freezeCanaryCohort(f.packages, f.store).slice(0, 1);
    let elapsed = 0;
    const read: typeof readRegistryPackage = async (...args) => {
      const value = await reader(() => Response.json(metadata(cohort[0]!)))(...args);
      elapsed = 1500;
      return value;
    };
    await expect(
      confirmCanaryCohort(cohort, read, { custody: f.store, now: () => elapsed, timeoutMs: 1000 }),
    ).rejects.toThrow("read_exceeded_deadline");
    expect(
      f
        .events()
        .filter((event) => event.kind === "READ_OBSERVATION")
        .map((e) => e.observation),
    ).toEqual(["read_exceeded_deadline"]);
    expect(f.events().filter((event) => event.kind === "COHORT_READS_MATCHED")).toHaveLength(0);
  });

  test("retains exact invalid body bytes before parsing and only allowlisted headers", async () => {
    const f = fixture();
    const body = "synthetic-invalid-json";
    await expect(
      readRegistryPackage(
        "@example/package",
        async () =>
          new Response(body, {
            headers: {
              "content-type": "application/json",
              authorization: "synthetic-secret-token",
              "set-cookie": "synthetic-cookie",
            },
          }),
        "https://registry.example.test",
        { custody: f.store },
      ),
    ).rejects.toThrow("invalid JSON");
    const recorded = f.events().find((event) => event.kind === "READ_BODY");
    expect(readFileSync(join(f.directory, recorded.body.file), "utf8")).toBe(body);
    expect(JSON.stringify(f.events())).not.toContain("synthetic-secret-token");
    expect(JSON.stringify(f.events())).not.toContain("synthetic-cookie");
    expect(statSync(f.directory).mode & 0o777).toBe(0o700);
    for (const file of readdirSync(f.directory))
      expect(statSync(join(f.directory, file)).mode & 0o777).toBe(0o600);
  });

  test("partial timeout bytes remain incomplete evidence", async () => {
    const f = fixture();
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (++pulls === 1) controller.enqueue(new TextEncoder().encode('{"synthetic":'));
        else controller.error(new DOMException("synthetic body timeout", "TimeoutError"));
      },
    });
    await expect(
      readRegistryPackage(
        "@example/package",
        async () => new Response(body),
        "https://registry.example.test",
        { custody: f.store },
      ),
    ).rejects.toThrow("synthetic body timeout");
    expect(f.events().find((event) => event.kind === "READ_BODY").complete).toBe(false);
    expect(f.events().find((event) => event.kind === "READ_BODY").category).toBe("request_timeout");
    expect(f.events().find((event) => event.kind === "READ_BODY").retained).toBeGreaterThan(0);
  });

  test("oversize bodies retain truthful truncation and never become parsed metadata", async () => {
    const f = fixture();
    await expect(
      readRegistryPackage(
        "@example/package",
        async () => new Response(new Uint8Array(CANARY_RESPONSE_BYTES + 1)),
        "https://registry.example.test",
        { custody: f.store },
      ),
    ).rejects.toThrow("exceeds custody bound");
    const event = f.events().find((entry) => entry.kind === "READ_BODY");
    expect(event.retained).toBe(CANARY_RESPONSE_BYTES);
    expect(event.received).toBe(CANARY_RESPONSE_BYTES + 1);
    expect(event.truncated).toBe(true);
    expect(event.complete).toBe(false);
  });

  test("an ignored request signal still produces a bounded read failure", async () => {
    const f = fixture();
    const never = new Promise<Response>(() => {});
    await expect(
      readRegistryPackage("@example/package", () => never, "https://registry.example.test", {
        custody: f.store,
        signal: AbortSignal.timeout(10),
      }),
    ).rejects.toThrow("timed out");
    expect(f.events().map((event) => event.kind)).toEqual(["READ_FAILED"]);
  });

  test("a stalled response body is bounded without inventing complete custody", async () => {
    const f = fixture();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"synthetic":'));
      },
    });
    await expect(
      readRegistryPackage(
        "@example/package",
        async () => new Response(body),
        "https://registry.example.test",
        { custody: f.store, signal: AbortSignal.timeout(10) },
      ),
    ).rejects.toThrow("timed out");
    const event = f.events().find((entry) => entry.kind === "READ_BODY");
    expect(event.complete).toBe(false);
    expect(event.retained).toBeGreaterThan(0);
    expect(event.category).toBe("request_timeout");
  });

  test("receipt records cannot replace the admitted source", () => {
    const f = fixture();
    expect(() => f.store.record("READ_RESPONSE", { identity: { source: "b".repeat(40) } })).toThrow(
      "admitted identity",
    );
    expect(
      () =>
        new CanaryReceiptStore(join(f.root, "bad-source"), {
          ...identity,
          workflowSource: "invalid",
        }),
    ).toThrow("source identity");
    const split = join(f.root, "split-source");
    const splitIdentity = { ...identity, workflowSource: "b".repeat(40) };
    new CanaryReceiptStore(split, splitIdentity).record("COHORT_PLAN", {});
    expect(f.events(split)[0]).toMatchObject({ protocol: 2, identity: splitIdentity });
  });

  test("a long registry lag can retain more than the former 2048 files", () => {
    expect(PUBLISHER_RECEIPT_FILES).toBe(CANARY_RECEIPT_FILES);
    const f = fixture();
    for (let index = 0; index < 2100; index++) {
      f.store.record("READ_OBSERVATION", { package: names[0], observation: "version_pending" });
    }
    expect(f.store.record("PUBLICATION_FAILED", { phase: "receipt", noReplay: true }).file).toBe(
      "2100.json",
    );
  });
});

describe("fresh complete-cohort qualification", () => {
  test.each(["latest", "canary", "integrity"] as const)(
    "refuses pins when an earlier match changes %s during delayed visibility",
    async (field) => {
      const f = fixture();
      const cohort = freezeCanaryCohort(f.packages, f.store);
      let writes = 0,
        delayedReads = 0,
        changed = false,
        elapsed = 0;
      await expect(
        publishAndConfirm(cohort, f.store, "synthetic-token", {
          publish: (async () => {
            writes++;
            return accepted();
          }) as typeof libnpmpublish.publish,
          read: reader((name) => {
            const pkg = cohort.find((entry) => entry.name === name)!;
            if (writes !== cohort.length) return Response.json(metadata(pkg, false));
            if (name === names[3] && ++delayedReads === 1)
              return Response.json(metadata(pkg, false));
            if (name === names[3]) changed = true;
            const current = metadata(pkg);
            if (name === names[0] && changed) {
              if (field === "latest") current["dist-tags"].latest = "1.1.0";
              if (field === "canary") current["dist-tags"].canary = "1.0.1-canary.3";
              if (field === "integrity") current.versions[version]!.dist.integrity = "sha512-wrong";
            }
            return Response.json(current);
          }),
          now: () => elapsed,
          sleep: async (ms) => {
            elapsed += ms;
          },
          timeoutMs: 5000,
          pollIntervalMs: 1000,
        }),
      ).rejects.toThrow();
      expect(changed).toBe(true);
      expect(writes).toBe(4);
      expect(f.events().filter((event) => event.kind === "COHORT_READS_MATCHED")).toHaveLength(0);
      expect(f.events().filter((event) => event.kind === "SITE_PINS_WRITTEN")).toHaveLength(0);
    },
  );

  test("final qualification remains inside the original monotonic deadline", async () => {
    const f = fixture();
    const cohort = freezeCanaryCohort(f.packages, f.store);
    let writes = 0,
      firstPackageReads = 0,
      elapsed = 0;
    await expect(
      publishAndConfirm(cohort, f.store, "synthetic-token", {
        publish: (async () => {
          writes++;
          return accepted();
        }) as typeof libnpmpublish.publish,
        read: reader((name) => {
          const final = writes === cohort.length;
          if (final && name === names[0] && ++firstPackageReads === 2) elapsed = 1001;
          return Response.json(
            metadata(
              cohort.find((pkg) => pkg.name === name)!,
              final,
            ),
          );
        }),
        now: () => elapsed,
        timeoutMs: 1000,
      }),
    ).rejects.toThrow();
    expect(firstPackageReads).toBe(2);
    expect(writes).toBe(4);
    expect(f.events().filter((event) => event.kind === "COHORT_READS_MATCHED")).toHaveLength(0);
  });

  test("actual final-response custody failure prevents pins", async () => {
    const f = fixture();
    const cohort = freezeCanaryCohort(f.packages, f.store);
    const retained = join(f.root, "retained-final-response");
    let writes = 0,
      firstPackageReads = 0,
      moved = false;
    await expect(
      publishAndConfirm(cohort, f.store, "synthetic-token", {
        publish: (async () => {
          writes++;
          return accepted();
        }) as typeof libnpmpublish.publish,
        read: reader((name) => {
          const final = writes === cohort.length;
          if (final && name === names[0] && ++firstPackageReads === 2) {
            renameSync(f.directory, retained);
            moved = true;
          }
          return Response.json(
            metadata(
              cohort.find((pkg) => pkg.name === name)!,
              final,
            ),
          );
        }),
      }),
    ).rejects.toThrow();
    expect(moved).toBe(true);
    expect(writes).toBe(4);
    expect(f.events(retained).filter((event) => event.kind === "WRITE_ACKNOWLEDGED")).toHaveLength(
      4,
    );
    expect(
      f.events(retained).filter((event) => event.kind === "COHORT_READS_MATCHED"),
    ).toHaveLength(0);
  });

  test("every early match is reread once in the final complete-cohort pass", async () => {
    const f = fixture();
    const cohort = freezeCanaryCohort(f.packages, f.store);
    let writes = 0;
    const receiptReads = new Map<string, number>();
    const pins = await publishAndConfirm(cohort, f.store, "synthetic-token", {
      publish: (async () => {
        writes++;
        return accepted();
      }) as typeof libnpmpublish.publish,
      read: reader((name) => {
        const final = writes === cohort.length;
        if (final) receiptReads.set(name, (receiptReads.get(name) ?? 0) + 1);
        return Response.json(
          metadata(
            cohort.find((pkg) => pkg.name === name)!,
            final,
          ),
        );
      }),
    });
    expect(pins).toEqual(Object.fromEntries(names.map((name) => [name, version])));
    expect([...receiptReads.entries()]).toEqual(names.map((name) => [name, 2]));
    const matched = f.events().find((event) => event.kind === "COHORT_READS_MATCHED");
    expect(matched.observations).toBe(8);
    expect(matched.freshCompleteCohort).toBe(true);
  });
});
