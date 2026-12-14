import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  clearRunCredentials,
  materializeBackgroundRunCredentials,
  materializeRunCredentials,
  renewableRunCredentialMaterial,
  runCredentialRoot,
  withRunCredentialsSession,
} from "../src/sandbox";
import {
  GOOGLE_CLOUD_CLI_ON_DEMAND_ARCHIVES,
  GOOGLE_CLOUD_CLI_ON_DEMAND_CACHE_DIRECTORIES,
  GOOGLE_CLOUD_CLI_ON_DEMAND_VERSION,
  googleCloudCliWrapper,
} from "../src/sandbox/google-cloud-cli";
import {
  type LiveLocalSession,
  closeLiveBoxes,
  installFakeAz,
  makeBox,
} from "./run-credentials-fixture";

setDefaultTimeout(30_000);

const linuxDescribe = describe.skipIf(process.platform !== "linux");

afterEach(closeLiveBoxes);

linuxDescribe("Google Cloud CLI on a real local box", () => {
  test("a GCP identity puts gcloud first on PATH, which runs the box's gcloud or the one installed for the box, and goes with GCP", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const root = runCredentialRoot(sessionId);
    const { fakeDirectory, azure } = await installFakeAz(session, sessionId);
    const directory = `/tmp/opengeni-no-gcloud-${sessionId}`;
    const cache = `${directory}/cache`;
    const commands =
      "sh cat chmod cut date dirname env find flock grep id mkdir mv readlink rm rmdir sha256sum sleep timeout uname";
    const prepared = await session.exec({
      cmd: [
        `mkdir -p ${directory}/bin ${directory}/real ${cache}/${GOOGLE_CLOUD_CLI_ON_DEMAND_VERSION}/bin`,
        `for name in ${commands}; do found="$(command -v "$name")" && ln -s "$found" ${directory}/bin/"$name" || exit 1; done`,
        `printf '%s\\n' '#!/bin/sh' 'printf "box:%s" "$*"' > ${directory}/real/gcloud`,
        `printf '%s\\n' '#!/bin/sh' 'printf "installed:%s:%s" "$*" "$CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE"' > ${cache}/${GOOGLE_CLOUD_CLI_ON_DEMAND_VERSION}/bin/gcloud`,
        `chmod 0755 ${directory}/real/gcloud ${cache}/${GOOGLE_CLOUD_CLI_ON_DEMAND_VERSION}/bin/gcloud`,
        `chmod 0700 ${cache}`,
      ].join("\n"),
    });
    expect(prepared.exitCode).toBe(0);
    const withAzure = azure("token-one");
    const both = {
      ...withAzure,
      files: [
        ...withAzure.files,
        {
          path: "gcp/identity/credentials.json",
          content: "{}\n",
          mode: "0400" as const,
          renewable: true,
        },
      ],
      fileEnvironment: {
        ...withAzure.fileEnvironment,
        CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: "gcp/identity/credentials.json",
      },
    };
    const options = { sessionId, attemptId: crypto.randomUUID(), executionGeneration: 1 };
    await materializeRunCredentials(session as never, both, options);
    const gcloud = async (args: string, path: string, prefix = "") =>
      await withRunCredentialsSession(session, sessionId).exec({
        cmd: `export OPENGENI_GOOGLE_CLOUD_CLI_CACHE=${cache}; ${prefix ? `${prefix}; ` : ""}PATH="\${PATH%%:*}:${path}${directory}/bin"; timeout 20 gcloud ${args}`,
      });
    // The box's own gcloud runs as it is.
    expect((await gcloud("version", `${directory}/real:`)).stdout).toBe("box:version");
    // Without one, the box's installed copy runs, with the identity.
    const installed = await gcloud("projects list", "");
    expect(installed.stdout).toBe(
      `installed:projects list:${root}/live/files/gcp/identity/credentials.json`,
    );
    // Neither installed nor the identity: nothing is installed.
    await session.exec({ cmd: `rm -rf ${cache}/${GOOGLE_CLOUD_CLI_ON_DEMAND_VERSION}` });
    const none = await gcloud("version", "", "unset CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE");
    expect(none.exitCode).toBe(127);
    expect(none.stderr).toBe("gcloud: real command not found on PATH\n");
    expect((await session.exec({ cmd: `ls -A ${cache}` })).stdout).toBe("");

    // GCP goes: so does gcloud, and az stays.
    await materializeRunCredentials(session as never, azure("token-two"), {
      ...options,
      pruneSupersededGenerations: true,
    });
    const left = await session.exec({
      cmd: `test -e ${root}/bin/gcloud; echo $?; test -x ${root}/bin/az; echo $?`,
    });
    expect(left.stdout.trim().split("\n")).toEqual(["1", "0"]);
    // A background generation that recovers GCP puts gcloud back.
    expect(
      await materializeBackgroundRunCredentials(
        session as never,
        renewableRunCredentialMaterial(both)!,
        options,
      ),
    ).toBe("written");
    expect((await session.exec({ cmd: `test -x ${root}/bin/gcloud; echo $?` })).stdout.trim()).toBe(
      "0",
    );
    await clearRunCredentials(session as never, sessionId);
    await session.exec({ cmd: `rm -rf ${directory} ${fakeDirectory}` });
  });

  test("a gcloud install that fails ends the command with the reason, then waits a minute to retry", async () => {
    const session = await makeBox();
    const directory = `/tmp/opengeni-gcloud-fail-${crypto.randomUUID()}`;
    const cache = `${directory}/cache`;
    const commands =
      "sh cat chmod cut date dirname env find grep id mkdir mv readlink rm sha256sum sleep tail timeout uname";
    const prepared = await session.exec({
      cmd: [
        `mkdir -p ${directory}/bin ${directory}/wrapper`,
        `for name in ${commands}; do found="$(command -v "$name")" && ln -s "$found" ${directory}/bin/"$name" || exit 1; done`,
        // A download that is not the pinned archive.
        `printf '%s\\n' '#!/bin/sh' 'while [ "$1" != -o ]; do shift; done' 'echo tampered > "$2"' > ${directory}/bin/curl`,
        `chmod 0755 ${directory}/bin/curl`,
      ].join("\n"),
    });
    expect(prepared.exitCode).toBe(0);
    const wrapper = `${directory}/wrapper/gcloud`;
    await session.exec({
      cmd: `cat > ${wrapper} <<'SH'\n${googleCloudCliWrapper()}SH\nchmod 0700 ${wrapper}`,
    });
    const run = async () =>
      await session.exec({
        cmd: `export OPENGENI_GOOGLE_CLOUD_CLI_CACHE=${cache} CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE=/dev/null; PATH="${directory}/wrapper:${directory}/bin"; gcloud version`,
      });
    const first = await run();
    expect(first.exitCode).toBe(127);
    expect(first.stderr).toContain(
      `installing gcloud ${GOOGLE_CLOUD_CLI_ON_DEMAND_VERSION} from Google, once for this box`,
    );
    expect(first.stderr).toContain("the download does not match its pinned SHA-256.");
    const again = await run();
    expect(again.exitCode).toBe(127);
    expect(again.stderr).not.toContain("installing gcloud");
    expect(again.stderr).toContain("the download does not match its pinned SHA-256.");
    expect(
      (
        await session.exec({
          cmd: `ls -A ${cache} | grep -c -e stage -e '^${GOOGLE_CLOUD_CLI_ON_DEMAND_VERSION}$' || :`,
        })
      ).stdout.trim(),
    ).toBe("0");
    expect(GOOGLE_CLOUD_CLI_ON_DEMAND_CACHE_DIRECTORIES).not.toContain("/workspace");
    expect(GOOGLE_CLOUD_CLI_ON_DEMAND_CACHE_DIRECTORIES).not.toContain("HOME");
    await session.exec({ cmd: `rm -rf ${directory}` });
  });

  test("first gcloud commands that run together download once and share its failure", async () => {
    const session = await makeBox();
    const directory = `/tmp/opengeni-gcloud-race-${crypto.randomUUID()}`;
    const cache = `${directory}/cache`;
    const commands =
      "sh cat chmod cut date dirname env find flock grep id mkdir mv readlink rm sha256sum sleep tail timeout uname";
    const prepared = await session.exec({
      cmd: [
        `mkdir -p ${directory}/bin ${directory}/wrapper`,
        `for name in ${commands}; do found="$(command -v "$name")" && ln -s "$found" ${directory}/bin/"$name" || exit 1; done`,
        // A slow download that is not the pinned archive, counting its runs.
        `printf '%s\\n' '#!/bin/sh' 'echo run >> ${directory}/downloads' 'sleep 2' 'while [ "$1" != -o ]; do shift; done' 'echo tampered > "$2"' > ${directory}/bin/curl`,
        `chmod 0755 ${directory}/bin/curl`,
      ].join("\n"),
    });
    expect(prepared.exitCode).toBe(0);
    const wrapper = `${directory}/wrapper/gcloud`;
    await session.exec({
      cmd: `cat > ${wrapper} <<'SH'\n${googleCloudCliWrapper()}SH\nchmod 0700 ${wrapper}`,
    });
    const run = async (index: number) =>
      await session.exec({
        cmd: `export OPENGENI_GOOGLE_CLOUD_CLI_CACHE=${cache} CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE=/dev/null; PATH="${directory}/wrapper:${directory}/bin"; sleep 0.${index}; gcloud version`,
      });
    const results = await Promise.all([run(0), run(2), run(4)]);
    for (const result of results) {
      expect(result.exitCode).toBe(127);
      expect(result.stderr).toContain("the download does not match its pinned SHA-256.");
    }
    expect(results.filter((result) => result.stderr.includes("installing gcloud"))).toHaveLength(1);
    expect((await session.exec({ cmd: `wc -l < ${directory}/downloads` })).stdout.trim()).toBe("1");
    await session.exec({ cmd: `rm -rf ${directory}` });
  });

  test("gcloud installed on first use runs on the box's python3 even under a path with a space", async () => {
    const session = await makeBox();
    const directory = `/tmp/opengeni-gcloud-python-${crypto.randomUUID()}`;
    const python = `${directory}/Python 3/bin/python3`;
    const run = await withLocalGcloudArchive(session, directory, python);
    const first = await run();
    expect(first.exitCode).toBe(0);
    expect(first.stdout).toBe(`python:${python}`);
    const again = await run();
    expect(again.exitCode).toBe(0);
    expect(again.stderr).toBe("");
    expect(again.stdout).toBe(`python:${python}`);
    await session.exec({ cmd: `rm -rf ${directory}` });
  });

  test("a slow python3 check counts toward the gcloud install deadline", async () => {
    const session = await makeBox();
    const directory = `/tmp/opengeni-gcloud-slow-python-${crypto.randomUUID()}`;
    const run = await withLocalGcloudArchive(
      session,
      directory,
      `${directory}/python/python3`,
      "sleep 4",
    );
    const started = Date.now();
    const result = await run("export OPENGENI_GOOGLE_CLOUD_CLI_INSTALL_SECONDS=2");
    expect(Date.now() - started).toBeLessThan(3_500);
    expect(result.exitCode).toBe(127);
    expect(result.stderr).toContain(
      "gcloud: Opengeni could not install the Google Cloud CLI: it did not finish within 2 seconds.",
    );
    // On a box without timeout it says why instead of installing unbounded.
    await session.exec({ cmd: `rm -rf ${directory}/cache; rm -f ${directory}/bin/timeout` });
    const bare = await run();
    expect(bare.exitCode).toBe(127);
    expect(bare.stderr).toBe(
      "gcloud: The Google Cloud CLI is not installed, and Opengeni needs the timeout command (coreutils) to install it.\nInstall it from https://cloud.google.com/sdk/docs/install\n",
    );
    await session.exec({ cmd: `sleep 3; rm -rf ${directory}` });
  });

  test("gcloud's install deadline ends a python3 that ignores TERM, and what it started", async () => {
    const session = await makeBox();
    const directory = `/tmp/opengeni-gcloud-term-python-${crypto.randomUUID()}`;
    const run = await withLocalGcloudArchive(
      session,
      directory,
      `${directory}/python/python3`,
      `trap "" TERM; sleep 30 & echo $! > ${directory}/child; wait`,
    );
    const started = Date.now();
    const result = await run("export OPENGENI_GOOGLE_CLOUD_CLI_INSTALL_SECONDS=2");
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(result.exitCode).toBe(127);
    expect(result.stderr).toContain(
      "gcloud: Opengeni could not install the Google Cloud CLI: it did not finish within 2 seconds.",
    );
    // The process it started went with it.
    const child = await session.exec({
      cmd: `kill -0 "$(cat ${directory}/child)" 2>/dev/null && echo running || echo gone`,
    });
    expect(child.stdout.trim()).toBe("gone");
    await session.exec({ cmd: `rm -rf ${directory}` });
  });

  test("a gcloud download that ends on TERM takes the child it left ignoring TERM with it", async () => {
    const session = await makeBox();
    const directory = `/tmp/opengeni-gcloud-term-child-${crypto.randomUUID()}`;
    const run = await withLocalGcloudArchive(session, directory, `${directory}/python/python3`);
    // curl ends on TERM; the child it started ignores TERM and keeps its output open.
    await session.exec({
      cmd: [
        `cat > ${directory}/bin/curl <<'SH'`,
        "#!/bin/sh",
        `(trap "" TERM; exec sleep 30) & echo $! > ${directory}/child`,
        'trap "exit 1" TERM',
        "sleep 30 & wait",
        "SH",
        `chmod 0755 ${directory}/bin/curl`,
      ].join("\n"),
    });
    const started = Date.now();
    const result = await run("export OPENGENI_GOOGLE_CLOUD_CLI_INSTALL_SECONDS=2");
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(result.exitCode).toBe(127);
    expect(result.stderr).toContain(
      "gcloud: Opengeni could not install the Google Cloud CLI: it did not finish within 2 seconds.",
    );
    const child = await session.exec({
      cmd: `kill -0 "$(cat ${directory}/child)" 2>/dev/null && echo running || echo gone`,
    });
    expect(child.stdout.trim()).toBe("gone");
    await session.exec({ cmd: `rm -rf ${directory}` });
  });

  test("a gcloud unpack or first run that takes the rest of the budget says it timed out", async () => {
    const session = await makeBox();
    const directory = `/tmp/opengeni-gcloud-slow-steps-${crypto.randomUUID()}`;
    const timedOut =
      "gcloud: Opengeni could not install the Google Cloud CLI: it did not finish within 2 seconds.\nInstall it from https://cloud.google.com/sdk/docs/install\n";
    // A slow first run of the unpacked CLI.
    const slowRun = await withLocalGcloudArchive(
      session,
      directory,
      `${directory}/python/python3`,
      ":",
      "sleep 4",
    );
    const ran = await slowRun("export OPENGENI_GOOGLE_CLOUD_CLI_INSTALL_SECONDS=2");
    expect(ran.exitCode).toBe(127);
    expect(ran.stderr).toContain(timedOut);
    expect(ran.stderr).not.toMatch(/could not be unpacked|does not run/);
    // A slow unpack.
    await session.exec({
      cmd: [
        `rm -rf ${directory}/cache`,
        `real_tar="$(readlink -f ${directory}/bin/tar)" && rm -f ${directory}/bin/tar`,
        `printf '%s\\n' '#!/bin/sh' 'sleep 4' "exec $real_tar \\"\\$@\\"" > ${directory}/bin/tar`,
        `chmod 0755 ${directory}/bin/tar`,
      ].join("\n"),
    });
    const unpacked = await slowRun("export OPENGENI_GOOGLE_CLOUD_CLI_INSTALL_SECONDS=2");
    expect(unpacked.exitCode).toBe(127);
    expect(unpacked.stderr).toContain(timedOut);
    expect(unpacked.stderr).not.toMatch(/could not be unpacked|does not run/);
    await session.exec({ cmd: `rm -rf ${directory}` });
  });
});

/**
 * A gcloud wrapper whose pinned archive is a local stand-in for the CLI that
 * prints the Python it was given, with only `python` as python3 on PATH.
 */
async function withLocalGcloudArchive(
  session: LiveLocalSession,
  directory: string,
  python: string,
  pythonPrelude = ":",
  gcloudPrelude = ":",
): Promise<(prefix?: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>> {
  const pythonDirectory = python.slice(0, python.lastIndexOf("/"));
  const commands =
    "sh cat chmod cut date dirname env find flock grep gzip id mkdir mktemp mv readlink rm sed sha256sum sleep tail tar timeout uname";
  const prepared = await session.exec({
    cmd: [
      `real_python="$(command -v python3)" || exit 1`,
      `mkdir -p ${directory}/bin ${directory}/wrapper "${pythonDirectory}" ${directory}/archive/google-cloud-sdk/bin`,
      `for name in ${commands}; do found="$(command -v "$name")" && ln -s "$found" ${directory}/bin/"$name" || exit 1; done`,
      `printf '%s\\n' '#!/bin/sh' '${pythonPrelude}' "exec \\"$real_python\\" \\"\\$@\\"" > "${python}"`,
      `printf '%s\\n' '#!/bin/sh' '${gcloudPrelude}' 'printf "python:%s" "$CLOUDSDK_PYTHON"' > ${directory}/archive/google-cloud-sdk/bin/gcloud`,
      `chmod 0755 "${python}" ${directory}/archive/google-cloud-sdk/bin/gcloud`,
      `tar -czf ${directory}/gcloud.tar.gz -C ${directory}/archive google-cloud-sdk`,
      `printf '%s\\n' '#!/bin/sh' 'while [ "$1" != -o ]; do shift; done' 'cat ${directory}/gcloud.tar.gz > "$2"' > ${directory}/bin/curl`,
      `chmod 0755 ${directory}/bin/curl`,
      `sha256sum ${directory}/gcloud.tar.gz | cut -d ' ' -f 1`,
    ].join("\n"),
  });
  expect(prepared.exitCode).toBe(0);
  const sha = prepared.stdout.trim();
  // The test archive stands in for the pinned one.
  const script = googleCloudCliWrapper()
    .replace(GOOGLE_CLOUD_CLI_ON_DEMAND_ARCHIVES.x86_64, sha)
    .replace(GOOGLE_CLOUD_CLI_ON_DEMAND_ARCHIVES.arm, sha);
  const wrapper = `${directory}/wrapper/gcloud`;
  await session.exec({ cmd: `cat > ${wrapper} <<'SH'\n${script}SH\nchmod 0700 ${wrapper}` });
  return async (prefix = ":") =>
    await session.exec({
      cmd: `export OPENGENI_GOOGLE_CLOUD_CLI_CACHE=${directory}/cache CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE=/dev/null; unset CLOUDSDK_PYTHON; ${prefix}; PATH="${directory}/wrapper:${pythonDirectory}:${directory}/bin"; gcloud version`,
    });
}
