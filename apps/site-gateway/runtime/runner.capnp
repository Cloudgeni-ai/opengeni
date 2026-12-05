# Self-hosted app server runner on open-source workerd
# (docs/self-hosted-app-runtime.md, src/runner.ts). Loads and runs app server
# code for the self-hosted gateway, in a pod of its own.
#
#   workerd serve --experimental --external-addr=gateway=<gateway service>:<port> runner.capnp
#
# No network: the runner Worker's only outbound is the gateway binding, and
# loaded code has none at all (`globalOutbound: null`); its HOST binding is
# the runner's own RunnerHost entrypoint. GATEWAY_HOST is the gateway's
# cluster-local Service name, the host the gateway's relay route requires.
using Workerd = import "/workerd/workerd.capnp";

const runner :Workerd.Config = (
  services = [
    (name = "main", worker = .runnerWorker),
    (name = "gateway", external = (address = "127.0.0.1:8080", http = ())),
    (name = "no-network", network = (allow = [])),
  ],
  sockets = [ (name = "http", address = "*:8081", http = (), service = "main") ],
);

const runnerWorker :Workerd.Worker = (
  modules = [ (name = "runner.js", esModule = embed "runner.js") ],
  compatibilityDate = "2026-07-01",
  bindings = [
    (name = "LOADER", workerLoader = ()),
    (name = "GATEWAY", service = "gateway"),
    (name = "GATEWAY_HOST", fromEnvironment = "GATEWAY_HOST"),
  ],
  globalOutbound = "no-network",
);
