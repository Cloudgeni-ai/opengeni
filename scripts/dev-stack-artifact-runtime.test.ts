import { describe, expect, test } from "bun:test";

const scriptPath = new URL("./dev-stack.sh", import.meta.url);
const envExamplePath = new URL("../.env.example", import.meta.url);
const relaySupervisorPath = new URL("./run-development-relay.sh", import.meta.url);
const sandboxImagePreparationPath = new URL(
  "./prepare-development-sandbox-image.ts",
  import.meta.url,
);

describe("local artifact runtime stack contract", () => {
  test("script is valid shell and uses the strict current-host runtime producer", async () => {
    const syntax = Bun.spawn(["bash", "-n", scriptPath.pathname], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [status, stderr] = await Promise.all([syntax.exited, new Response(syntax.stderr).text()]);
    expect(stderr).toBe("");
    expect(status).toBe(0);

    const source = await Bun.file(scriptPath).text();
    expect(source).toContain("bun install --frozen-lockfile");
    expect(source).toContain("bun scripts/prepare-development-artifact-runtime.ts");
    expect(source).toContain("unset OPENGENI_ARTIFACT_RUNTIME_MANIFEST");
    expect(source).toContain("OPENGENI_ARTIFACT_DEVELOPMENT_RUNTIME_MANIFEST");
    expect(source).toContain("OPENGENI_ARTIFACT_MATERIALIZER_EXECUTABLE");
    expect(source).not.toMatch(/export OPENGENI_ARTIFACT_RUNTIME_MANIFEST=/u);
    expect(source).toContain('! (echo >"/dev/tcp/127.0.0.1/$1")');
    expect(source).not.toContain('lsof -nP -iTCP:"$1"');
  });

  test("starts both dedicated artifact roles with isolated ports and credentials", async () => {
    const source = await Bun.file(scriptPath).text();
    expect(source).toContain("choose_port OPENGENI_ARTIFACT_MATERIALIZER_HTTP_PORT 9465");
    expect(source).toContain("choose_port OPENGENI_ARTIFACT_OUTBOX_HTTP_PORT 9466");
    expect(source).toContain(
      "OPENGENI_ARTIFACT_MATERIALIZER_DATABASE_USER=opengeni_artifact_materializer",
    );
    expect(source).toContain(
      "OPENGENI_ARTIFACT_OUTBOX_DATABASE_USER=opengeni_artifact_outbox_dispatcher",
    );
    expect(source).toContain('randomBytes(24).toString("base64url")');
    expect(source).toContain("OPENGENI_ARTIFACT_MATERIALIZER_DATABASE_URL");
    expect(source).toContain("OPENGENI_ARTIFACT_OUTBOX_DATABASE_URL");
    expect(source).toContain("bun run start:artifact-materializer");
    expect(source).toContain("bun run start:artifact-outbox");

    const provision = source.indexOf("bun run provision-roles");
    const clearMaterializerPassword = source.indexOf(
      "unset OPENGENI_ARTIFACT_MATERIALIZER_DATABASE_PASSWORD",
    );
    const clearOutboxPassword = source.indexOf("unset OPENGENI_ARTIFACT_OUTBOX_DATABASE_PASSWORD");
    expect(clearMaterializerPassword).toBeGreaterThan(provision);
    expect(clearOutboxPassword).toBeGreaterThan(provision);
    expect(source.indexOf("bun run start:artifact-materializer")).toBeGreaterThan(provision);
    expect(source.indexOf("bun run start:artifact-outbox")).toBeGreaterThan(provision);
    expect(source.indexOf("bun run start:artifact-materializer")).toBeGreaterThan(
      clearMaterializerPassword,
    );
    expect(source.indexOf("bun run start:artifact-outbox")).toBeGreaterThan(clearOutboxPassword);
  });

  test("derives the local forced-RLS app-role password from its loopback DSN", async () => {
    const source = await Bun.file(scriptPath).text();
    expect(source).toContain('if [ -z "${OPENGENI_APP_DATABASE_PASSWORD:-}" ]');
    expect(source).toContain('OPENGENI_LOCAL_DATABASE_URL="$OPENGENI_DATABASE_URL"');
    expect(source).toContain(
      "Automatic local app-role password derivation requires a loopback database URL",
    );
    expect(source).toContain("export OPENGENI_APP_DATABASE_PASSWORD");
  });

  test("bridges standard local Modal credentials without persisting them", async () => {
    const source = await Bun.file(scriptPath).text();
    expect(source).toContain('[ "${OPENGENI_SANDBOX_BACKEND:-docker}" = "modal" ]');
    expect(source).toContain(
      "Bun.TOML.parse(await Bun.file(`${Bun.env.HOME}/.modal.toml`).text())",
    );
    expect(source).toContain("Bun.env.MODAL_PROFILE?.trim()");
    expect(source).toContain("export OPENGENI_MODAL_TOKEN_ID OPENGENI_MODAL_TOKEN_SECRET");
    expect(source).not.toContain("printf 'OPENGENI_MODAL_TOKEN_ID=%s");
    expect(source).not.toContain("printf 'OPENGENI_MODAL_TOKEN_SECRET=%s");
    expect(source).toContain('register_process "$!" "Modal sandbox edge"');
    expect(source).toContain('register_process "$!" "Modal sandbox tunnel"');
  });

  test("isolates Modal sandbox ownership between local worktrees", async () => {
    const source = await Bun.file(scriptPath).text();

    expect(source).toContain('[ "${OPENGENI_PIN_MODAL_APP_NAME:-0}" != "1" ]');
    expect(source).toContain('OPENGENI_MODAL_APP_NAME="opengeni-${COMPOSE_PROJECT_NAME}"');
    expect(source).toContain("export OPENGENI_MODAL_APP_NAME");
    expect(source).toContain(
      "printf 'OPENGENI_MODAL_APP_NAME=%s\\n' \"${OPENGENI_MODAL_APP_NAME:-opengeni-sandbox}\"",
    );
  });

  test("keeps Connected Machines opt-in with self-initializing configuration", async () => {
    const [source, envExample] = await Promise.all([
      Bun.file(scriptPath).text(),
      Bun.file(envExamplePath).text(),
    ]);

    expect(envExample).toContain("OPENGENI_SANDBOX_SELFHOSTED_ENABLED=false");
    expect(source).toContain('if [ -z "${OPENGENI_SANDBOX_SELFHOSTED_ENABLED:-}" ]; then');
    expect(source).toContain("OPENGENI_SANDBOX_SELFHOSTED_ENABLED=false");
    expect(source).toContain("OPENGENI_ENROLLMENT_SIGNING_SECRET");
    expect(source).toContain("OPENGENI_STREAM_TOKEN_SECRET");
    expect(source).toContain("OPENGENI_SELFHOSTED_NATS_URL");
    expect(source).toContain("OPENGENI_SELFHOSTED_RELAY_URL");
    expect(source).toContain("OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED");
    expect(source).toContain("OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD");
    expect(source).toContain("OPENGENI_NATS_API_PASSWORD");
    expect(source).toContain("OPENGENI_NATS_WORKER_PASSWORD");
    expect(source).toContain("OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY");
    expect(source).toContain("bun scripts/prepare-development-nats-config.ts");
    expect(source).toContain("OPENGENI_NATS_CONFIG_FILE");
    expect(source).toContain("bash scripts/run-development-relay.sh");
  });

  test("makes local integrations self-initializing with stable OAuth state", async () => {
    const [source, envExample] = await Promise.all([
      Bun.file(scriptPath).text(),
      Bun.file(envExamplePath).text(),
    ]);

    expect(envExample).toContain("OPENGENI_INTEGRATIONS_ENABLED=true");
    expect(envExample).toContain("# OPENGENI_INTEGRATIONS_STATE_SECRET=");
    expect(source).toContain('if [ -z "${OPENGENI_INTEGRATIONS_ENABLED:-}" ]; then');
    expect(source).toContain("OPENGENI_INTEGRATIONS_ENABLED=true");
    expect(source).toContain('[ "$OPENGENI_INTEGRATIONS_ENABLED" = "true" ]');
    expect(source).toContain('if [ "$OPENGENI_INTEGRATIONS_ENABLED" = "true" ] &&');
    expect(source).toContain('[ -z "${OPENGENI_INTEGRATIONS_STATE_SECRET:-}" ]');
    expect(source).toContain("OPENGENI_INTEGRATIONS_STATE_SECRET=");
    expect(source).toContain('randomBytes(32).toString("base64url")');
    expect(source).toContain("Generated and persisted a local integration state secret in .env.");
  });

  test("finishes an opted-in relay build before application startup and readiness", async () => {
    const source = await Bun.file(scriptPath).text();
    const build = source.indexOf("cargo build --locked -p opengeni-relay");
    expect(build).toBeGreaterThan(0);
    expect(source.slice(0, build)).toMatch(/if \[ "\$start_local_relay" = "1" \]; then[^]*$/);
    expect(build).toBeLessThan(source.indexOf("(cd apps/api && bun run dev)"));
    expect(build).toBeLessThan(source.indexOf("if ! wait_for_stack_readiness; then"));
  });

  test("persists NATS auth-callout defaults for independently restarted components", async () => {
    const source = await Bun.file(scriptPath).text();

    for (const setting of [
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED",
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY",
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_NAME",
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_USER",
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD",
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED",
      "OPENGENI_NATS_API_USER",
      "OPENGENI_NATS_API_PASSWORD",
      "OPENGENI_NATS_WORKER_USER",
      "OPENGENI_NATS_WORKER_PASSWORD",
      "OPENGENI_NATS_ARTIFACT_OUTBOX_USER",
      "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD",
      "OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY",
      "OPENGENI_SELFHOSTED_CONTROL_SIGNATURES_ENFORCED",
    ]) {
      expect(source).toContain(`printf '${setting}=%s\\n'`);
    }
  });

  test("probes local ports without walking unhealthy mounted filesystems", async () => {
    const source = await Bun.file(scriptPath).text();
    const netcatCapabilityCheck = source.indexOf("nc_help=");
    const netcatProbe = source.indexOf("nc -z -w 1 127.0.0.1");
    const lsofFallback = source.indexOf("lsof -nP -iTCP");

    expect(netcatCapabilityCheck).toBeGreaterThan(-1);
    expect(netcatProbe).toBeGreaterThan(netcatCapabilityCheck);
    expect(netcatProbe).toBeGreaterThan(-1);
    expect(source).toContain('! (echo >"/dev/tcp/127.0.0.1/$1")');
    expect(lsofFallback).toBe(-1);
  });

  test("can advertise a remote-reachable development relay while binding it locally", async () => {
    const source = await Bun.file(scriptPath).text();

    expect(source).toContain('if [ -n "${OPENGENI_RELAY_BIND:-}" ]; then');
    expect(source).toContain('explicit_relay_port="$(relay_bind_available');
    expect(source).toContain('port_claimed "$explicit_relay_port"');
    expect(source).toContain("OPENGENI_RELAY_BIND must be host:port");
    expect(source).toContain("start_local_relay=1");
    expect(source).toContain("export OPENGENI_RELAY_BIND OPENGENI_RELAY_TOKEN_SECRET");
  });

  test("reuses generated ports without restoring stale derived runtime settings", async () => {
    const source = await Bun.file(scriptPath).text();

    expect(source).not.toContain(". ./.env.runtime");
    expect(source).toContain("for runtime_port_var in");
    expect(source).toContain("OPENGENI_RELAY_HOST_PORT");
    expect(source).toContain('sed -n "s/^${runtime_port_var}=//p" .env.runtime');
  });

  test("enables interactive Browser and Computer surfaces locally by default", async () => {
    const source = await Bun.file(scriptPath).text();

    for (const setting of [
      "OPENGENI_SANDBOX_DESKTOP_ENABLED",
      "OPENGENI_SANDBOX_DESKTOP_INTERACTIVE",
    ]) {
      expect(source).toContain(`if [ -z "\${${setting}:-}" ]; then`);
      expect(source).toContain(`${setting}=true`);
      expect(source).toContain(`export ${setting}`);
    }
  });

  test("uses durable lazy sandbox ownership locally by default", async () => {
    const source = await Bun.file(scriptPath).text();

    for (const setting of [
      "OPENGENI_SANDBOX_OWNERSHIP_ENABLED",
      "OPENGENI_SANDBOX_LAZY_PROVISION",
    ]) {
      expect(source).toContain(`if [ -z "\${${setting}:-}" ]; then`);
      expect(source).toContain(`${setting}=true`);
      expect(source).toContain(`export ${setting}`);
      expect(source).toContain(`printf '${setting}=%s\\n'`);
    }
  });

  test("supervises the local relay and terminates its current child cleanly", async () => {
    const syntax = Bun.spawn(["bash", "-n", relaySupervisorPath.pathname], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [status, stderr, source] = await Promise.all([
      syntax.exited,
      new Response(syntax.stderr).text(),
      Bun.file(relaySupervisorPath).text(),
    ]);
    expect(status).toBe(0);
    expect(stderr).toBe("");
    expect(source).toContain('while [ "$stopping" = "0" ]');
    expect(source).toContain("cargo run --quiet -p opengeni-relay &");
    expect(source).toContain("trap cleanup EXIT INT TERM");
    expect(source).toContain('kill "$child_pid"');
  });

  test("unsandboxed execution is explicitly local, loopback, and visible in runtime env", async () => {
    const source = await Bun.file(scriptPath).text();
    for (const line of [
      "export NODE_ENV=development",
      "export OPENGENI_ARTIFACT_LOCAL_DEVELOPMENT=true",
      "export OPENGENI_ARTIFACT_MATERIALIZER_UNSANDBOXED_DEVELOPMENT=true",
      "export OPENGENI_ARTIFACT_MATERIALIZER_HTTP_HOST=127.0.0.1",
      "printf 'OPENGENI_ARTIFACT_MATERIALIZER_UNSANDBOXED_DEVELOPMENT=%s\\n'",
      "printf 'OPENGENI_ARTIFACT_MATERIALIZER_HTTP_HOST=%s\\n'",
    ]) {
      expect(source).toContain(line);
    }
    expect(source).toContain("Local artifact services require a loopback database URL");
    expect(source).toContain(">.env.runtime");
  });

  test("host services use selected loopback Garage while sandboxes keep compose DNS", async () => {
    const source = await Bun.file(scriptPath).text();
    const hostInternalEndpoint =
      'export OPENGENI_OBJECT_STORAGE_INTERNAL_ENDPOINT="${OPENGENI_OBJECT_STORAGE_ENDPOINT}"';
    const sandboxEndpoint = 'export OPENGENI_OBJECT_STORAGE_SANDBOX_ENDPOINT="http://garage:3900"';

    expect(source).toContain('default_internal_object_endpoint_garage="http://garage:3900"');
    expect(source).toContain(hostInternalEndpoint);
    expect(source).toContain(sandboxEndpoint);
    expect(source).toContain(
      "printf 'OPENGENI_OBJECT_STORAGE_INTERNAL_ENDPOINT=%s\\n' \"${OPENGENI_OBJECT_STORAGE_INTERNAL_ENDPOINT}\"",
    );
    expect(source.indexOf(hostInternalEndpoint)).toBeLessThan(source.indexOf(">.env.runtime"));
    expect(source.indexOf(sandboxEndpoint)).toBeLessThan(source.indexOf(">.env.runtime"));
    expect(source).toContain('GARAGE_FIXTURE_ACCESS_KEY_ID="GK0123456789abcdef0123456789abcdef"');
    expect(source).toContain("dev_infrastructure_services=(postgres nats temporal)");
    expect(source).toContain('docker compose up -d "${dev_infrastructure_services[@]}" garage');
    expect(source).toContain("bun scripts/dev-native-storage.ts provision .");
  });

  test("keeps worker MCP on worktree loopback while Modal may use a public edge", async () => {
    const source = await Bun.file(scriptPath).text();

    expect(source).toContain(
      'export OPENGENI_MCP_INTERNAL_URL="http://127.0.0.1:${OPENGENI_API_PORT}/v1/workspaces/{workspaceId}/mcp"',
    );
    expect(source).toContain(
      'export OPENGENI_MCP_URL="${sandbox_edge_url}/v1/workspaces/{workspaceId}/mcp"',
    );
    expect(source).toContain("printf 'OPENGENI_MCP_INTERNAL_URL=%s\\n'");
  });

  test("keeps the browser API hostname aligned with the local web hostname", async () => {
    const source = await Bun.file(scriptPath).text();

    expect(source).toContain(
      'export OPENGENI_WEB_BASE_URL="http://127.0.0.1:${OPENGENI_WEB_PORT}"',
    );
    expect(source).toContain("printf 'OPENGENI_WEB_BASE_URL=%s\\n' \"${OPENGENI_WEB_BASE_URL}\"");
    expect(source).toContain(
      'browser_base_url="${OPENGENI_WEB_BASE_URL:-${OPENGENI_PUBLIC_BASE_URL:-}}"',
    );
    expect(source).toContain(
      'export VITE_API_BASE_URL="http://${browser_loopback_host}:${OPENGENI_API_PORT}"',
    );
  });

  test("admits only an exact-head runtime in a source-tagged local image", async () => {
    const [source, imagePreparation] = await Promise.all([
      Bun.file(scriptPath).text(),
      Bun.file(sandboxImagePreparationPath).text(),
    ]);
    expect(source).toContain("bun scripts/resolve-development-sandbox-runtime.ts");
    expect(source).toContain('sandbox_source_tag="$(git rev-parse --short=12 HEAD)"');
    expect(source).toContain(
      'OPENGENI_DOCKER_IMAGE="opengeni-sandbox:local-${sandbox_source_tag}-${COMPOSE_PROJECT_NAME}"',
    );
    expect(source).toContain("OPENGENI_SANDBOX_ARTIFACT_RUNTIME_ENABLED=true");
    expect(source).toContain("OPENGENI_SANDBOX_ARTIFACT_RUNTIME_ENABLED=false");
    expect(source).toContain("OPENGENI_REQUIRE_SANDBOX_ARTIFACT_RUNTIME");
    expect(source).toContain("bun scripts/prepare-development-sandbox-image.ts");
    expect(source).toContain('--runtime-bundle "${sandbox_runtime_bundle}"');
    expect(source).toContain('--lease-id "${COMPOSE_PROJECT_NAME}"');
    expect(source).toContain('--lease-pid "$$"');
    expect(source).toContain('--lease-token "${opengeni_dev_stack_token}"');
    // A copied pre-measurement 6gb cap is below one build's working set and
    // would make every start rebuild the image; the launcher treats it as unset.
    expect(source).toContain('if [ "${OPENGENI_DEV_SANDBOX_BUILD_CACHE_MAX:-}" = "6gb" ]; then');
    // Opt-in shared Cargo target cache: absolute path only, and one distinct
    // subdirectory per Cargo workspace so the kernel and relay never mix.
    expect(source).toContain('if [ -n "${OPENGENI_DEV_CARGO_TARGET_DIR:-}" ]; then');
    expect(source).toContain('echo "OPENGENI_DEV_CARGO_TARGET_DIR must be an absolute path." >&2');
    expect(source).toContain(
      'artifact_kernel_cargo_env=("CARGO_TARGET_DIR=${OPENGENI_DEV_CARGO_TARGET_DIR}/artifact-kernel")',
    );
    expect(source).toContain(
      'relay_cargo_env=("CARGO_TARGET_DIR=${OPENGENI_DEV_CARGO_TARGET_DIR}/agent")',
    );
    expect(source).toContain(
      'env "${artifact_kernel_cargo_env[@]+"${artifact_kernel_cargo_env[@]}"}"',
    );
    expect(source).toContain('env "${relay_cargo_env[@]+"${relay_cargo_env[@]}"}"');
    expect(source).toContain("unset OPENGENI_DEV_SANDBOX_BUILD_CACHE_MAX");
    expect(imagePreparation).toContain('"buildx"');
    expect(imagePreparation).toContain('"build"');
    expect(imagePreparation).toContain('"--bootstrap"');
    expect(imagePreparation).toContain('"--max-used-space"');
    expect(imagePreparation).toContain("planDevelopmentSandboxImageRetention");
    expect(imagePreparation).toContain("withMaintenanceLock");
    expect(imagePreparation).toContain("loadFlockLibrary");
    expect(imagePreparation).toContain("activeLeasedImages");
    expect(imagePreparation).toContain('const DEFAULT_BUILDER = "opengeni-development-sandbox"');
    expect(imagePreparation).not.toContain("OPENGENI_DEV_SANDBOX_BUILDER");
    expect(imagePreparation).not.toContain("Reusing existing local sandbox image");
    expect(source).not.toContain("-t opengeni-sandbox:local .");
  });

  test.each(["sandbox", "desktop"])(
    "%s installs for the target CPU on the build machine and verifies offline on the target",
    async (image) => {
      const source = await Bun.file(
        new URL(`../docker/${image}.Dockerfile`, import.meta.url),
      ).text();
      const stages = source.split(/^FROM /mu);
      const manifests = stages.find((stage) =>
        stage.startsWith(
          "--platform=$BUILDPLATFORM oven/bun:${BUN_VERSION} AS workspace-manifests\n",
        ),
      );
      expect(manifests).toContain("COPY package.json bun.lock tsconfig.base.json ./");
      const deps = stages.find((stage) =>
        stage.startsWith("workspace-manifests AS artifact-runtime-deps\n"),
      );
      expect(deps).toContain("ARG TARGETARCH");
      expect(deps).toContain('case "$TARGETARCH" in');
      expect(deps).toContain("amd64) node_arch=x64 ;;");
      expect(deps).toContain("arm64) node_arch=arm64 ;;");
      expect(deps).toContain("bun install --frozen-lockfile --production --ignore-scripts");
      expect(deps).toContain('--os=linux --cpu="$node_arch" --filter @opengeni/artifact-tool');
      expect(deps).not.toContain("COPY . .");
      const builder = stages.find((stage) =>
        stage.startsWith("oven/bun:${BUN_VERSION} AS artifact-runtime-builder\n"),
      )!;
      expect(builder).not.toContain("bun install");
      const copy = builder.indexOf("COPY --from=artifact-runtime-deps /src/ ./");
      const offline = builder.indexOf("RUN --network=none");
      const verify = builder.indexOf("bun scripts/verify-artifact-runtime-container-inputs.ts");
      const prepare = builder.indexOf("bun scripts/prepare-artifact-sandbox-runtime.ts");
      expect(copy).toBeGreaterThan(-1);
      expect(offline).toBeGreaterThan(copy);
      expect(verify).toBeGreaterThan(offline);
      expect(prepare).toBeGreaterThan(verify);
    },
  );
});
