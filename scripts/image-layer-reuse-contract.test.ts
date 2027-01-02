import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { YAML } from "bun";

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
  expect(worker.indexOf("COPY --link --from=worker-speaker-models /out-models/ /")).toBeGreaterThan(
    0,
  );
  expect(worker.indexOf("COPY --link --from=worker-speaker-models /out-models/ /")).toBeLessThan(
    worker.indexOf("ARG OPENGENI_SERVER_VERSION"),
  );
  // The baked agents travel in a layer of their own, so a bake reused for
  // unchanged agent inputs (scripts/bake-agent.sh) is the same blob.
  const api = stage(dockerfile, "api");
  const agents = "COPY --link --from=api-build --chown=1000:1000 /app/.release/agent-bake/ /app/\n";
  expect(api.indexOf(agents)).toBeGreaterThan(api.indexOf("/app/.release/server-runtime/api/"));
  expect(api.indexOf(agents)).toBeLessThan(api.indexOf("ARG OPENGENI_SERVER_VERSION"));
  const assembly = await read("scripts/assemble-server-runtime.ts");
  expect(assembly).toContain("await separateBakedAgents(root, destination);");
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
  expect(stage(server, "speaker-models")).toContain("find /out-models -exec touch -h -d @0 {} +");
  expect(stage(server, "speaker-models")).toContain("chown -R 0:0 /out-models");
  expect(stage(server, "speaker-models-cache")).toContain(
    "find /out-models -exec touch -h -d @0 {} +",
  );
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

function runs(body: string): string[] {
  return body.match(/^RUN\b(?:[^\n]*\\\n)*[^\n]*/gmu) ?? [];
}

// A build that re-runs apt (every uncached release build, and a build whose
// package plan changed) gives the same system-package layer bytes for the
// same package versions, so nodes do not pull hundreds of MB again per release.
test("server image system packages are byte-reproducible layers", async () => {
  const dockerfile = await read("docker/opengeni.Dockerfile");
  expect(stage(dockerfile, "system-layer-normalizer")).toContain(
    "COPY docker/normalize-system-layer.sh /normalize-system-layer.sh\n",
  );
  for (const name of ["worker", "api", "artifact-materializer"]) {
    const body = stage(dockerfile, name);
    const installs = runs(body).filter((run) => run.includes("apt-get install"));
    expect(installs, name).toHaveLength(1);
    const install = installs[0]!;
    // The start time is taken before the RUN changes anything, and the
    // normalization is its last command. The image's package plan keys the
    // step's cache.
    expect(install, name).toStartWith(
      "RUN --mount=type=bind,from=system-layer-normalizer,target=/mnt \\\n" +
        `  --mount=type=bind,from=server-package-plans,source=/out/${name},target=/run/opengeni-package-plan \\\n` +
        '  started="$(date +%s)" \\\n',
    );
    expect(install, name).toEndWith('&& sh /mnt/normalize-system-layer.sh "$started"');
    // No other RUN before the version adds a layer of its own.
    const version = body.indexOf("ARG OPENGENI_SERVER_VERSION\n");
    expect(runs(body.slice(0, version)), name).toEqual([install]);
  }
  const normalize = await read("docker/normalize-system-layer.sh");
  expect(normalize).toContain(
    'find /var/log -xdev -type f -newermt "$since" -exec truncate -s 0 {} +',
  );
  expect(normalize).toContain("rm -f /var/cache/ldconfig/aux-cache");
  expect(normalize).toContain('-o -newermt "$since" -exec touch -h -d @0 {} +');
  // Font caches record their directories' time stamps: rebuilt after the
  // stamps change, so fontconfig still finds them current.
  expect(normalize.indexOf("fc-cache -f")).toBeGreaterThan(normalize.indexOf('\nstamp "$@"\n'));
});

// The same bytes under two names cost the image twice, and LibreOffice's
// gallery and presentation templates are read only by its editor.
test("server image system packages hold no known duplicate or unread files", async () => {
  const normalize = await read("docker/normalize-system-layer.sh");
  expect(normalize).toContain("for program in git git-shell scalar; do");
  expect(normalize).toContain('ln -f "/usr/bin/$program" "/usr/lib/git-core/$program"');
  // Linking changes directory time stamps, so it comes before they are fixed.
  expect(normalize.indexOf("ln -f")).toBeLessThan(normalize.indexOf('\nstamp "$@"\n'));

  const worker = stage(await read("docker/opengeni.Dockerfile"), "worker");
  expect(worker).toContain(
    "\\( -name eng.traineddata -o -name nor.traineddata \\) -exec ln -t /opt/opengeni/tessdata {} +",
  );
  const install = runs(worker).find((run) => run.includes("apt-get install"))!;
  for (const path of ["gallery", "template/common/presnt"]) {
    const exclude = `path-exclude=/usr/lib/libreoffice/share/${path}/*`;
    expect(install).toContain(exclude);
    expect(install.indexOf(exclude)).toBeLessThan(install.indexOf("apt-get install"));
  }
});

// The installed npm packages change only with the lockfile; the rest of the
// runtime (bundles, workspace packages) changes with every commit.
test("API and worker images carry their npm packages in their own reproducible layer", async () => {
  const dockerfile = await read("docker/opengeni.Dockerfile");
  for (const role of ["worker", "api"]) {
    expect(stage(dockerfile, `${role}-build`), role).toContain(
      `RUN sh docker/split-runtime-packages.sh /app/.release/server-runtime/${role} /out/runtime-packages\n`,
    );
    const body = stage(dockerfile, role);
    const packages = body.indexOf(`COPY --link --from=${role}-build /out/runtime-packages/ /\n`);
    expect(packages, role).toBeGreaterThan(0);
    expect(packages, role).toBeLessThan(
      body.indexOf(
        `COPY --from=${role}-build --chown=bun:bun /app/.release/server-runtime/${role}/ /app/`,
      ),
    );
  }
  const split = await read("docker/split-runtime-packages.sh");
  expect(split).toContain('install -d -o root -g root -m 0755 "$out/app"');
  expect(split).toContain('install -d -o bun -g bun -m 0755 "$out/app/node_modules"');
  expect(split).toContain('mv "$runtime/node_modules/.bun" "$out/app/node_modules/.bun"');
  expect(split).toContain('chown -R -h bun:bun "$out/app/node_modules/.bun"');
  expect(split).toContain('find "$out" -exec touch -h -d @0 {} +');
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
  // Node headers are fetched by node-gyp on demand, never shipped.
  expect(desktop).not.toMatch(/COPY --from=node-target \/usr\/local\/include/u);
  expect(desktop).not.toContain("libVkLayer");
});

// The worker image ships without the Temporal workflow compiler; its build
// smoke loads the workflow VMs and proves the compiler stays out.
test("the worker image smoke proves the workflow compiler is absent and the VMs load", async () => {
  const worker = stage(await read("docker/opengeni.Dockerfile"), "worker");
  for (const module of ["reusable-vm", "threaded-vm", "vm", "bun", "patch-activation-callback"]) {
    expect(worker).toContain(`'${module}'`);
  }
  for (const module of [
    "webpack",
    "@swc/core",
    "swc-loader",
    "terser",
    "source-map-loader",
    "memfs",
    "unionfs",
  ]) {
    expect(worker).toContain(`'${module}'`);
  }
  expect(worker).toContain("workflow compiler dependency shipped");
});

// The floating buildx-stable-1 builder can change BuildKit between two
// uncached release builds, and with it the bytes of the reused --link layers.
// Every builder runs the same BuildKit, pinned by digest. Dependabot does not
// bump this string: to take a BuildKit release, change it here and in every
// workflow's setup-buildx `driver-opts` together, with the new index digest
// (`docker buildx imagetools inspect moby/buildkit:<version>`).
const BUILDKIT_IMAGE =
  "moby/buildkit:v0.35.1@sha256:baf6138eb8c37644800c7c913fba051e840ebb9ba13eaf92d92ef9a1712d0b4c";

type WorkflowStep = { uses?: string; with?: Record<string, unknown> };
type Workflow = { jobs?: Record<string, { steps?: WorkflowStep[] }> };

test("every workflow builder runs the pinned BuildKit", async () => {
  const files = (await readdir(resolve(root, ".github/workflows"))).filter((file) =>
    /\.ya?ml$/.test(file),
  );
  const builders: string[] = [];
  for (const file of files) {
    const workflow = YAML.parse(await read(`.github/workflows/${file}`)) as Workflow;
    for (const [job, { steps = [] }] of Object.entries(workflow.jobs ?? {})) {
      for (const step of steps) {
        if (!step.uses?.startsWith("docker/setup-buildx-action@")) continue;
        builders.push(`${file}#${job}`);
        expect(step.with?.["driver-opts"], `${file}#${job}`).toBe(`image=${BUILDKIT_IMAGE}`);
      }
    }
  }
  // Every image build in CI and the release workflows sets up a builder here.
  for (const builder of [
    "ci.yml#worker-image",
    "ci.yml#sandbox-image",
    "ci.yml#desktop-image",
    "release-candidate.yml#candidate",
    "release.yml#images",
  ]) {
    expect(builders).toContain(builder);
  }
});
