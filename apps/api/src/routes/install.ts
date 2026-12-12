import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ApiRouteDeps } from "@opengeni/core";
import { publishedAgentReleasesFor, stableAgentVersion } from "../sandbox/agent-release";

// The get.<domain> install-serving routes. These are
// UNAUTHENTICATED (see http/auth.ts isAuthExempt — the `installExemptPaths` set)
// so a fresh machine with no credentials can `curl -fsSL https://get.<domain>/install.sh`,
// read it first, then pipe to sh. They serve the IN-REPO committed script bodies
// (agent/install/*) verbatim — a single branded, audit-greppable trust root.
//
// The script BODIES contain NO secrets (POSIX sh, the device-flow captures the
// loud consent). The release-binary asset routes serve the agent BAKED into THIS
// control-plane image (the per-SHA Linux musl binary + its `.sha256`/`.minisig`)
// when present, and otherwise 302-redirect to the matching GitHub Release asset.
//
// "The agent ships inside the control-plane" (the owned decision): for every
// deployed env (preview/staging/managed-prod) the API image — already built
// per-SHA by GitHub Actions from the PR branch — bakes the SIGNED `opengeni-agent`
// binary matching that EXACT control-plane SHA into agent/install/baked/ (a CI step
// signs + COPYs; the signing key never enters the Docker build). install.sh then
// pulls a binary that is guaranteed in lockstep with the API it enrolls against —
// zero drift, zero new store. GitHub Releases remains the PUBLIC archive + the
// self-update channel + the install.sh fallback (mac/windows, and any asset this
// image did not bake), reached by the 302 below.

// The committed install artifacts, resolved relative to this module so the API
// (run from source under /app via bun) locates the sibling agent/install/ dir at
// runtime. apps/api/src/routes -> ../../../../agent/install.
const INSTALL_DIR =
  [
    new URL("./assets/agent-install/", import.meta.url),
    new URL("../../../../agent/install/", import.meta.url),
  ].find((candidate) => existsSync(candidate)) ??
  new URL("../../../../agent/install/", import.meta.url);

// The baked release-binary dir (a sibling of the committed scripts). The build's
// signing step writes the per-SHA Linux musl binaries + their `.sha256`/`.minisig`
// siblings here; in a plain `docker build` (or a source checkout) it holds only a
// `.gitkeep`, so every asset falls through to the GitHub-Releases redirect.
const BAKED_DIR = new URL("baked/", INSTALL_DIR);

// The static text artifacts served verbatim, with their content types. Each is
// read once at first request and memoized (committed files; immutable per deploy).
const TEXT_ASSETS: Record<string, { file: string; contentType: string }> = {
  "/install.sh": {
    file: "install.sh",
    contentType: "text/x-shellscript; charset=utf-8",
  },
  "/install.ps1": {
    file: "install.ps1",
    contentType: "text/plain; charset=utf-8",
  },
  "/uninstall.sh": {
    file: "uninstall.sh",
    contentType: "text/x-shellscript; charset=utf-8",
  },
  "/opengeni-agent-minisign.pub": {
    file: "opengeni-agent-minisign.pub",
    contentType: "text/plain; charset=utf-8",
  },
};

// Non-executable resources needed to assemble a complete platform bundle. These
// stay committed beside the installer rather than depending on a release/CDN so
// an exact-SHA local or private deployment remains self-contained.
const COMMITTED_BINARY_ASSETS: Record<string, { file: string; contentType: string }> = {
  "OpenGeni-Agent.icns": {
    file: "OpenGeni-Agent.icns",
    contentType: "image/icns",
  },
};

const assetCache = new Map<string, string>();

async function loadAsset(file: string): Promise<string> {
  const cached = assetCache.get(file);
  if (cached !== undefined) {
    return cached;
  }
  const body = await readFile(new URL(file, INSTALL_DIR), "utf8");
  assetCache.set(file, body);
  return body;
}

// "The agent ships inside the control-plane" (cont.): the committed install
// scripts default their release-asset base URL to the managed application
// (app.opengeni.ai) so a from-source / standalone copy still works. But a
// DEPLOYED control plane must serve a script that pulls the agent from ITSELF —
// the per-SHA binary baked into THIS image, via the /agent/* routes below — so
// `curl https://<this-host>/install.sh | sh` installs the exact agent that
// matches the API it enrolls against, with NO dependency on a public CDN (which a
// private/air-gapped deploy may not even resolve). We therefore rewrite each
// served script's release-asset AND connection-API default markers before
// serving: to the configured public base URL, or without one to the address the
// request itself reached (see installRequestOrigin). A served script never keeps
// the managed application as its default, so a deployment that has no
// OPENGENI_PUBLIC_BASE_URL does not send a machine to the hosted service. The
// user's OPENGENI_INSTALL_BASE_URL / OPENGENI_API_URL overrides still win at run
// time; only the built-in defaults change. The marker lines are kept
// shape-stable in agent/install/install.{sh,ps1}.
type DefaultRewrite = { from: string; to: string };

const DEFAULT_BASE_REWRITES: Record<string, (base: string) => DefaultRewrite[]> = {
  "install.sh": (base) => [
    {
      from: 'OPENGENI_INSTALL_DEFAULT_BASE_URL="https://app.opengeni.ai"',
      to: `OPENGENI_INSTALL_DEFAULT_BASE_URL="${base}"`,
    },
    {
      from: 'OPENGENI_API_DEFAULT_URL="https://app.opengeni.ai"',
      to: `OPENGENI_API_DEFAULT_URL="${base}"`,
    },
  ],
  "install.ps1": (base) => [
    {
      from: "$OpengeniInstallDefaultBaseUrl = 'https://app.opengeni.ai'",
      to: `$OpengeniInstallDefaultBaseUrl = '${base}'`,
    },
    {
      from: "$OpengeniApiDefaultUrl = 'https://app.opengeni.ai'",
      to: `$OpengeniApiDefaultUrl = '${base}'`,
    },
  ],
};

// A `hostname[:port]` made only of characters that are inert inside the
// double-quoted sh string and the single-quoted PowerShell string the markers
// use. The WHATWG URL parser accepts `$`, quotes and backticks in a host, so the
// request's host is checked against this before it is written into a script.
// One trailing root dot is kept: `example.test.` is a valid absolute DNS name.
const SCRIPT_SAFE_HOST =
  /^(?:[a-z0-9](?:[a-z0-9._-]{0,251}[a-z0-9])?\.?|\[[0-9a-f:.]{2,45}\])(?::[0-9]{1,5})?$/u;

function firstHeaderValue(value: string | null): string | undefined {
  return value?.split(",")[0]?.trim().toLowerCase() || undefined;
}

/**
 * The origin a request for an install script reached this deployment at, for a
 * deployment with no OPENGENI_PUBLIC_BASE_URL: the machine fetched the script
 * from this address, so the same address serves its agent and its enrollment.
 * A TLS-terminating proxy's `X-Forwarded-Proto` and `X-Forwarded-Host` are
 * used when present, as the request URL then names the internal hop; a
 * forwarded host that is not a plain `hostname[:port]` is ignored. Returns
 * null when the request's own host is not one either.
 *
 * The result depends on request headers a shared cache does not key on, so the
 * caller must not let the response be stored.
 */
export function installRequestOrigin(request: Request): string | null {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  const forwardedHost = firstHeaderValue(request.headers.get("x-forwarded-host"));
  const host =
    forwardedHost && SCRIPT_SAFE_HOST.test(forwardedHost) ? forwardedHost : url.host.toLowerCase();
  if (!SCRIPT_SAFE_HOST.test(host)) return null;
  const forwardedProto = firstHeaderValue(request.headers.get("x-forwarded-proto"));
  const https = forwardedProto ? forwardedProto === "https" : url.protocol === "https:";
  return `${https ? "https" : "http"}://${host}`;
}

// Rewrite a served script's default release-asset and connection-API URLs to
// `base`. Returns null when the script has no markers (uninstall.sh, the public
// key) or either marker is absent (script drift — the caller serves it verbatim
// rather than splitting the two origins).
function rewriteDefaultBaseUrl(file: string, body: string, base: string): string | null {
  const rules = DEFAULT_BASE_REWRITES[file]?.(base.replace(/\/+$/, ""));
  if (!rules || rules.some((rule) => !body.includes(rule.from))) {
    return null;
  }
  return rules.reduce((rewritten, rule) => rewritten.replace(rule.from, rule.to), body);
}

// The content type for a baked release asset. The binary is an
// application/octet-stream download; its `.sha256`/`.minisig` sidecars are short
// text the install script parses line-by-line.
function bakedContentType(asset: string): string {
  if (asset.endsWith(".sha256") || asset.endsWith(".minisig")) {
    return "text/plain; charset=utf-8";
  }
  return "application/octet-stream";
}

// Read a baked asset's bytes, or `null` when it is not baked into THIS image (the
// signal to fall through to the GitHub-Releases redirect). The asset name is
// already validated against ASSET_NAME by the caller (no traversal possible), and
// BAKED_DIR is a fixed sibling, so the resolved path cannot escape the dir.
//
// Only the agent is baked. It embeds browserd and computer-native, so a target
// whose agent is baked has no standalone helpers: asking for one is a 404, never
// a redirect to a release whose helpers would not match the baked agent.
// install.sh treats that 404 as "no separate runtime" and installs the agent
// alone, which materializes its embedded helpers on first use.
async function readBaked(asset: string): Promise<ArrayBuffer | null> {
  const url = new URL(asset, BAKED_DIR);
  const runtime =
    /^(opengeni-computer-native|opengeni-browserd|opengeni-agent)-(.+?)(?:\.(?:sha256|minisig))?$/.exec(
      asset,
    );
  if (runtime) {
    const component = runtime[1]!;
    const target = runtime[2]!;
    const cohort = ["", ".sha256", ".minisig"].map((suffix) => `opengeni-agent-${target}${suffix}`);
    const members = await Promise.all(
      cohort.map(async (name) => {
        try {
          const info = await stat(new URL(name, BAKED_DIR));
          return info.isFile() && info.size > 0 ? "complete" : "invalid";
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
          throw new HTTPException(503, { message: "baked interaction runtime is unavailable" });
        }
      }),
    );
    // A target is either wholly absent or wholly baked. A partial image cannot
    // combine its agent with verification sidecars from an archive.
    if (members.every((member) => member === "absent")) return null;
    if (members.some((member) => member !== "complete")) {
      throw new HTTPException(503, { message: "baked interaction runtime is incomplete" });
    }
    if (component !== "opengeni-agent") {
      throw new HTTPException(404, {
        message: "this deployment's agent embeds its browser and computer runtime",
      });
    }
  } else {
    try {
      const info = await stat(url);
      if (!info.isFile()) return null;
    } catch {
      return null;
    }
  }
  // Return a standalone ArrayBuffer (a valid Response BodyInit). `readFile`'s
  // Buffer may be a view into a larger pooled allocation, so copy out the exact
  // byte range with `.slice` rather than handing over the backing store.
  const buf = await readFile(url).catch(() => {
    // Never redirect after selecting a baked cohort, even if a file becomes
    // unreadable between the completeness check and the byte read.
    throw new HTTPException(503, { message: "baked interaction runtime is unavailable" });
  });
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

// `/agent/latest/<asset>` and `/agent/v<ver>/<asset>` (+ the `.sha256` / `.minisig`
// siblings the install script fetches) — see agent/install/install.sh asset_url().
// `<asset>` and the version segment are constrained so the redirect cannot be used
// as an open redirector: only the agent asset-name shape + a `v`-prefixed version.
const ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// The install script's version path segment is the literal `v<ver>` (e.g. v1.2.3).
const VERSION_SEG = /^v[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function registerInstallRoutes(app: Hono, deps: ApiRouteDeps): void {
  const releasesBase = deps.settings.agentReleasesBaseUrl.replace(/\/+$/, "");
  const releases = publishedAgentReleasesFor(deps.settings);
  // The newest published stable release (see createPublishedAgentReleases).
  // When the release host cannot confirm one, the promoted build is served as
  // before: a client that reaches the host may still find it.
  const stableVersion = async (): Promise<string | null> =>
    (await releases.resolve("stable")) ?? stableAgentVersion(deps.settings);

  const configuredBase =
    deps.settings.publicBaseUrl && /^https?:\/\//.test(deps.settings.publicBaseUrl)
      ? deps.settings.publicBaseUrl
      : null;

  for (const [path, { file, contentType }] of Object.entries(TEXT_ASSETS)) {
    app.get(path, async (c) => {
      const committed = await loadAsset(file);
      // Serve the committed body, but rewrite the install scripts' default
      // asset base URL to THIS deployment's origin so the agent is pulled from
      // the same control plane it enrolls against (see rewriteDefaultBaseUrl).
      const hasDefaults = file in DEFAULT_BASE_REWRITES;
      const base = hasDefaults ? (configuredBase ?? installRequestOrigin(c.req.raw)) : null;
      if (hasDefaults && !base) {
        // Never fall back to the committed default: it names the hosted service.
        throw new HTTPException(400, {
          message:
            "This deployment has no OPENGENI_PUBLIC_BASE_URL and the request's host is not a plain hostname, so the installer cannot be pointed at this deployment. Set OPENGENI_PUBLIC_BASE_URL to the address machines reach it at.",
        });
      }
      const rewritten = base ? rewriteDefaultBaseUrl(file, committed, base) : null;
      return c.text(rewritten ?? committed, 200, {
        "content-type": contentType,
        // Short cache: the edge serves the latest committed copy; new installs
        // should pick up script fixes promptly, but a brief cache absorbs bursts.
        // A script addressed from the request itself is never stored: a shared
        // cache does not key on the forwarded headers it was built from.
        "cache-control": rewritten !== null && !configuredBase ? "no-store" : "public, max-age=300",
      });
    });
  }

  // Serve a release-binary asset: the BAKED per-SHA file if THIS image carries it
  // (the Linux musl binary + sidecars that match the control plane exactly),
  // otherwise 302 to the GitHub Release at `redirectTo` (mac/windows + any
  // un-baked asset). The baked path makes the agent the API enrolls against
  // identical to the API that serves it — no version skew, no extra hop. A null
  // `redirectTo` (no stable release is known) is a 404, never a guess.
  async function serveAsset(
    asset: string,
    redirectTo: string | null | (() => Promise<string | null>),
    allowBaked: boolean,
  ): Promise<Response> {
    const committed = COMMITTED_BINARY_ASSETS[asset];
    if (committed) {
      const buf = await readFile(new URL(committed.file, INSTALL_DIR));
      return new Response(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), {
        status: 200,
        headers: {
          "content-type": committed.contentType,
          "cache-control": "public, max-age=3600",
          "x-opengeni-agent-source": "committed",
        },
      });
    }
    const baked = allowBaked ? await readBaked(asset) : null;
    if (baked !== null) {
      return new Response(baked, {
        status: 200,
        headers: {
          "content-type": bakedContentType(asset),
          // The baked artifact is immutable for this image SHA: the binary, its
          // checksum, and its signature never change once built. A long cache is
          // safe; new installs land when a new image (new SHA) rolls out.
          "cache-control": "public, max-age=3600",
          "x-opengeni-agent-source": "baked",
        },
      });
    }
    // Not baked here → the GitHub Release is the source of truth (the public
    // archive + the documented install.sh fallback). 302 so the client refetches.
    const redirectUrl = typeof redirectTo === "function" ? await redirectTo() : redirectTo;
    if (!redirectUrl) {
      throw new HTTPException(404, {
        message: "no stable agent release is configured (OPENGENI_AGENT_STABLE_VERSION)",
      });
    }
    return new Response(null, {
      status: 302,
      headers: { location: redirectUrl },
    });
  }

  // `latest` → the BAKED binary if present, else the operator-selected immutable
  // `agent-v<version>` release. We deliberately do NOT use GitHub's repo-global
  // `releases/latest` alias here: in this monorepo that alias is shadowed by
  // frequent changesets package releases, which carry no agent binaries. The
  // explicit stable-version setting also makes promotion and rollback auditable
  // without moving or deleting a provider tag.
  app.get("/agent/latest/:asset", async (c) => {
    const asset = c.req.param("asset");
    if (!ASSET_NAME.test(asset)) {
      throw new HTTPException(400, { message: "invalid asset name" });
    }
    // A baked asset needs no release, so the host is asked only otherwise.
    return serveAsset(
      asset,
      async () => {
        const version = await stableVersion();
        return version ? `${releasesBase}/download/agent-v${version}/${asset}` : null;
      },
      true,
    );
  });

  // Signed self-update channel manifests. Each deployment exposes its own
  // immutable promotion pointer, so an enrolled machine never depends on the
  // public get.opengeni.ai hostname. The manifest and signature are ordinary
  // assets on the selected immutable agent release.
  for (const [channel, channelVersion] of [
    ["stable", stableVersion],
    ["beta", async () => deps.settings.agentBetaVersion ?? null],
  ] as const) {
    app.get(`/agent/${channel}/:manifestAsset`, async (c) => {
      const manifestAsset = c.req.param("manifestAsset");
      if (manifestAsset !== "manifest.json" && manifestAsset !== "manifest.json.minisig") {
        throw new HTTPException(404, {
          message: "update manifest asset not found",
        });
      }
      const version = await channelVersion();
      if (!version) {
        throw new HTTPException(404, {
          message: `${channel} agent channel is not configured`,
        });
      }
      return new Response(null, {
        status: 302,
        headers: {
          location: `${releasesBase}/download/agent-v${version}/${manifestAsset}`,
        },
      });
    });
  }

  // The version segment is the literal `v<ver>` (e.g. `v1.2.3`) — Hono cannot bind
  // a param glued to a literal prefix, so the whole segment is the param and the
  // `v` prefix is validated/stripped here. The release tag is `agent-v<ver>`.
  app.get("/agent/:versionSeg/:asset", async (c) => {
    const versionSeg = c.req.param("versionSeg");
    const asset = c.req.param("asset");
    // `/agent/latest/<asset>` is handled by the more specific route above; any
    // other version segment must be the `v<ver>` shape.
    if (!VERSION_SEG.test(versionSeg) || !ASSET_NAME.test(asset)) {
      throw new HTTPException(400, {
        message: "invalid version or asset name",
      });
    }
    // A pinned release must never be substituted with this deployment's baked
    // canary, even when its semver happens to match. The archive owns its bytes.
    return serveAsset(asset, `${releasesBase}/download/agent-${versionSeg}/${asset}`, false);
  });
}

// The path prefixes/exact paths the install routes own — exported so the auth
// middleware can exempt them (they must be reachable with no credentials).
export const installExactPaths: ReadonlySet<string> = new Set(Object.keys(TEXT_ASSETS));

export function isInstallRedirectPath(path: string): boolean {
  return (
    path.startsWith("/agent/latest/") ||
    path.startsWith("/agent/v") ||
    path.startsWith("/agent/stable/") ||
    path.startsWith("/agent/beta/")
  );
}
