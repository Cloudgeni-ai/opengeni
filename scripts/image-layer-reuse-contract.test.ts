import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const read = (path: string) => readFile(resolve(root, path), "utf8");

function stage(source: string, name: string): string {
  const match = new RegExp(`^FROM .+ AS ${name}$`, "m").exec(source);
  if (!match) throw new Error(`missing Docker stage ${name}`);
  const rest = source.slice(match.index + match[0].length);
  const next = rest.search(/^FROM /m);
  return match[0] + (next < 0 ? rest : rest.slice(0, next));
}

// A release changes OPENGENI_SERVER_VERSION. Set earlier, it changes the
// cache key of every later step, so the system packages and speaker models
// were rebuilt and pulled again on every commit.
test("server images set the per-release version only after their heavy, stable layers", async () => {
  const dockerfile = await read("docker/opengeni.Dockerfile");
  for (const name of [
    "worker",
    "api",
    "artifact-materializer",
    "artifact-outbox-dispatcher",
    "web",
  ]) {
    const body = stage(dockerfile, name);
    const version = body.indexOf("ARG OPENGENI_SERVER_VERSION\n");
    expect(version, name).toBeGreaterThan(0);
    // Every published server image still carries the per-commit version in
    // its environment (/healthz, OTEL service.version), set from the arg.
    expect(body.slice(version), name).toMatch(
      /^ARG OPENGENI_SERVER_VERSION\nENV (?:[^\n]* )?OPENGENI_SERVER_VERSION=\$OPENGENI_SERVER_VERSION[ \\\n]/,
    );
    // Nothing before the arg reads it.
    expect(body.indexOf("$OPENGENI_SERVER_VERSION"), name).toBeGreaterThan(version);
    if (body.includes("apt-get install")) {
      expect(body.lastIndexOf("apt-get install"), name).toBeLessThan(version);
    }
  }
  const worker = stage(dockerfile, "worker");
  expect(worker.indexOf("COPY --link --from=speakers-build /out-models/ /")).toBeGreaterThan(0);
  expect(worker.indexOf("COPY --link --from=speakers-build /out-models/ /")).toBeLessThan(
    worker.indexOf("ARG OPENGENI_SERVER_VERSION"),
  );
  // Every builder's dependency install is reused across versions too.
  const source = stage(dockerfile, "source-base");
  expect(source.indexOf("bun install --frozen-lockfile")).toBeGreaterThan(0);
  expect(source.indexOf("bun install --frozen-lockfile")).toBeLessThan(
    source.indexOf("ARG OPENGENI_SERVER_VERSION"),
  );
});

// Release builds run without a cache. Layers whose bytes are the same in
// every build (fixed owner, modes and modification times, copied with --link
// so no parent directory changes) keep one blob across images and releases.
test("Bun, the speaker models and Lightpanda are byte-reproducible --link layers", async () => {
  const server = await read("docker/opengeni.Dockerfile");
  expect(stage(server, "server-runtime-base")).toContain("COPY --link --from=bun-layer /out/ /\n");
  expect(stage(server, "bun-layer")).toContain("chown -R 0:0 /out");
  expect(stage(server, "bun-layer")).toContain("find /out -exec touch -h -d @0 {} +");
  expect(stage(server, "speakers-build")).toContain("find /out-models -exec touch -h -d @0 {} +");
  expect(stage(server, "speakers-build")).toContain("chown -R 0:0 /out-models");
  for (const path of ["docker/sandbox.Dockerfile", "docker/desktop.Dockerfile"]) {
    const dockerfile = await read(path);
    const lightpanda = stage(dockerfile, "lightpanda");
    expect(lightpanda, path).toStartWith(
      "FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION} AS lightpanda",
    );
    expect(lightpanda, path).toContain("find /out -exec touch -h -d @0 {} +");
    expect(lightpanda, path).toContain("chown -R 0:0 /out;");
    expect(lightpanda, path).toContain(
      'install -D -m 0755 "/lightpanda-assets/${lightpanda_native}" /out/usr/local/lib/opengeni/lightpanda;',
    );
    expect(dockerfile, path).toContain("COPY --link --from=lightpanda /out/ /\n");
    // A later chmod would copy the 44 MB binary up into another layer.
    expect(dockerfile, path).not.toMatch(/chmod [^;]*\/usr\/local\/lib\/opengeni\/lightpanda/);
    // The controller build no longer carries Lightpanda, so a controller
    // change cannot change the Lightpanda layer.
    expect(stage(dockerfile, "browserd-build"), path).not.toContain("lightpanda-assets");
    expect(dockerfile, path).not.toContain("COPY --from=browserd-build /out/lightpanda");
    // Every installed Lightpanda file is still checked against its pin.
    expect(dockerfile, path).toContain(
      "sha256sum -c /usr/local/share/opengeni/browserd-SHA256SUMS",
    );
  }
});

test("the headless sandbox leaves out only never-loaded files and keeps software WebGL", async () => {
  const sandbox = await read("docker/sandbox.Dockerfile");
  expect(sandbox).toContain("path-exclude=/usr/lib/chromium/libVkLayer_khronos_validation.so*");
  expect(sandbox).toContain("test -f /usr/lib/chromium/libvk_swiftshader.so;");
  expect(sandbox).toContain("rm /etc/dpkg/dpkg.cfg.d/opengeni-no-vulkan-validation;");
  // Headed Chromium on Xvfb renders WebGL through Mesa's llvmpipe; Mesa stays.
  expect(sandbox).not.toContain("libgallium");
  expect(sandbox).toContain("find /opt/az -name 'libpython*.a' -delete;");
  const desktop = await read("docker/desktop.Dockerfile");
  expect(desktop).toContain("path-exclude=/usr/include/node/*");
  expect(desktop).toContain("rm /etc/dpkg/dpkg.cfg.d/opengeni-no-node-headers;");
  expect(desktop).not.toContain("libVkLayer");
});

// The worker image ships without the Temporal workflow compiler; its build
// smoke loads the workflow VMs and proves the compiler stays out.
test("the worker image smoke proves the workflow compiler is absent and the VMs load", async () => {
  const worker = stage(await read("docker/opengeni.Dockerfile"), "worker");
  for (const module of ["reusable-vm", "threaded-vm", "vm", "bun", "patch-activation-callback"]) {
    expect(worker).toContain(`'${module}'`);
  }
  for (const module of ["webpack", "@swc/core", "terser", "memfs", "unionfs"]) {
    expect(worker).toContain(`'${module}'`);
  }
  expect(worker).toContain("workflow compiler dependency shipped");
});
