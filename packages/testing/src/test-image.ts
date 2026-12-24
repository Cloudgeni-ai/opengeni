/**
 * How tests and CI get a container image: use the local copy, else pull it.
 *
 * Docker Hub sometimes refuses one CI runner for minutes (its sign-in endpoint
 * answers with a browser challenge) while every other runner gets the image, so
 * asking it again does not help. An image pinned by digest has the same content
 * wherever it comes from, so it may also come from a public mirror of Docker
 * Hub. An image without a digest never does.
 *
 * Kept free of installed packages: compose-up.ts and workflow steps run it directly.
 */
import { dockerPullFailureSummary, emitAcquisitionDiagnostic } from "./acquisition-diagnostics";

const MIRROR = "mirror.gcr.io";
/** Waits before the second and the third round of pulls. */
const ROUND_WAITS_MS = [2_000, 18_000];
const REASON_LIMIT = 600;

type DockerResult = { exitCode: number; stdout: string; stderr: string };
type DockerRunner = (args: string[]) => Promise<DockerResult>;

export type TestImageOptions = {
  /** Try each registry once, without waiting or logging. */
  once?: boolean;
  docker?: DockerRunner;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
};

/** The same image on the mirror, or null unless it is a Docker Hub image pinned by digest. */
export function mirrorReference(image: string): string | null {
  const match = /^([a-z0-9][a-z0-9._/-]*)(?::[\w.-]+)?@(sha256:[0-9a-f]{64})$/.exec(image);
  if (!match) return null;
  const [, repository, digest] = match as unknown as [string, string, string];
  const [first, ...rest] = repository.split("/") as [string, ...string[]];
  if (rest.length === 0) return `${MIRROR}/library/${first}@${digest}`;
  // A first part with a dot (or "localhost") names another registry.
  if (first.includes(".") || first === "localhost") return null;
  return `${MIRROR}/${repository}@${digest}`;
}

/** Docker's own words, with a whole web page inside them reduced to its title. */
export function dockerFailureReason(output: string): string {
  const page = output.search(/<!doctype html|<html/i);
  const words = page === -1 ? output : output.slice(0, page);
  const title = page === -1 ? undefined : /<title>([^<]*)<\/title>/i.exec(output)?.[1];
  const reason = `${words.trim()}${page === -1 ? "" : ` [a web page${title ? ` titled "${title}"` : ""}]`}`;
  return reason.length > REASON_LIMIT ? `${reason.slice(0, REASON_LIMIT)}…` : reason;
}

/** Which local reference names the image, whichever registry it came from. */
export async function localTestImage(
  image: string,
  docker: DockerRunner = runDocker,
): Promise<{ reference: string; imageId: string } | { failure: string }> {
  const mirrored = mirrorReference(image);
  let failure = "";
  for (const reference of mirrored ? [image, mirrored] : [image]) {
    const result = await docker(["image", "inspect", "--format", "{{.Id}}", reference]);
    const imageId = result.stdout.trim();
    if (result.exitCode === 0 && /^sha256:[0-9a-f]{64}$/.test(imageId)) {
      return { reference, imageId };
    }
    failure ||=
      result.exitCode === 0
        ? `docker image inspect returned invalid ID ${JSON.stringify(imageId)}`
        : result.stderr.trim() || `docker image inspect exited ${result.exitCode}`;
  }
  return { failure };
}

/** Pull the image and return the reference to run it by; throws with Docker's reasons. */
export async function pullTestImage(
  image: string,
  {
    once = false,
    docker = runDocker,
    sleep = Bun.sleep,
    log = console.error,
  }: TestImageOptions = {},
): Promise<string> {
  const mirrored = mirrorReference(image);
  const references = mirrored ? [image, mirrored] : [image];
  const waits = once ? [] : ROUND_WAITS_MS;
  for (let round = 0; ; round += 1) {
    const failures: string[] = [];
    let mayPass = false;
    for (const reference of references) {
      const result = await docker(["pull", reference]);
      if (result.exitCode === 0) return reference;
      const output = result.stderr.trim() || `docker pull exited ${result.exitCode}`;
      const reason = `${reference}: ${dockerFailureReason(output)}`;
      failures.push(reason);
      mayPass ||= mayPassLater(output);
      if (!once) {
        log(`could not pull ${reason}`);
        emitAcquisitionDiagnostic(dockerPullFailureSummary(output));
      }
    }
    const wait = waits[round];
    if (wait === undefined || !mayPass) {
      throw new Error(`failed to pull required image ${failures.join("; ")}`);
    }
    log(`pulling ${image} again in ${wait / 1000} s`);
    await sleep(wait);
  }
}

/** The reference to run a test image by, pulling it only when it is not here yet. */
export async function ensureTestImage(
  image: string,
  options: TestImageOptions = {},
): Promise<string> {
  const local = await localTestImage(image, options.docker);
  return "reference" in local ? local.reference : await pullTestImage(image, options);
}

function mayPassLater(message: string): boolean {
  return /<html|client\.timeout exceeded|tls handshake timeout|connection reset by peer|connection refused|i\/o timeout|temporary failure|unexpected eof|context deadline exceeded|connection timed out|network is unreachable|no such host|bad gateway|gateway timeout|internal server error|service unavailable|too ?many ?requests/i.test(
    message,
  );
}

async function runDocker(args: string[]): Promise<DockerResult> {
  try {
    const child = Bun.spawn(["docker", ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { exitCode, stdout, stderr };
  } catch (error) {
    return { exitCode: 127, stdout: "", stderr: String(error) };
  }
}

if (import.meta.main) {
  const [image, ...extra] = Bun.argv.slice(2);
  if (!image || extra.length > 0) {
    console.error("usage: test-image.ts <image>; prints the reference to run it by");
    process.exit(64);
  }
  try {
    console.log(await ensureTestImage(image));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
