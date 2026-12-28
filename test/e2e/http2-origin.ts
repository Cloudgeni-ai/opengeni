import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort } from "@opengeni/testing/compose";
import { runCommand, startProcess } from "@opengeni/testing/process";

const repoRoot = new URL("../..", import.meta.url).pathname;

export type Http2Origin = { url: string; stop: () => Promise<void> };

/**
 * Serves a built web app and its API from one HTTPS origin over HTTP/2, as in
 * production. Over plain HTTP/1.1 all tabs of a browser share six connections
 * to the API, and their open event streams leave few or none for other requests.
 * The certificate is self-signed: open pages with `ignoreHTTPSErrors`.
 */
export async function startHttp2Origin(input: {
  apiPort: number;
  webPort: number;
}): Promise<Http2Origin> {
  const port = await freePort();
  const url = `https://127.0.0.1:${port}`;
  const tlsDirectory = await mkdtemp(join(tmpdir(), "opengeni-http2-origin-"));
  const removeCertificate = () => rm(tlsDirectory, { recursive: true, force: true });
  try {
    const key = join(tlsDirectory, "key.pem");
    const cert = join(tlsDirectory, "cert.pem");
    const generated = await runCommand(
      [
        ...["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes"],
        ...["-keyout", key, "-out", cert, "-days", "1"],
        ...["-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1"],
      ],
      { cwd: repoRoot, timeoutMs: 10_000 },
    );
    if (generated.exitCode !== 0) throw new Error("Fixture TLS certificate generation failed");
    const proxy = await startProcess(
      [
        ...["node", "test/e2e/fixtures/http2-proxy.mjs"],
        ...[String(port), String(input.apiPort), String(input.webPort), key, cert],
      ],
      {
        cwd: repoRoot,
        ready: async () =>
          (await fetch(url, { tls: { rejectUnauthorized: false } }).catch(() => null))?.ok === true,
        timeoutMs: 10_000,
      },
    );
    return {
      url,
      stop: async () => {
        await proxy.stop();
        await removeCertificate();
      },
    };
  } catch (error) {
    await removeCertificate();
    throw error;
  }
}
