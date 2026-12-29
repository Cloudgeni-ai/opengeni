import postgres from "postgres";
import { ensureTestImage } from "../test-image";
import {
  claimReaperPass,
  finishAcquisition,
  beginAcquisition,
  startCleanupPass,
} from "./reaper-pass";
import { detachDeadScratchRolesOnce } from "./scratch-roles";
import {
  ADMIN_URL,
  APP_PASSWORD,
  CONTAINER,
  IMAGE,
  NATIVE_PG_URL,
  PASSWORD,
  PORT,
  docker,
  dockerCallFailure,
  dockerOk,
} from "./server";
import {
  type ContainerHandle,
  processIsAlive,
  readContainerState,
  withLock,
  writeContainerState,
} from "./state-files";
import { ensureTemplateBuilt, templateReady } from "./template";

async function startSharedContainer(
  minimumAttempts: number,
): Promise<{ id: string } | { failure: string }> {
  const required = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
  let args: string[];
  try {
    args = sharedTestContainerRunArgs(await ensureTestImage(IMAGE, { once: !required }));
  } catch (error) {
    return { failure: error instanceof Error ? error.message : String(error) };
  }
  const attempts = Math.max(required ? 5 : 1, minimumAttempts);
  let failure = "";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const started = await docker(args).catch((error: unknown) => {
      failure = dockerCallFailure(error);
      return null;
    });
    const startedId = started?.stdout.trim() ?? "";
    if (/^[a-f0-9]{64}$/u.test(startedId)) {
      return { id: startedId };
    }

    // `docker run` is outcome-ambiguous when the daemon briefly stops
    // answering: the named container may have been created despite the failed
    // client call. Re-probe that exact name before attempting another create.
    const probe = await probeContainer();
    if (probe.available && probe.id) {
      if (probe.status === "running" || probe.status === "restarting") {
        return { id: probe.id };
      }
      const resumed =
        probe.status === "paused"
          ? await dockerOk(["unpause", probe.id])
          : await dockerOk(["start", probe.id]);
      if (resumed) {
        return { id: probe.id };
      }
      await dockerOk(["rm", "-f", "-v", probe.id]);
    }

    if (attempt < attempts) {
      await Bun.sleep(250 * attempt);
    }
  }
  return { failure: failure || "docker run returned no container id" };
}

type ContainerProbe =
  | { available: true; id: string | null; status: string | null }
  | { available: false; failure: string };

async function probeContainer(): Promise<ContainerProbe> {
  let failure = "";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const result = await docker([
        "inspect",
        "--type",
        "container",
        "--format",
        "{{.Id}}\t{{.State.Status}}",
        CONTAINER,
      ]);
      const [id, status, ...extra] = result.stdout.trim().split("\t");
      if (extra.length > 0 || !id || !/^[a-f0-9]{64}$/u.test(id) || !status) {
        throw new Error("shared-pg: Docker returned an invalid container inspection");
      }
      return { available: true, id, status };
    } catch (error) {
      const stderr = String((error as { stderr?: unknown })?.stderr ?? "");
      if (/no such (object|container)/iu.test(stderr)) {
        return { available: true, id: null, status: null };
      }
      failure = dockerCallFailure(error);
    }
    await Bun.sleep(100 * (attempt + 1));
  }
  return { available: false, failure };
}

async function waitForReady(url: string, native: boolean): Promise<void> {
  const deadline = Date.now() + 120_000;
  for (;;) {
    try {
      const probe = postgres(url, { max: 1, connect_timeout: 2 });
      try {
        await probe`SELECT 1`;
        return;
      } finally {
        await probe.end();
      }
    } catch (err) {
      if (Date.now() > deadline) {
        const recovery = native
          ? ""
          : `. If this repeats, remove the container and run again: docker rm -f -v ${CONTAINER}`;
        throw new Error(
          `shared-pg: postgres did not become ready in time: ${String(err)}${recovery}`,
          { cause: err },
        );
      }
      await Bun.sleep(500);
    }
  }
}

/**
 * Ensure the single shared container is up and the cluster-global opengeni_app
 * role exists, then register one exact holder. Lock-guarded so exactly one
 * parallel worker starts it. Returns null (and registers no holder) if Docker is
 * unavailable and PostgreSQL is optional. Required database runs fail instead
 * of reporting unexecuted assertions as passing. An explicit OPENGENI_TEST_PG_URL uses the
 * externally owned cluster instead and fails on unavailable/invalid fixtures.
 */
export async function ensureContainerAndAcquire(): Promise<ContainerHandle | null> {
  // Tests of one migration start from an old prefix, seed rows and upgrade over
  // open connections. No release runs beside them, so say so to the runner.
  process.env.OPENGENI_MIGRATION_SERVICES_STOPPED ??= "true";
  let claimedCleanup = false;
  const handle = await withLock(async (): Promise<ContainerHandle | null> => {
    if (NATIVE_PG_URL) {
      const admin = postgres(ADMIN_URL, { max: 1, connect_timeout: 5 });
      try {
        const [role] = await admin`
          SELECT rolsuper FROM pg_roles WHERE rolname = current_user`;
        if (!role?.rolsuper) {
          throw new Error(
            "shared-pg: OPENGENI_TEST_PG_URL requires a superuser test-cluster login",
          );
        }
        const [vector] = await admin`
          SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`;
        if (!vector) {
          throw new Error("shared-pg: native PostgreSQL requires the pgvector extension installed");
        }
      } finally {
        await admin.end().catch(() => undefined);
      }
      await detachDeadScratchRolesOnce();
      await ensureAppRole();
      await ensureTemplateBuilt();
      claimedCleanup = await claimReaperPass();
      // Native servers are externally owned, not Docker generations. Release
      // drops only the database allocated by this acquisition, never the server.
      return { generation: "native", token: crypto.randomUUID(), native: true };
    }
    const priorState = await readContainerState();
    // Explicitly opt into a prestarted, disposable native PostgreSQL fixture
    // with this harness's loopback port and role/password contract. Never
    // control or remove that server through Docker.
    const native = process.env.OPENGENI_TEST_PG_NATIVE === "1";
    let replacedStaleContainer = false;
    if (!native) {
      const liveHolders = priorState
        ? Object.values(priorState.holders).filter((holder) => processIsAlive(holder.pid)).length
        : 0;
      if (liveHolders === 0) {
        const running = await probeContainerSpec();
        if (
          running &&
          sharedTestContainerNeedsReplacement({ runningSpec: running.spec, liveHolders })
        ) {
          replacedStaleContainer = await dockerOk(["rm", "-f", "-v", running.id]);
        }
      }
    }
    // A warm fixture's data plane is the authoritative fast path. Docker
    // Desktop/OrbStack's control API can briefly stop answering under a heavily
    // parallel suite even while PostgreSQL remains completely healthy. The
    // fingerprinted immutable template proves this is our exact fixture, so a
    // transient `docker inspect` outage must not turn into skipped DB tests.
    let generation = native
      ? new Bun.CryptoHasher("sha256").update(`native:${ADMIN_URL}`).digest("hex")
      : priorState && !replacedStaleContainer && (await templateReady())
        ? priorState.generation
        : null;
    if (!generation) {
      const probe = await probeContainer();
      if (!probe.available) {
        return unavailableSharedTestDatabase(probe.failure);
      }
      generation = probe.id;
      if (generation && probe.status !== "running" && probe.status !== "restarting") {
        const resumed =
          probe.status === "paused"
            ? await dockerOk(["unpause", generation])
            : await dockerOk(["start", generation]);
        if (!resumed) {
          await dockerOk(["rm", "-f", "-v", generation]);
          generation = null;
        }
      }
    }
    if (!generation) {
      // Remove only an inspect-confirmed stopped leftover, then start fresh.
      // NOT --rm: the container must survive across test-file waves and later
      // commands so the fixed port is never rebound while its proxy tears down.
      // The postgres image declares an anonymous data volume. Remove it with
      // an unusable leftover so failed generations do not leak full clusters.
      await dockerOk(["rm", "-f", "-v", CONTAINER]);
      // ONE container is shared by every DB/API/worker integration test FILE in
      // the parallel `bun test` run. Each file opens its own connection pool (the
      // createDb pool + a superuser admin pool), so dozens of files together can
      // demand many hundreds of simultaneous server connections. Default
      // postgres max_connections=100 would be exhausted ("too many clients"),
      // which surfaces as silently-wrong RLS reads (a freshly-written row not
      // visible) rather than a clean error. Give the throwaway test server a
      // generous ceiling so the whole suite fits. `MAX_CONNECTIONS` keeps the
      // per-file pools small as a second line of defence.
      // A just-replaced container's port can take a moment to free up.
      const started = await startSharedContainer(replacedStaleContainer ? 5 : 1);
      if ("failure" in started) {
        return unavailableSharedTestDatabase(started.failure);
      }
      generation = started.id;
    }
    if (!generation) {
      throw new Error("shared-pg: running container has no generation id");
    }
    await waitForReady(ADMIN_URL, native);
    // A killed test process can leave Docker's independently-running container
    // alive after `docker run` but before cluster bootstrap. Repair the
    // cluster-global role on EVERY acquisition, not only the fresh-start branch;
    // otherwise the running container looks healthy while every FORCE-RLS clone
    // fails with `role opengeni_app does not exist`.
    await detachDeadScratchRolesOnce();
    await ensureAppRole();
    // Build the once-per-container migrated template (idempotent; self-heals a
    // crashed partial). Inside the lock so exactly one process pays the
    // migration; every acquire after that just clones from it.
    await ensureTemplateBuilt();
    const latestState = await readContainerState();
    const holders = latestState?.generation === generation ? latestState.holders : {};
    for (const [token, holder] of Object.entries(holders)) {
      if (!processIsAlive(holder.pid)) {
        delete holders[token];
      }
    }
    const token = crypto.randomUUID();
    holders[token] = { pid: process.pid };
    await writeContainerState({ generation, holders });
    claimedCleanup = await claimReaperPass();
    return { generation, token };
  });
  if (handle) {
    beginAcquisition();
    if (claimedCleanup) startCleanupPass();
  }
  return handle;
}

async function ensureAppRole(): Promise<void> {
  const admin = postgres(ADMIN_URL, { max: 1 });
  try {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await admin.unsafe(`
            DO $$ BEGIN
              IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='opengeni_app') THEN
                CREATE ROLE opengeni_app WITH LOGIN NOSUPERUSER NOBYPASSRLS
                  NOCREATEROLE NOCREATEDB NOREPLICATION NOINHERIT PASSWORD '${APP_PASSWORD}';
              ELSE
                ALTER ROLE opengeni_app WITH LOGIN NOSUPERUSER NOBYPASSRLS
                  NOCREATEROLE NOCREATEDB NOREPLICATION NOINHERIT PASSWORD '${APP_PASSWORD}';
              END IF;
            END $$;`);
        break;
      } catch (error) {
        const details = error as { code?: unknown; message?: unknown; routine?: unknown };
        const concurrentCatalogUpdate =
          details.code === "XX000" &&
          details.message === "tuple concurrently updated" &&
          details.routine === "simple_heap_update";
        const concurrentRoleCreate =
          details.code === "42710" &&
          typeof details.message === "string" &&
          /^role ".+" already exists$/u.test(details.message);
        if ((!concurrentCatalogUpdate && !concurrentRoleCreate) || attempt === 20) throw error;
        await Bun.sleep(Math.min(25 * attempt, 250));
      }
    }
  } finally {
    await admin.end().catch(() => undefined);
  }
}

export async function releaseContainer(handle: ContainerHandle): Promise<void> {
  try {
    if (handle.native) return;
    await withLock(async () => {
      const state = await readContainerState();
      if (state?.generation !== handle.generation || !state.holders[handle.token]) {
        return;
      }
      delete state.holders[handle.token];
      // Keep the exact generation warm even when the holder set becomes empty.
      // A later file/command can safely reuse its immutable fingerprinted
      // template. Eager removal made the next `docker run -p 61440:5432` race the
      // desktop runtime's asynchronous port-proxy teardown, causing every later
      // PostgreSQL test to report the database unavailable.
      await writeContainerState(state);
    });
  } finally {
    await finishAcquisition();
  }
}

function unavailableSharedTestDatabase(reason: string): null {
  if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
    throw new Error(
      `OPENGENI_REQUIRE_REAL_DB=1 but disposable PostgreSQL is unavailable: ${reason}`,
    );
  }
  return null;
}

const SHARED_TEST_CONTAINER_SPEC_LABEL = "com.opengeni.shared-pg-spec";

/*
 * Parallel queries allocate dynamic shared memory in /dev/shm, and Docker's
 * 64 MB default is too small for hundreds of concurrent test connections: a
 * single parallel hash can ask for 32 MB, the allocation fails with "No space
 * left on device", and a FORCE drop issued right after such a failure has
 * crashed the whole server into recovery. 1 GB is a tmpfs ceiling, not a
 * reservation; only used pages count.
 */
function sharedTestContainerOptions(): string[] {
  return [
    "--shm-size=1g",
    "-e",
    `POSTGRES_PASSWORD=${PASSWORD}`,
    "-p",
    `${PORT}:5432`,
    "--name",
    CONTAINER,
  ];
}

/*
 * The server holds only throwaway test databases, so it never waits for the
 * disk: that wait was about a third of the database files' time. Commits still
 * survive a PostgreSQL crash, because `synchronous_commit` stays on. Only a
 * machine crash can damage the data; then remove the container and the next
 * test run rebuilds it.
 */
const SHARED_TEST_SERVER_ARGS = [
  "-c",
  "max_connections=1000",
  "-c",
  "shared_buffers=256MB",
  "-c",
  "fsync=off",
  "-c",
  "full_page_writes=off",
];

/** Fingerprint of everything that shapes the container; stamped on it as a label. */
export function sharedTestContainerSpec(): string {
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([sharedTestContainerOptions(), IMAGE, SHARED_TEST_SERVER_ARGS]))
    .digest("hex")
    .slice(0, 16);
}

/** `docker run` arguments for the shared test server. `image` names the same
 * pinned image, by the registry it was pulled from. */
export function sharedTestContainerRunArgs(image = IMAGE): string[] {
  return [
    "run",
    "-d",
    ...sharedTestContainerOptions(),
    "--label",
    `${SHARED_TEST_CONTAINER_SPEC_LABEL}=${sharedTestContainerSpec()}`,
    image,
    ...SHARED_TEST_SERVER_ARGS,
  ];
}

/**
 * The container is kept warm indefinitely, so a changed run spec (for example
 * more shared memory) would otherwise never reach a long-lived machine. Replace
 * a container built from another spec, but only while nobody holds it: a
 * container in use is never disturbed, and the next idle acquire upgrades it.
 */
export function sharedTestContainerNeedsReplacement(input: {
  runningSpec: string | null;
  liveHolders: number;
}): boolean {
  return (
    input.liveHolders === 0 &&
    input.runningSpec !== null &&
    input.runningSpec !== sharedTestContainerSpec()
  );
}

/**
 * The spec label of the running container, "" for a container without one, or
 * null when there is no container or Docker cannot answer (never replace then).
 */
async function probeContainerSpec(): Promise<{ id: string; spec: string } | null> {
  try {
    const result = await docker([
      "inspect",
      "--type",
      "container",
      "--format",
      "{{.Id}}\t{{json .Config.Labels}}",
      CONTAINER,
    ]);
    const [id, labelsJson, ...extra] = result.stdout.trim().split("\t");
    if (extra.length > 0 || !id || !/^[a-f0-9]{64}$/u.test(id) || labelsJson === undefined) {
      return null;
    }
    const labels = JSON.parse(labelsJson) as Record<string, unknown> | null;
    const spec = labels?.[SHARED_TEST_CONTAINER_SPEC_LABEL];
    return { id, spec: typeof spec === "string" ? spec : "" };
  } catch {
    return null;
  }
}
