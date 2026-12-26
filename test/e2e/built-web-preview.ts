import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort } from "@opengeni/testing/compose";
import { runCommand, startProcess } from "@opengeni/testing/process";

const repoRoot = new URL("../..", import.meta.url).pathname;
const webRoot = `${repoRoot}/apps/web`;

/** How long building a preview and starting its server may take. */
export const BUILT_WEB_PREVIEW_TIMEOUT_MS = 150_000;

export type BuiltWebPreview = { url: string; stop: () => Promise<void> };

/**
 * Builds one of the web app's preview pages and serves the result. Against the
 * dev server a page loads thousands of modules, the first time while the server
 * still transforms them, which takes longer than a test waits on a busy runner.
 * It is a development build unless asked otherwise, so React's warnings still
 * reach the console.
 */
export async function startBuiltWebPreview(input: {
  /** Vite config under apps/web; its `build.rolldownOptions.input` names the page. */
  config: string;
  /** The page's path under apps/web. */
  page: string;
  /**
   * "production" is what people get. A click that renders a long list again
   * takes about a quarter of the time there, which counts in a test with many.
   */
  mode?: "development" | "production";
  /** Off so a failure names real code. The whole app only passes its own bundle checks minified. */
  minify?: boolean;
  port?: number;
  /** Settings the build bakes in, such as `VITE_API_BASE_URL`. */
  env?: Record<string, string>;
}): Promise<BuiltWebPreview> {
  return startBuiltPages({ ...input, cwd: webRoot, root: "." });
}

/**
 * Builds and serves every page of the React package's demo, for the same reason
 * and with the same warnings. `url` has no trailing slash.
 */
export async function startBuiltReactDemo(): Promise<BuiltWebPreview> {
  const demo = await startBuiltPages({
    cwd: `${repoRoot}/packages/react`,
    root: "demo",
    page: "",
  });
  return { ...demo, url: demo.url.replace(/\/$/, "") };
}

async function startBuiltPages(input: {
  cwd: string;
  root: string;
  config?: string;
  page: string;
  mode?: "development" | "production";
  minify?: boolean;
  port?: number;
  env?: Record<string, string>;
}): Promise<BuiltWebPreview> {
  const mode = input.mode ?? "development";
  const port = input.port ?? (await freePort());
  const url = `http://127.0.0.1:${port}/${input.page}`;
  const outDir = await mkdtemp(join(tmpdir(), "opengeni-web-preview-"));
  const removeBuild = () => rm(outDir, { recursive: true, force: true });
  const vite = (command: "build" | "preview", ...args: string[]) => [
    ...["bun", "run", "vite", command, input.root, "--outDir", outDir],
    ...(input.config ? ["--config", input.config] : []),
    ...args,
  ];
  try {
    const build = await runCommand(
      vite(
        "build",
        ...["--mode", mode, "--emptyOutDir"],
        ...(input.minify ? [] : ["--minify", "false"]),
      ),
      { cwd: input.cwd, env: { ...input.env, NODE_ENV: mode }, timeoutMs: 90_000 },
    );
    if (build.exitCode !== 0) {
      throw new Error(
        `Building ${input.page || input.config || input.root} failed:\n${build.stdout}\n${build.stderr}`,
      );
    }
    const server = await startProcess(
      vite("preview", "--host", "127.0.0.1", "--port", String(port), "--strictPort"),
      {
        cwd: input.cwd,
        ready: async () => (await fetch(url).catch(() => null))?.ok === true,
        timeoutMs: 45_000,
      },
    );
    return {
      url,
      stop: async () => {
        await server.stop();
        await removeBuild();
      },
    };
  } catch (error) {
    await removeBuild();
    throw error;
  }
}

/**
 * Builds and serves the whole web app as people get it, for tests that run the
 * API at `apiBaseUrl` or answer its requests there themselves.
 */
export async function startBuiltWebApp(input: {
  apiBaseUrl: string;
  port?: number;
}): Promise<BuiltWebPreview> {
  // The app's build packs the browser extension's archive.
  const extension = await runCommand(["bun", "run", "build"], {
    cwd: `${webRoot}/../browser-extension`,
    timeoutMs: 60_000,
  });
  if (extension.exitCode !== 0) {
    throw new Error(`Building the browser extension failed:\n${extension.stderr}`);
  }
  const app = await startBuiltWebPreview({
    config: "vite.config.ts",
    mode: "production",
    minify: true,
    page: "",
    port: input.port,
    env: { VITE_API_BASE_URL: input.apiBaseUrl },
  });
  return { ...app, url: app.url.replace(/\/$/, "") };
}
