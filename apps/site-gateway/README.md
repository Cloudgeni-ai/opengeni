# Published Sites gateway

A Cloudflare Worker that serves published Opengeni Sites on their own
hostnames (`<label>.<sites domain>`). It is deliberately thin: host lookup,
cookies, sign-in redirects, request signing, caching of immutable Site HTML,
and security headers. Every authorization decision stays in the Opengeni API
(`/v1/site-runtime/*`). Design record:
[docs/design/published-sites-2026-10-14.md](../../docs/design/published-sites-2026-10-14.md);
shared contracts: `packages/contracts/src/site-publishing.ts`.

Self-hosted installs run the same code on open-source workerd from the Helm
chart (`ENVIRONMENT=self-hosted`, `runtime/*.capnp`, the supervisor in
`runtime/supervisor.ts`), with app server code in a separate runner
(`src/runner.ts`); see
[docs/self-hosted-app-runtime.md](../../docs/self-hosted-app-runtime.md).

## HTML frame host on `og.<sites domain>`

The reserved `og` label (no Site can take it) serves the console's HTML frame
host: `GET`/`HEAD /_og/html-frame` returns the loader page from
`@opengeni/contracts/html-frame-host` with
`Content-Security-Policy: sandbox <frame flags>; frame-ancestors <APP_ORIGIN>`,
no `X-Frame-Options`, `nosniff`, `Referrer-Policy: no-referrer`, HSTS outside
development and `Cache-Control: public, max-age=3600`. Every other path or
method on that host is a 404. The console renders agent-authored HTML in an
opaque-origin sandboxed frame of this page, so that HTML never runs under the
console's own Content-Security-Policy.

## Routes on every Site host

| Path | Behavior |
| --- | --- |
| `/robots.txt` | Disallow-all when the Site or deployment is noindex; otherwise disallows `/_og/` only |
| `/_og/auth/login` | Mints state and a PKCE S256 verifier in `__Host-og_login` (10 minutes) and redirects to `${APP_ORIGIN}/site-auth/authorize` |
| `/_og/auth/callback` | Verifies state, exchanges the code with signed `POST /v1/site-runtime/auth/exchange`, sets `__Host-og_session`, returns to a same-host relative path |
| `/_og/auth/logout` | GET shows a script-free confirmation; the same-origin POST calls signed `POST /v1/site-runtime/auth/logout` (best effort) and clears the session |
| `/_og/v/<versionId>` | Site HTML with the bridge bootstrap, the Site sandbox CSP and `frame-ancestors 'self'`, refused for requests whose `Sec-Fetch-Dest` says anything other than `iframe` (redirected to `/`); browsers that send no Fetch Metadata are served, still isolated by that CSP. `Cache-Control: private, no-cache` with an ETag derived from the Site, version and gateway runtime (never from the body); the current version is edge-cached for 60 seconds per host, generation, Site and version, after the access check. The page is streamed through a bounded rewrite (only the leading head and short client-script tags are held), read in pieces of up to 256 KB in one stage, so a large page never sits in Worker memory and costs little Worker CPU however the API sends it; a page the API reports as over 256 MB gets a "Site too large" page, and one that runs past 256 MB while streaming is cut off and never cached. Any unexpected gateway error returns a plain "Something went wrong" page (or a `site_gateway_error` JSON error under `/_og/api`) instead of Cloudflare's error page |
| `/_og/a/<versionId>/<token>/<path>` | A file of a multi-file app version (JS chunks, CSS, fonts, images; docs/published-sites.md "Multi-file apps"). `GET`/`HEAD` only, no sign-in probe: the frame is opaque-origin and sends no cookies, so the version's unguessable token (named only in its access-checked HTML) is the capability, checked by signed `GET /v1/site-runtime/assets/...` against the version's manifest. The host check (unpublished, taken down) runs first. Served with the type for its extension, `Cache-Control: public, max-age=31536000, immutable`, the content ETag, `Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy: cross-origin` (module scripts and fonts load with CORS from the opaque frame), `nosniff` and the sandbox CSP; edge-cached per host, Site, version, token and path |
| `/_og/api/*` | Same-origin Site calls: re-checked against `matchSiteOperation` and `SITE_TOOL_METHODS`, rate-limited, size-capped, signed and forwarded to `${API_ORIGIN}/v1/site-runtime<suffix>`; SSE streams through |
| `/_og/report` | Script-free abuse report form, posting a `SiteAbuseReportRequest` to signed `POST /v1/site-runtime/site/reports` (same-origin plus a form token); reports go to the Site's owners and the abuse team, and the pages show `ABUSE_EMAIL` |
| `/_og/human` | Turnstile verification (only when both Turnstile values are set) |
| `/_og/live` | WebSocket for the Site page's live data hints: same-origin, sign-in and flood brake like `/_og/api`, admitted by signed `POST /v1/site-runtime/live/admit`, then held by the Site's `SiteLive` Durable Object (Hibernation API). On `og.<domain>`, `/_og/live?ticket=` serves the console's view from the app origin. 404 without the `SITE_LIVE` binding |
| `/_og/timing` | Same-origin, rate-limited `POST` of the shell's batched speed beacons (`SiteTimingBeacon`); answered 204 and sampled in the isolate (see "Speed measurement") |
| `/_og/internal/site-live/<siteId>` | Signed `POST` from the API with a `SiteLiveNotice` (data change or new version), passed to the Site's `SiteLive` object |
| `/_og/internal/site-db/<siteId>/<operation>` | Site SQL (optional per-Site storage): signed `POST` from the API only (see below), forwarded to the Site's `SiteDatabase` Durable Object; 404 without the `SITE_DB` binding |
| anything else (GET) | The shell page: nonce'd bridge-host script, a full-viewport sandboxed iframe (`allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals`, never `allow-same-origin`) on `/_og/v/<versionId>`, and a Report link |

A trailing-dot host (`<site>.<domain>.`) is redirected to the canonical
host. Unknown, unpublished or version-less hosts get a neutral 404; suspended Sites
get a 410 takedown page with the abuse contact. Members and invited Sites (and
every Site when `LOGIN_ONLY` is set) need a site session the API confirms
through `GET /v1/site-runtime/site/config`; without one the visitor goes to
sign-in. If access changes after a shell loads, the version frame shows a
script-free access message with a sign-in link in a new tab. Only version-frame
responses allow same-origin framing; the shell, sign-in and report pages still
refuse framing. The Site sandbox retains its existing navigation restrictions.

The shell's browser script is the shared Site bridge host
(`@opengeni/sdk/site-bridge-host`, also used by the console frame) plus a
gateway transport. It is bundled into `src/shell/shell-script.gen.ts`:

```sh
bun run build:shell   # regenerate after changing src/shell or the SDK bridge host
bun run check:shell   # fail when the committed bundle is stale (also a unit test)
```

## Configuration

Vars (`[vars]` in `wrangler.toml`):

| Name | Meaning |
| --- | --- |
| `SITES_DOMAIN` | Parent domain of Site hostnames; the gateway answers 404 for anything else |
| `API_ORIGIN` | Opengeni API origin (https; plain http only on loopback) |
| `APP_ORIGIN` | Opengeni console origin that hosts `/site-auth/authorize` |
| `ENVIRONMENT` | `development` or `test` allow plain-HTTP Site origins and omit HSTS; anything else redirects to https |
| `FORCE_NOINDEX` | `true` adds `X-Robots-Tag: noindex` and a disallow-all robots.txt for every Site |
| `LOGIN_ONLY` | `true` makes public Sites require sign-in (staging) |
| `ABUSE_EMAIL` | Contact on the takedown page; defaults to `abuse@<SITES_DOMAIN>` |
| `TURNSTILE_SITE_KEY` | Optional; enables the human check together with `TURNSTILE_SECRET` |
| `PLATFORM_REPORT_INTERVAL_SECONDS` | Seconds served-request counts wait before they are reported to the API (platform usage), 1 to 25; default 10 |

Secrets (`.dev.vars` locally, `wrangler secret put` when deployed):

| Name | Meaning |
| --- | --- |
| `GATEWAY_SECRET` | At least 32 characters, shared with the API; signs API requests (`siteGatewayCanonicalString`, HMAC-SHA256, `v1=<base64url>`) and gateway cookies |
| `GATEWAY_SECRET_PREVIOUS` | Optional; the previous `GATEWAY_SECRET` during a rotation. Only the internal Site SQL route accepts it |
| `TURNSTILE_SECRET` | Optional Turnstile siteverify secret |

Bindings:

| Binding | Kind | Use |
| --- | --- | --- |
| `HOST_MAP` | KV namespace | Host-map records at `siteHostMapKey(host)`, written by the API's edge sync; the gateway reads with `cacheTtl` 60 and writes back API lookups for 5 minutes after a fresh (uncached) read, only when strictly newer than the stored generation, so a suspension is never overwritten by an older record |
| `RATE_LIMITER` | Rate limiting (`[[ratelimits]]`) | Per-Site flood brake for `/_og/api/*` and reports. Every request is limited on the client IP (`CF-Connecting-IP`; IPv6 per /64 prefix) and, when present, also on the verified visitor; both must pass, so rotating `__Host-og_v` doesn't reset a budget. 429 on limit |
| `SITE_DB` | Durable Object namespace, class `SiteDatabase` (`[[migrations]] tag = "v1"`, `new_sqlite_classes`) | Optional per-Site SQLite storage (Site SQL); bound for local development, commented out in the staging and production placeholders |

`wrangler.toml` holds the local development configuration at the top level.
`[env.staging]` and `[env.production]` are placeholders: the ops repository
owns real account ids, routes, KV and rate-limit namespace ids, and secrets.
No domain is named in this app.

## Site SQL storage

`src/site-database.ts` exports `SiteDatabase` (also exported from the Worker
entry): one SQLite-backed Durable Object per Site, in Cloudflare's EU
jurisdiction (`SITE_DB.jurisdiction("eu").idFromName(siteId)`). A database
created before that (plain `idFromName`) moves to the EU on first use and its
old object is kept, frozen; `apps/site-gateway/scripts/move-site-databases-to-eu.ts` moves idle
ones after a deploy. Local workerd has no jurisdictions, so development and
tests emulate the EU namespace with `eu:<siteId>` names. See
[Location](../../docs/site-data.md#location).
Postgres keeps the definitions (migrations and named queries); the object
holds the rows. `src/site-db.ts` serves the internal route the API calls:

- `POST /_og/internal/site-db/<siteId>/<operation>`, operation one of
  `run`, `script`, `migrate`, `insert`, `export`, `inspect`, `reset`.
- Signed like gateway-to-API requests: `siteGatewayCanonicalString` over the
  method, the request's host and path, the body's SHA-256 and the timestamp,
  with empty session, visitor, client IP and human fields (a request that
  carries any viewer header is refused). The current or previous secret is
  accepted within 30 seconds; the Durable Object refuses a repeated request
  id.
- `no-store`, no cookies; another method, a bad path, a query string, a body
  over 8 MB or a bad signature is refused before the Durable Object is
  touched. Outside development the route needs https.
- `migrate` takes an optional `position` per migration (its Postgres
  ordinal), so the API can send only the missing ones in bounded calls;
  `inspect` takes `migrationsOnly`; every `export` page carries the schema,
  so the API can end a dump (triggers last) on whichever page finishes it.

The API has already authorized the caller, applied limits and resolved
named queries; the Durable Object still re-checks every statement with
`compileSiteSql`, binds values only as parameters, runs each call in one
transaction, bounds rows and response size and enforces the storage cap.
Its bookkeeping (request ids seen, migrations applied with the checksum it
recomputes) is in the Durable Object's key-value storage (`ctx.storage.kv`),
which workerd keeps in `_cf_KV` and refuses to user SQL, so no statement or
trigger can touch it; there are no bookkeeping tables in the database.
The route checks the timestamp, skew and signature header before reading
the body.
Site pages never reach the route: `site.sql.run` goes through `/_og/api` to
the API, which calls back here. The route works on any host the Worker
serves; deployments should point the API's
`OPENGENI_SITES_GATEWAY_INTERNAL_ORIGIN` at a reserved label such as
`internal.<sites domain>` that no Site can take. See
[docs/site-data.md](../../docs/site-data.md#site-sql-optional-cloudflare-storage).

## Cookies

All are `__Host-` cookies (`Secure; HttpOnly; SameSite=Lax; Path=/`, no
`Domain`):

- `__Host-og_v`: anonymous visitor id, `<128-bit id>.<HMAC>`; only a verified id is forwarded.
- `__Host-og_session`: opaque site-session token from the auth exchange; the API validates it.
- `__Host-og_login`: signed state, PKCE verifier and return path for 10 minutes.
- `__Host-og_h`: signed human proof bound to the Site host and visitor, for 1 hour (Turnstile only).
- `__Host-og_view`: `invited` or `public` while a workspace member previews the Site as a visitor, for 7 days. Informational: the preview lives on the API's site session; the gateway uses the cookie only to key its access cache and to ask the API on public Sites.

Inbound cookies and `Authorization` are never forwarded, and API
`Set-Cookie` headers are dropped.

## View as visitor

`?og_view_as=public`, `?og_view_as=invited` or `?og_view_as=off` on a page
load starts or ends a preview: the gateway signs `POST /auth/view-as` with the
viewer's site session, and the API records it on that session for workspace
members only (anyone else gets a 403 page). The gateway then redirects to the
same page without the parameter. Without a site session the viewer signs in
first; the parameter survives the return path. While previewing, the footer
says "Viewing as a public visitor · Exit preview". The preview only ever
shows less: the API treats the member as that role for every call.

## Platform request counts

Every request the gateway serves for a known Site host counts toward the
workspace's platform usage, cache hits and refusals included. Counts wait in
the isolate and are reported in signed batches (`POST
/platform/requests`, signed for the Sites domain apex, at most 500 hosts per
report) after `PLATFORM_REPORT_INTERVAL_SECONDS` or once 1,000 requests are
waiting. A failed report keeps its id and is retried with the next one, and
the API records each host once per report id, so a retry never counts twice.
Counting never refuses or delays a request; an evicted isolate loses at most
its unsent counts.

## Speed measurement

The gateway times its own handling per route, and the shell times app load,
first data and each bridge call (operation and outcome only). Samples wait in
the isolate, at most 100 per series and 300 series, and are reported in signed
batches to `POST /v1/site-runtime/platform/timings` with the request counts'
interval; the API records them as `opengeni_site_client_timing_seconds`. API
responses carry `Server-Timing` (`auth`, `app`), and the gateway adds
`upstream`. A lost isolate loses its samples; measuring never delays a
request.

## Live hints binding

`SITE_LIVE` (class `SiteLive`, migration tag `v2`) is optional. Deployments
add the binding next to `SITE_DB` in their Wrangler environment; the API sends
notices through `SITES_GATEWAY_INTERNAL_ORIGIN` with the gateway secret.

## App server code binding

`LOADER` (a `[[worker_loaders]]` Dynamic Worker Loader) is optional. With it,
`POST /_og/internal/app-server/<siteId>/run` (signed like the Site SQL route)
loads an app version's server code into its own isolate, keyed by app,
version and code digest, with `globalOutbound: null`, a CPU limit and a wall
clock deadline. The code's only way out is the `AppServerHost` loopback
entrypoint, which forwards its calls (tools, data, fetch) to the API's
`/app-server/<site>/<version>/host` route with the run's token. See
[docs/app-server-code.md](../../docs/app-server-code.md).

## Caching and takedown latency

The gateway's colo caches (`caches.default`) are keyed by URLs on the real
Site host under `/_og/cache/`, so a Cloudflare purge by hostname drops them.
Entries that depend on the host-map record also carry its `generation`, so a
new record never reads an older entry:

| Cache | Key | Lifetime |
| --- | --- | --- |
| Host map | KV `host:<hostname>` | KV `cacheTtl` 60 seconds per colo; write-back entries expire after 5 minutes |
| No such host | host | 10 seconds |
| Access confirmation (members, invited, login-only) | host, generation, session hash | 30 seconds |
| Access confirmation while previewing as a visitor | host, generation, session hash, `__Host-og_view` | 30 seconds |
| Current version HTML | host, generation, Site, version | 60 seconds |
| Browser copy of version HTML | `private, no-cache` plus ETag | revalidated on every load |

What a takedown (or unpublish, or an access change) looks like in practice:

- Site API calls through `/_og/api` stop as soon as the API refuses them; the API checks its own database on every call.
- New loads of the Site HTML stop within 60 seconds, or immediately where the API's purge by hostname has run, because an expired or purged entry is fetched from the API again.
- The takedown page replaces the shell once a colo sees the new KV record: KV propagation (usually within a minute) plus up to 60 seconds of `cacheTtl`, so up to about 2 minutes in the worst case.
- A tab that already has the Site open keeps its loaded document until it reloads, but its API calls fail.

A first publish appears within about 10 seconds at a colo that recently looked
the name up and found nothing.

## Local development

No Cloudflare account is needed. Run the API on `127.0.0.1:8000` and the
console on `127.0.0.1:3000`, then:

```sh
cd apps/site-gateway
printf 'GATEWAY_SECRET=%s\n' "$(openssl rand -hex 32)" > .dev.vars  # same value as the API
bunx wrangler@4 dev --port 8787
```

Browsers resolve `*.localhost` to loopback, so a Site published as `demo` opens
at `http://demo.sites.localhost:8787`. Never run `wrangler deploy` or
`wrangler login` from this repository.

## Tests

```sh
cd apps/site-gateway
bun test                     # unit tests and the Miniflare (workerd) integration test
bun run typecheck
```

`test/worker.miniflare.test.ts` builds the Worker, runs it in workerd through
Miniflare with KV and a rate limiter, and points it at a fake site-runtime API
on an ephemeral loopback port (set `SITE_GATEWAY_TEST_API_PORT` to pin one)
that verifies every gateway signature independently.
`test/site-db.miniflare.test.ts` runs the `SiteDatabase` Durable Object in
workerd: signatures, secret rotation, skew and replay, statement refusals,
limits, migrations, rebuild, export and import. `test/site-database.test.ts`
covers request-id expiry and pruning with a fake clock.

## What the API serves for the gateway

All requests are signed (timestamp within `SITE_GATEWAY_MAX_SKEW_SECONDS`) and
carry the host, session, visitor, client IP and human headers. They also carry
`x-opengeni-site-body-sha256`, the hex SHA-256 of the forwarded body (of the
empty string when there is none). It is exactly the `bodySha256` field of
`siteGatewayCanonicalString`, so the API can verify the signature from headers
alone before reading the body, then check the body against it:

| Route | Responses the gateway relies on |
| --- | --- |
| `GET /v1/site-runtime/host` | 200 `SiteHostMapRecord`; 404 unknown host |
| `GET /v1/site-runtime/site/config` | 200 `SiteRuntimeConfig`; 401 no or invalid session; 403 no access; 404/410 gone |
| `GET /v1/site-runtime/versions/<id>/html` | 200 raw Site HTML (the gateway injects the bridge bootstrap); 401/403; 404/410 |
| `POST /v1/site-runtime/auth/exchange` | 200 `SiteAuthExchangeResponse`; 400/401 invalid code; 403 no access |
| `POST /v1/site-runtime/auth/logout` | 2xx |
| `POST /v1/site-runtime/site/reports` | 2xx; 429 |
| `POST /v1/site-runtime/tools/<method>` | The tool method result as JSON, errors in the API error envelope |
| Every `SITE_OPERATIONS` entry at `/v1/site-runtime<suffix>` | As the workspace route; 403 with code `site_human_check_required` asks for Turnstile |

The API never sets cookies on a Site origin.
