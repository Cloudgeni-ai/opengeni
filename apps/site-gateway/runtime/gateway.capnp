# Self-hosted app runtime: the Sites gateway on open-source workerd
# (docs/self-hosted-app-runtime.md). The Helm chart's `appRuntime` runs it;
# hosted Opengeni runs the same code on Cloudflare from wrangler.toml.
#
#   workerd serve --experimental --directory-path=do-storage=/data gateway.capnp
#
# gateway-runner.capnp is the same gateway with APP_SERVER_RUNNER bound (app
# server code), given `--external-addr=runner=<runner service>:<port>`.
#
# Settings come from the process environment (the chart's Secret and values).
# The Worker Loader and on-disk Durable Objects need `--experimental`.
using Workerd = import "/workerd/workerd.capnp";

const gateway :Workerd.Config = (
  services = [
    (name = "main", worker = .gatewayWorker),
    (name = "internet", network = (allow = ["public", "private"])),
    (name = "do-storage", disk = (path = "/data", writable = true)),
  ],
  sockets = [ .httpSocket ],
);

# Behind the cluster's ingress, which terminates TLS and sets X-Forwarded-Proto.
const httpSocket :Workerd.Socket = (
  name = "http",
  address = "*:8080",
  http = (forwardedProtoHeader = "x-forwarded-proto"),
  service = "main",
);

const gatewayWorker :Workerd.Worker = (
  modules = [ (name = "gateway.js", esModule = embed "gateway.js") ],
  compatibilityDate = "2026-07-01",
  bindings = [
    (name = "ENVIRONMENT", text = "self-hosted"),
    (name = "SITES_DOMAIN", fromEnvironment = "SITES_DOMAIN"),
    (name = "API_ORIGIN", fromEnvironment = "API_ORIGIN"),
    (name = "APP_ORIGIN", fromEnvironment = "APP_ORIGIN"),
    (name = "GATEWAY_SECRET", fromEnvironment = "GATEWAY_SECRET"),
    (name = "GATEWAY_SECRET_PREVIOUS", fromEnvironment = "GATEWAY_SECRET_PREVIOUS"),
    (name = "CLIENT_IP_HEADER", fromEnvironment = "CLIENT_IP_HEADER"),
    (name = "FORCE_NOINDEX", fromEnvironment = "FORCE_NOINDEX"),
    (name = "LOGIN_ONLY", fromEnvironment = "LOGIN_ONLY"),
    (name = "ABUSE_EMAIL", fromEnvironment = "ABUSE_EMAIL"),
    (name = "SITE_DB", durableObjectNamespace = "SiteDatabase"),
    (name = "SITE_LIVE", durableObjectNamespace = "SiteLive"),
  ],
  durableObjectNamespaces = [
    (className = "SiteDatabase", uniqueKey = "opengeni-site-gateway-SiteDatabase", enableSql = true),
    (className = "SiteLive", uniqueKey = "opengeni-site-gateway-SiteLive", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "do-storage"),
);

const gatewayWorkerWithRunner :Workerd.Worker = (
  modules = [ (name = "gateway.js", esModule = embed "gateway.js") ],
  compatibilityDate = "2026-07-01",
  bindings = [
    (name = "ENVIRONMENT", text = "self-hosted"),
    (name = "SITES_DOMAIN", fromEnvironment = "SITES_DOMAIN"),
    (name = "API_ORIGIN", fromEnvironment = "API_ORIGIN"),
    (name = "APP_ORIGIN", fromEnvironment = "APP_ORIGIN"),
    (name = "GATEWAY_SECRET", fromEnvironment = "GATEWAY_SECRET"),
    (name = "GATEWAY_SECRET_PREVIOUS", fromEnvironment = "GATEWAY_SECRET_PREVIOUS"),
    (name = "CLIENT_IP_HEADER", fromEnvironment = "CLIENT_IP_HEADER"),
    (name = "FORCE_NOINDEX", fromEnvironment = "FORCE_NOINDEX"),
    (name = "LOGIN_ONLY", fromEnvironment = "LOGIN_ONLY"),
    (name = "ABUSE_EMAIL", fromEnvironment = "ABUSE_EMAIL"),
    (name = "SITE_DB", durableObjectNamespace = "SiteDatabase"),
    (name = "SITE_LIVE", durableObjectNamespace = "SiteLive"),
    (name = "APP_SERVER_RUNNER", service = "runner"),
    (name = "APP_SERVER_RUNNER_TOKEN", fromEnvironment = "APP_RUNNER_TOKEN"),
  ],
  durableObjectNamespaces = [
    (className = "SiteDatabase", uniqueKey = "opengeni-site-gateway-SiteDatabase", enableSql = true),
    (className = "SiteLive", uniqueKey = "opengeni-site-gateway-SiteLive", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "do-storage"),
);
