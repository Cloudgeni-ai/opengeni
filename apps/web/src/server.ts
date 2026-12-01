import { readFileSync } from "node:fs";
import { extname, relative, resolve, sep } from "node:path";

import {
  OFFICE_MANIFEST_PATH,
  type OfficeManifestPublisher,
  officeManifestPublisherFromEnvironment,
  opengeniOfficeManifest,
} from "./office-manifest";
import { SETUP_ACCOUNT_PATH, SETUP_ACCOUNT_RESPONSE_HEADERS } from "./setup-account-token";
import {
  OFFICE_FRAME_ANCESTORS,
  OFFICE_PANE_DOCUMENT,
  SAME_ORIGIN_HTML_FRAME_HOST_PATH,
  STYLE_NONCE_PLACEHOLDER,
  buildContentSecurityPolicy,
  contentHostingFor,
  createStyleNonce,
  inlineScriptHashes,
  loadContentSecuritySources,
  sameOriginHtmlFrameHostResponse,
  withContentHosting,
  withStyleNonceBootstrap,
  type ConsoleContentSecuritySources,
  type PageKind,
} from "./csp";

/**
 * A chat share link's page: its address is the key to the conversation, so
 * it never travels on as a referrer, and search engines never index it.
 */
const SHARE_PAGE_PATH = /^\/share\/[^/]+\/?$/u;
const SHARE_PAGE_RESPONSE_HEADERS = {
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
} as const;

const DEFAULT_PORT = 3000;
const DEFAULT_HOST = "0.0.0.0";
const SHUTDOWN_GRACE_MS = 10_000;
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const REVALIDATE_CACHE_CONTROL = "no-cache";
const SHORT_CACHE_CONTROL = "public, max-age=3600";
const DEMO_API_PREFIX = "/demo-api";
// Content-hashed build output. A tab opened on another web build (an older
// one after a deploy, or a newer one mid-rollout) still requests these names,
// so a local miss under one of them may be answered from a previous build.
const HASHED_ASSET_DIRECTORIES = ["assets", "office/assets"] as const;
const PREVIOUS_ASSET_ROOTS_ENV = "OPENGENI_WEB_PREVIOUS_ASSET_ROOTS";
const NOINDEX_ENV = "OPENGENI_WEB_NOINDEX";
const NOINDEX_ROBOTS_TAG = "noindex, nofollow";
// Baseline hardening for every response the shell itself serves. A
// route-specific value, such as the setup page's no-referrer, wins.
const SHELL_SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
} as const;
// Clickjacking defence for responses that are not HTML pages (HTML pages get
// the full policy from ./csp.ts, with the same framing rules). Products embed
// Opengeni through SDK components and the desktop app loads the console
// top-level, so only the console itself may frame its pages.
const CONSOLE_FRAMING_HEADERS = {
  "content-security-policy": "frame-ancestors 'self'",
  "x-frame-options": "SAMEORIGIN",
} as const;
// The Excel add-in's pages under /office/ run inside Office on the web's
// third-party frames, nested in Microsoft's hosts. X-Frame-Options cannot name
// other origins, so these pages carry only the CSP list.
const OFFICE_FRAMING_HEADERS = {
  "content-security-policy": `frame-ancestors ${OFFICE_FRAME_ANCESTORS.join(" ")}`,
} as const;
const OFFICE_PAGE_PATH = /^\/office(?:\/|$)/u;
const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
] as const;
const HTTP_FIELD_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export type DemoApiProxyOptions = {
  targetBaseUrl: string;
  /** Server-owned authority headers; never serialized into the demo bundle. */
  credentialHeaders?: HeadersInit | undefined;
  fetch?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
};

export type WebHandlerOptions = {
  demoApiProxy?: DemoApiProxyOptions | undefined;
  /**
   * Public browser origin of this console. Link-preview crawlers require an
   * absolute og:image URL, and a static shell cannot know where it is served,
   * so the handler resolves root-relative preview URLs against this origin.
   * Without one the shell keeps its relative URLs, which browsers accept but
   * some crawlers ignore. Never derived from request headers, which a client
   * controls.
   */
  publicOrigin?: string | undefined;
  /** The Excel add-in's store publisher name and support page, when listed in Microsoft's store. */
  officePublisher?: OfficeManifestPublisher;
  /**
   * Dist-shaped directories holding hashed assets of previous web builds,
   * newest first. A request for a hashed asset this build does not have is
   * answered from the first root that has it, with the same headers; HTML is
   * never served from them. Missing roots are ignored.
   */
  previousAssetRoots?: readonly string[] | undefined;
  /**
   * Ask search engines not to index this deployment, for example a staging
   * console: every response the handler serves carries
   * `X-Robots-Tag: noindex, nofollow`. Off by default.
   */
  noindex?: boolean | undefined;
  /**
   * The deployment's external origins for the Content-Security-Policy (from
   * the API, see ./csp.ts). Without it pages get the base policy, and
   * agent-authored HTML uses the same-origin frame host.
   */
  contentSecurity?:
    | {
        current: () => ConsoleContentSecuritySources | null;
        generation: () => number;
        ready?: Promise<void>;
      }
    | undefined;
};

type RenderedPage = {
  /** The page, with `STYLE_NONCE_PLACEHOLDER` where each response's nonce goes. */
  text: string;
  policy: string;
  generation: number;
};

// Root-relative content URLs in the link-preview tags a crawler dereferences.
const LINK_PREVIEW_URL_META =
  /(<meta\s+(?:property|name)="(?:og:image|twitter:image)"\s+content=")(\/(?!\/)[^"]*")/gu;
// A missing top-level file such as /favicon.ico or /robots.txt must not be
// answered with the SPA shell: browsers and crawlers would treat the HTML as
// the requested icon, manifest, or policy. HTML paths keep the SPA fallback.
const ROOT_STATIC_FILE_PATTERN = /^\/[^/]+\.[A-Za-z0-9]+$/u;

export function createWebHandler(
  root = resolve(import.meta.dir, "../dist"),
  options: WebHandlerOptions = {},
) {
  const distRoot = resolve(root);
  const indexPath = resolve(distRoot, "index.html");
  const previousAssetRoots = (options.previousAssetRoots ?? []).map((path) => resolve(path));
  // Normalize to a bare origin so nothing but scheme, host, and port can reach
  // the rendered HTML attribute.
  const publicOrigin =
    options.publicOrigin === undefined ? undefined : httpOrigin(options.publicOrigin);
  if (options.publicOrigin !== undefined && !publicOrigin) {
    throw new Error("publicOrigin must be an absolute http(s) URL");
  }
  const renderedPages = new Map<string, Promise<RenderedPage>>();
  const contentSecurity = options.contentSecurity;
  const currentSources = () => contentSecurity?.current() ?? null;
  // The frame host's own policy must leave agent HTML unrestricted (only
  // `sandbox` and `frame-ancestors`), so the console origin serves it only
  // when no Sites frame host exists. With one, this path is the SPA shell under
  // the strict policy; a tab opened before a Sites domain was configured
  // needs a reload to use it.
  const sameOriginFrameHost = () => !currentSources()?.htmlFrameHost;

  return async function webHandler(request: Request): Promise<Response> {
    const response = await routeRequest(request);
    if (options.noindex) response.headers.set("x-robots-tag", NOINDEX_ROBOTS_TAG);
    return response;
  };

  async function routeRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === DEMO_API_PREFIX || url.pathname.startsWith(`${DEMO_API_PREFIX}/`)) {
      return proxyDemoApi(request, url, options.demoApiProxy);
    }
    // The first page waits for the deployment's sources (bounded by the
    // loader's own timeout), so it gets the deployment's policy.
    if (contentSecurity?.ready) await contentSecurity.ready;
    if (
      url.pathname === SAME_ORIGIN_HTML_FRAME_HOST_PATH &&
      (request.method === "GET" || request.method === "HEAD") &&
      sameOriginFrameHost()
    ) {
      const frame = withShellSecurityHeaders(
        url.pathname,
        sameOriginHtmlFrameHostResponse(request.method),
      );
      // Office frames the console, so X-Frame-Options (which cannot name
      // Office's hosts) would block it there; frame-ancestors governs.
      frame.headers.delete("x-frame-options");
      return frame;
    }
    return withShellSecurityHeaders(url.pathname, await serveShell(request, url));
  }

  async function serveShell(request: Request, url: URL): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { allow: "GET, HEAD" },
      });
    }

    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    if (pathname === OFFICE_MANIFEST_PATH) {
      // The Excel add-in manifest names this deployment's own pages.
      const manifest = await opengeniOfficeManifest(
        publicOrigin ?? url.origin,
        options.officePublisher,
      );
      return new Response(request.method === "HEAD" ? null : manifest, {
        headers: {
          "content-type": "application/xml;charset=utf-8",
          "cache-control": REVALIDATE_CACHE_CONTROL,
        },
      });
    }
    // The public React demo is no longer part of the console image (it was
    // 33 MB of it); its old address answers 404 rather than the app shell.
    if (pathname === "/react-demo") {
      return new Response("Not Found", { status: 404 });
    }
    const staticPath = pathname.endsWith("/") ? `${pathname}index.html` : pathname;
    const requestedPath = safePath(distRoot, staticPath);
    if (!requestedPath) {
      return new Response("Bad Request", { status: 400 });
    }

    if (requestedPath === indexPath) {
      return serveShellIndex(request, REVALIDATE_CACHE_CONTROL);
    }
    const requestedFile = Bun.file(requestedPath);
    if (await requestedFile.exists()) {
      if (extname(requestedPath) === ".html") {
        return servePage(request, requestedPath, cacheControlFor(staticPath));
      }
      return serveFile(request, requestedPath, cacheControlFor(staticPath));
    }
    const previousAsset = await findPreviousAsset(requestedPath);
    if (previousAsset) {
      return serveFile(request, previousAsset.path, cacheControlFor(previousAsset.pathname));
    }
    if (
      pathname.startsWith("/assets/") ||
      pathname.startsWith("/react-demo/") ||
      pathname.startsWith("/office/") ||
      // Discovery documents (OAuth, OpenID, security.txt...) are machine-read:
      // the SPA shell with 200 makes MCP clients such as Claude give up on
      // OAuth discovery instead of trying the next well-known path.
      pathname.startsWith("/.well-known/") ||
      (ROOT_STATIC_FILE_PATTERN.test(pathname) && extname(pathname) !== ".html")
    ) {
      return new Response("Not Found", { status: 404 });
    }
    if (pathname === SETUP_ACCOUNT_PATH) {
      return serveShellIndex(request, "no-store", SETUP_ACCOUNT_RESPONSE_HEADERS);
    }
    if (SHARE_PAGE_PATH.test(pathname)) {
      return serveShellIndex(request, REVALIDATE_CACHE_CONTROL, SHARE_PAGE_RESPONSE_HEADERS);
    }
    return serveShellIndex(request, REVALIDATE_CACHE_CONTROL);
  }

  async function findPreviousAsset(
    requestedPath: string,
  ): Promise<{ path: string; pathname: string } | null> {
    if (previousAssetRoots.length === 0) return null;
    // Match on the normalized path inside this build's dist so only files under
    // a hashed asset directory can ever be answered from a previous build.
    const distRelative = relative(distRoot, requestedPath).split(sep).join("/");
    if (!HASHED_ASSET_DIRECTORIES.some((directory) => distRelative.startsWith(`${directory}/`))) {
      return null;
    }
    // A previous build only ever supplies code, styles and media, never a page.
    if (/\.html?$/i.test(distRelative)) return null;
    const pathname = `/${distRelative}`;
    for (const previousRoot of previousAssetRoots) {
      const candidate = safePath(previousRoot, pathname);
      if (candidate && (await Bun.file(candidate).exists())) return { path: candidate, pathname };
    }
    return null;
  }

  async function serveShellIndex(
    request: Request,
    cacheControl: string,
    extraHeaders?: HeadersInit,
  ): Promise<Response> {
    return servePage(request, indexPath, cacheControl, extraHeaders);
  }

  /**
   * An HTML page from the build: rendered once per policy generation with
   * its content hosting and link-preview URLs, and sent with its policy,
   * whose script hashes come from these exact bytes.
   */
  async function servePage(
    request: Request,
    path: string,
    cacheControl: string,
    extraHeaders?: HeadersInit,
  ): Promise<Response> {
    if (!(await Bun.file(path).exists())) {
      return new Response("Not Found", { status: 404 });
    }
    const generation = contentSecurity?.generation() ?? 0;
    let pending = renderedPages.get(path);
    const cached = pending ? await pending.catch(() => null) : null;
    if (!pending || !cached || cached.generation !== generation) {
      pending = renderPage(path, generation);
      renderedPages.set(path, pending);
      pending.catch(() => renderedPages.delete(path));
    }
    const page = await pending;
    // Every response gets its own style nonce, in the page and its policy.
    const nonce = createStyleNonce();
    const html = new TextEncoder().encode(page.text.replaceAll(STYLE_NONCE_PLACEHOLDER, nonce));
    const gzip =
      !request.headers.has("range") &&
      acceptsEncoding(request.headers.get("accept-encoding"), "gzip");
    const body = gzip ? Bun.gzipSync(html, { level: 6 }) : html;
    const headers = new Headers({
      ...Object.fromEntries(new Headers(extraHeaders)),
      "cache-control": cacheControl,
      "content-type": "text/html;charset=utf-8",
      "content-security-policy": page.policy.replaceAll(STYLE_NONCE_PLACEHOLDER, nonce),
      vary: "Accept-Encoding",
    });
    if (gzip) headers.set("content-encoding", "gzip");
    if (request.method === "HEAD") {
      headers.set("content-length", String(body.byteLength));
      return new Response(null, { headers });
    }
    return new Response(body, { headers });
  }

  async function renderPage(path: string, generation: number): Promise<RenderedPage> {
    const pathname = `/${relative(distRoot, path).split(sep).join("/")}`;
    const kind: PageKind = OFFICE_PAGE_PATH.test(pathname) ? "office" : "console";
    const sources = currentSources();
    let text = await Bun.file(path).text();
    // The two app documents read their content hosting at boot.
    if (path === indexPath || pathname === OFFICE_PANE_DOCUMENT) {
      text = withContentHosting(text, contentHostingFor(sources, publicOrigin));
    }
    if (path === indexPath && publicOrigin) text = withAbsoluteLinkPreviewUrls(text, publicOrigin);
    text = withStyleNonceBootstrap(text);
    return {
      text,
      policy: buildContentSecurityPolicy({
        kind,
        officePane: pathname === OFFICE_PANE_DOCUMENT,
        publicOrigin,
        sources,
        scriptHashes: inlineScriptHashes(text),
        styleNonce: STYLE_NONCE_PLACEHOLDER,
      }),
      generation,
    };
  }
}

/** Resolves root-relative link-preview URLs in the app shell against `origin`. */
export function withAbsoluteLinkPreviewUrls(html: string, origin: string): string {
  return html.replace(
    LINK_PREVIEW_URL_META,
    (_match, prefix: string, path: string) => `${prefix}${origin}${path}`,
  );
}

/**
 * The console's public browser origin: the web origin when the web app and API
 * use separate origins, otherwise the shared public origin. Anything that is
 * not an absolute http(s) URL leaves link-preview URLs relative.
 */
export function publicWebOriginFromEnvironment(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const configured = env.OPENGENI_WEB_BASE_URL?.trim() || env.OPENGENI_PUBLIC_BASE_URL?.trim();
  return configured ? httpOrigin(configured) : undefined;
}

function httpOrigin(value: string): string | undefined {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" || url.protocol === "http:" ? url.origin : undefined;
}

/**
 * Previous builds' asset roots from `OPENGENI_WEB_PREVIOUS_ASSET_ROOTS`, a
 * comma-separated list of directories, newest first. The Helm chart fills them
 * from the previous web images before the server starts.
 */
export function previousAssetRootsFromEnvironment(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return (env[PREVIOUS_ASSET_ROOTS_ENV] ?? "")
    .split(",")
    .map((path) => path.trim())
    .filter(Boolean);
}

/**
 * Whether `OPENGENI_WEB_NOINDEX` asks search engines not to index this
 * deployment (`true` or `1`, case-insensitive). Anything else leaves indexing
 * to the defaults.
 */
export function noindexFromEnvironment(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const value = env[NOINDEX_ENV]?.trim().toLowerCase();
  return value === "true" || value === "1";
}

/**
 * Where the web server reads the policy's external origins: the deployment's
 * own API (the Helm chart sets OPENGENI_WEB_CONTENT_SECURITY_API_URL to the
 * API service), or the public API origin. Never the demo proxy's upstream,
 * which may be another deployment.
 */
export function contentSecurityApiUrlFromEnvironment(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const value =
    env.OPENGENI_WEB_CONTENT_SECURITY_API_URL?.trim() || env.OPENGENI_PUBLIC_BASE_URL?.trim();
  if (!value || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : undefined;
}

function withShellSecurityHeaders(pathname: string, response: Response): Response {
  const framing = OFFICE_PAGE_PATH.test(pathname)
    ? OFFICE_FRAMING_HEADERS
    : CONSOLE_FRAMING_HEADERS;
  for (const [name, value] of Object.entries({ ...SHELL_SECURITY_HEADERS, ...framing })) {
    if (!response.headers.has(name)) response.headers.set(name, value);
  }
  return response;
}

async function proxyDemoApi(
  request: Request,
  incomingUrl: URL,
  options: DemoApiProxyOptions | undefined,
): Promise<Response> {
  if (!options) return new Response("Demo API proxy is not configured", { status: 404 });
  const suffix = incomingUrl.pathname.slice(DEMO_API_PREFIX.length);
  if (suffix !== "/healthz" && !suffix.startsWith("/v1/")) {
    return new Response("Not Found", { status: 404 });
  }
  // Opengeni API route segments never require percent encoding. Reject it so
  // a second URL parser cannot turn a double-encoded dot segment into a path
  // outside the admitted /v1 or /healthz surface.
  if (suffix.includes("%")) {
    return new Response("Bad Request", { status: 400 });
  }
  const origin = request.headers.get("origin");
  if (origin && origin !== incomingUrl.origin) {
    return new Response("Forbidden", { status: 403 });
  }

  const target = new URL(
    `${suffix}${incomingUrl.search}`,
    normalizedBaseUrl(options.targetBaseUrl),
  );
  const headers = new Headers(request.headers);
  stripHopByHopHeaders(headers);
  for (const name of [
    "authorization",
    "content-length",
    "forwarded",
    "host",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-port",
    "x-forwarded-proto",
    "x-opengeni-access-key",
    "x-real-ip",
  ]) {
    headers.delete(name);
  }
  for (const [name, value] of new Headers(options.credentialHeaders)) {
    headers.set(name, value);
  }
  // Bun's fetch transparently decodes compressed upstream responses. Ask for
  // the identity representation so the streamed body and response metadata
  // agree even before the defensive response-header normalization below.
  headers.set("accept-encoding", "identity");
  headers.set("x-forwarded-host", incomingUrl.host);
  headers.set("x-forwarded-proto", incomingUrl.protocol.slice(0, -1));

  const body = request.method === "GET" || request.method === "HEAD" ? undefined : request.body;
  try {
    const upstream = await (options.fetch ?? fetch)(target, {
      method: request.method,
      headers,
      ...(body ? { body } : {}),
      redirect: "manual",
      signal: request.signal,
    });
    const responseHeaders = new Headers(upstream.headers);
    stripHopByHopHeaders(responseHeaders);
    // A fetch implementation may retain the upstream representation headers
    // after transparently decoding its body. Forwarding those stale headers
    // makes browsers attempt a second decompression and fail before the SDK can
    // read even an ordinary JSON error response.
    if (request.method !== "HEAD") {
      responseHeaders.delete("content-encoding");
      responseHeaders.delete("content-length");
    }
    responseHeaders.set("cache-control", "no-store");
    return new Response(request.method === "HEAD" ? null : upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
  } catch {
    return new Response("Demo API upstream unavailable", { status: 502 });
  }
}

function stripHopByHopHeaders(headers: Headers): void {
  for (const name of headers.get("connection")?.split(",") ?? []) {
    const normalized = name.trim();
    if (HTTP_FIELD_NAME_PATTERN.test(normalized)) headers.delete(normalized);
  }
  for (const name of HOP_BY_HOP_HEADERS) headers.delete(name);
}

function normalizedBaseUrl(value: string): string {
  const normalized = value.endsWith("/") ? value : `${value}/`;
  const url = new URL(normalized);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("OPENGENI_DEMO_API_URL must use http or https");
  }
  return url.toString();
}

export function demoApiProxyFromEnvironment(
  env: Record<string, string | undefined> = process.env,
  readCredentialFile: (path: string) => string | undefined = readDemoCredentialFile,
): DemoApiProxyOptions | undefined {
  const targetBaseUrl = env.OPENGENI_DEMO_API_URL?.trim();
  if (!targetBaseUrl) return undefined;
  // Validate eagerly so a malformed deployment value fails at process startup
  // instead of turning each demo request into an unhandled URL exception.
  normalizedBaseUrl(targetBaseUrl);
  const credentialHeaders = new Headers();
  const apiKeyName = ["OPENGENI", "DEMO", "API", "KEY"].join("_");
  const accessKeyName = ["OPENGENI", "DEMO", "ACCESS", "KEY"].join("_");
  const credentialsDirectory = env.OPENGENI_DEMO_CREDENTIALS_DIR?.trim();
  const bearerValue =
    env[apiKeyName]?.trim() ||
    (credentialsDirectory
      ? readCredentialFile(resolve(credentialsDirectory, "api-key"))
      : undefined);
  const accessValue =
    env[accessKeyName]?.trim() ||
    (credentialsDirectory
      ? readCredentialFile(resolve(credentialsDirectory, "access-key"))
      : undefined);
  if (bearerValue) credentialHeaders.set("authorization", ["Bearer", bearerValue].join(" "));
  if (accessValue) credentialHeaders.set("x-opengeni-access-key", accessValue);
  return {
    targetBaseUrl,
    ...(bearerValue || accessValue ? { credentialHeaders } : {}),
  };
}

function readDemoCredentialFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

function safePath(root: string, pathname: string): string | null {
  const candidate = resolve(root, `.${pathname}`);
  return candidate === root || candidate.startsWith(`${root}${sep}`) ? candidate : null;
}

function cacheControlFor(pathname: string): string {
  if (pathname.startsWith("/assets/")) return IMMUTABLE_CACHE_CONTROL;
  if (extname(pathname) === ".html" || pathname === "/") return REVALIDATE_CACHE_CONTROL;
  return SHORT_CACHE_CONTROL;
}

async function serveFile(
  request: Request,
  path: string,
  cacheControl: string,
  extraHeaders?: HeadersInit,
): Promise<Response> {
  const source = Bun.file(path);
  if (!(await source.exists())) {
    return new Response("Not Found", { status: 404 });
  }
  const acceptsGzip =
    !request.headers.has("range") &&
    acceptsEncoding(request.headers.get("accept-encoding"), "gzip");
  const gzip = Bun.file(`${path}.gz`);
  const encoded = acceptsGzip && (await gzip.exists()) ? gzip : null;
  const body = encoded ?? source;
  const headers = new Headers({
    ...Object.fromEntries(new Headers(extraHeaders)),
    "cache-control": cacheControl,
    "content-type": source.type || "application/octet-stream",
    vary: "Accept-Encoding",
  });
  if (encoded) headers.set("content-encoding", "gzip");
  if (request.method === "HEAD") {
    headers.set("content-length", String(body.size));
    return new Response(null, { headers });
  }
  return new Response(body, { headers });
}

function acceptsEncoding(header: string | null, encoding: string): boolean {
  if (!header) return false;
  for (const entry of header.split(",")) {
    const segments = entry.trim().split(";");
    const name = segments[0]?.toLowerCase();
    if (name !== encoding.toLowerCase() && name !== "*") continue;
    const parameters = segments.slice(1);
    const quality = parameters
      .map((parameter) => parameter.trim())
      .find((parameter) => parameter.startsWith("q="));
    return quality ? Number(quality.slice(2)) > 0 : true;
  }
  return false;
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? DEFAULT_PORT);
  const hostname = process.env.HOST ?? DEFAULT_HOST;
  const server = Bun.serve({
    hostname,
    port,
    fetch: createWebHandler(undefined, {
      demoApiProxy: demoApiProxyFromEnvironment(),
      publicOrigin: publicWebOriginFromEnvironment(),
      officePublisher: officeManifestPublisherFromEnvironment(),
      previousAssetRoots: previousAssetRootsFromEnvironment(),
      noindex: noindexFromEnvironment(),
      contentSecurity: loadContentSecuritySources({
        apiBaseUrl: contentSecurityApiUrlFromEnvironment(),
      }),
    }),
  });
  // As a container's PID 1 the process gets no default SIGTERM action, so stop
  // explicitly: finish in-flight requests, bounded well inside the pod's grace.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS).unref();
      void server.stop().finally(() => process.exit(0));
    });
  }
  console.log(`Opengeni web listening on http://${hostname}:${port}`);
}
