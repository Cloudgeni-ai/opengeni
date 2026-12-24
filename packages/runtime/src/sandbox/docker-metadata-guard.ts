import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SandboxConfigError } from "./errors";

const execFileAsync = promisify(execFile);
const METADATA_HOST = "169.254.169.254";
const PROBE_TIMEOUT_MS = 20_000;

/**
 * Opens a TCP connection to the metadata service from inside the container and
 * prints whether it answered. A failed connection only counts as `blocked`
 * when the same command line shows, before and after, that it tells a refused
 * connection (loopback port 1, or whatever listens there) from its own
 * failure: a bash without /dev/tcp or a timeout with other options proves
 * nothing, and neither does a busybox nc, which fails without a word. The
 * timeout bounds a firewall that drops packets.
 */
const PROBE_SCRIPT = `LC_ALL=C; export LC_ALL
connect() { timeout 2 bash -c 'exec 3<>"/dev/tcp/$0/$1"' "$1" "$2" 2>&1 </dev/null; }
works() {
  said=$(connect 127.0.0.1 1) && return 0
  case "$said" in *"onnection refused"*) return 0 ;; esac
  return 1
}
if ! works; then echo no-tool
elif connect ${METADATA_HOST} 80 >/dev/null; then echo reachable
elif works; then echo blocked
else echo no-tool; fi`;

export type DockerExec = (args: string[]) => Promise<string>;

const dockerExec: DockerExec = async (args) =>
  (await execFileAsync("docker", args, { timeout: PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024 })).stdout;

/** Containers this process already saw blocked; their network does not change. */
const verified = new Set<string>();
const MAX_VERIFIED = 4_096;

/**
 * Refuses a Docker sandbox that can reach the host's instance metadata
 * service. Used while the deployment signs in as the host's managed identity:
 * code in such a sandbox could get that identity's tokens itself. The check
 * runs from inside the container, after every network is attached and before
 * any agent command, so it proves what the host's firewall really does.
 */
export async function assertDockerMetadataBlocked(
  containerId: string,
  networks: string[],
  run: DockerExec = dockerExec,
): Promise<void> {
  if (verified.has(containerId)) return;
  const answer = (await run(["exec", containerId, "/bin/sh", "-c", PROBE_SCRIPT])).trim();
  if (answer === "blocked") {
    if (verified.size >= MAX_VERIFIED) verified.clear();
    verified.add(containerId);
    return;
  }
  if (answer === "reachable") {
    throw new SandboxConfigError(
      "docker",
      `This sandbox can reach the host's instance metadata service (${METADATA_HOST}), so agent commands could get tokens for the managed identity this deployment signs in with. ` +
        `Block it on the host for each Docker network sandboxes join (${networks.join(", ")}), for example: ` +
        `iptables -I DOCKER-USER -i docker0 -d ${METADATA_HOST} -j REJECT. ` +
        "Or use a remote sandbox backend, or a sign-in other than managed_identity. See docs/azure-foundry.md, Keep sandboxes away from the identity.",
    );
  }
  throw new SandboxConfigError(
    "docker",
    `Could not check that this sandbox is kept from the host's instance metadata service (${METADATA_HOST}), which the managed identity this deployment signs in with requires. The sandbox image needs timeout and a bash with /dev/tcp.`,
  );
}

/** Removes a container that was refused before anything ran in it. */
export async function removeRefusedDockerContainer(containerId: string): Promise<void> {
  await dockerExec(["rm", "--force", containerId]).catch(() => undefined);
}
