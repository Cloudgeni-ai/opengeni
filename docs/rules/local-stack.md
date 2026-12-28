# Local stack: rules

Read this before you change this area. Background: `docs/local-development.md`; launcher internals are in `docs/deployment.md` § Local Development Stack.

## Start it

The stack means everything needed to run the Hono API, React web app, Temporal worker, Postgres event store, Core NATS realtime bus, Temporal service, and configured OpenAI Agents SDK sandbox backend.

1. Start the full local stack:

   ```bash
   bun run dev
   ```

   This first validates the pinned host Bun and selected backend prerequisites, then installs dependencies, prepares runtimes, starts infrastructure, runs migrations and the runtime posture check, and starts API, worker, and web processes. A local sandbox image is built only for the Docker sandbox. `bun run dev:check` checks prerequisites without starting services. `scripts/run-development-stack.ts` owns a per-project OS-backed lock before generated environment or role changes; a second launcher must use the existing run or stop it first. The first launch may spend several minutes preparing runtimes; wait for the aggregate readiness message, then verify the rendered app and a real agent task when a model is connected.

Manual equivalent for the default `local` sandbox (the Docker sandbox needs `bun run dev`, which connects it to object storage and, on Linux, to the API):

1. Install dependencies:

   ```bash
   bun install
   ```
2. Copy `.env.example` to `.env` if it is missing (the next steps read it) and configure at least:

   - `OPENGENI_DATABASE_URL`
   - `OPENGENI_NATS_URL`
   - `OPENGENI_TEMPORAL_HOST`
   - `OPENGENI_STARTUP_DEPENDENCY_RETRY_*` when dependencies need longer startup windows
   - OpenAI or Azure OpenAI credentials
   - `OPENGENI_SANDBOX_BACKEND` (see [`sandboxes.md`](sandboxes.md) for the full backend list; `local` is the default for local dev)
   - sandbox preparation profiles / env allowlist when needed
3. Start infrastructure:

   ```bash
   docker compose up -d postgres nats temporal garage
   bun scripts/dev-native-storage.ts provision .
   bun run db:migrate
   bun run db:provision-roles
   ```
4. Start long-running processes in separate terminals:

   ```bash
   bun run dev:api
   bun run dev:worker:control
   bun run dev:worker:turn
   bun run dev:web
   ```

   The control and turn workers poll separate Temporal task queues; both must run
   or sessions are accepted but never execute a turn.

Default URLs:

- API: `http://127.0.0.1:8000`
- API health: `http://127.0.0.1:8000/healthz`
- Web: `http://127.0.0.1:3000`
- NATS monitor: `http://127.0.0.1:8222`
- Temporal gRPC: `127.0.0.1:7233`

## How `bun run dev` behaves

`bun run dev` is per-worktree: infrastructure project = directory basename (main checkout dir `opengeni` → `opengeni-main`; override with `OPENGENI_COMPOSE_PROJECT`; derivation in `scripts/dev-stack-project.sh`), free host ports (ignore copied `.env` pins unless `OPENGENI_PIN_PORTS=1`), loopback URL rewrite including `nats://`, `.env.runtime` overlay. API, web, and published Docker infrastructure ports bind `127.0.0.1` unless `OPENGENI_DEV_BIND_HOST=0.0.0.0` deliberately exposes them; a copied `OPENGENI_API_HOST` is not that opt-in. On Linux Docker Engine with the Docker sandbox, `scripts/dev-sandbox-bridge.ts` publishes only the Codemode, MCP, and Git broker routes on this worktree's Compose network gateway (peers outside its subnet refused, except its content-free health probe) and sets `OPENGENI_MCP_URL` to it. The local-mode API in the `local` environment admits only this computer's `Host` names plus configured URLs, refuses browser `Origin`s other than its web origin, its own address, and `OPENGENI_LOCAL_ALLOWED_ORIGINS`, and never answers with wildcard CORS; sandbox-only names (`host.docker.internal` with the Docker sandbox, the `OPENGENI_MCP_URL`/`OPENGENI_MCP_INTERNAL_URL` hosts) serve only those sandbox routes and never browser requests (`apps/api/src/http/local-browser-boundary.ts`). `OPENGENI_DEV_BACKEND=auto` uses Docker only when the daemon answers a bounded probe, otherwise native PostgreSQL/NATS/Temporal/Garage on Linux/WSL2; macOS requires Docker. Existing native MinIO state remains MinIO. Explicit `docker` fails closed without a daemon. Native changes only a copied Docker sandbox default to `local`; explicit remote sandbox providers remain authoritative. `bun run dev:*` / `db:*` source `.env` then `.env.runtime`. `bun run dev:down` stops only the recorded backend; `bun run dev:clean` also removes that project's data, Docker sandbox image tags when applicable, and `.env.runtime`. Neither touches another worktree or unrelated Docker state. On mode-0700 sandbox mounts, native PostgreSQL uses an exact hashed `/var/tmp/opengeni-native-postgres` directory instead of loosening repository permissions. Sandbox image build skips when `OPENGENI_SANDBOX_BACKEND=none`. Docker sandbox builds remain source-correct for dirty worktrees, use worktree-specific image tags and live leases, retain a bounded recent image history, and use the fixed Opengeni-only `opengeni-development-sandbox` BuildKit cache; the build exports into the Docker daemon only when the daemon does not already hold the exact cached result. The builder runs with one explicit BuildKit GC policy equal to the cap (encoded in its node name, so a changed cap recreates the builder once) because BuildKit's default GC prunes toward ~10% of the Docker disk whenever free space is low and would otherwise evict the cache between starts; the launcher warns when Docker's free disk cannot hold the cap. Tune its local-only bounds with `OPENGENI_DEV_SANDBOX_IMAGE_RETENTION` and `OPENGENI_DEV_SANDBOX_BUILD_CACHE_MAX` (default 24 GB; one full build keeps roughly 10-14 GB of records, and a cap below that working set makes every start rebuild; a copied pre-measurement `6gb` value is treated as unset) rather than pruning unrelated Docker images, volumes, or project caches. `OPENGENI_DEV_CARGO_TARGET_DIR` (opt-in, absolute path) lets parallel worktrees share the host-side Cargo target cache for the artifact kernel and relay builds.

Garage is the local S3-compatible object storage default for fresh Docker Compose/native setups and optional self-contained Kubernetes smoke tests. Native MinIO remains compatible with existing state; Docker MinIO remains an explicit opt-in (`OPENGENI_OBJECT_STORAGE_FIXTURE=minio` or Helm `minio.enabled`). Provider selection never migrates existing data. Production deployments should use provider-native storage instead of deploying Garage or MinIO manually: `azure-blob` for Azure Blob, `aws-s3` for AWS S3, and `gcs` for Google Cloud Storage.

Fresh local checkouts leave Connected Machines disabled. An explicit
`OPENGENI_SANDBOX_SELFHOSTED_ENABLED=true` enables self-initializing enrollment,
NATS auth-callout and the local relay. Its cold build completes before application
startup. The editable-artifact runtime is separate and remains enabled without
Connected Machines. Linux and macOS are supported launcher hosts; Windows uses
WSL2, not a mixed Windows/Unix toolchain.

For organization-key and `asUser` integration development, set
`OPENGENI_PRODUCT_ACCESS_MODE=managed`. Single-user `local` access mode deliberately
does not accept external actors. `bun run dev` generates missing managed-auth
signing secrets only in local/test environments and persists them in the worktree
`.env`; it preserves configured secrets across restarts.
