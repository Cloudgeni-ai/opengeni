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
# RUNNER_TOKEN is the token the gateway sends with each run (APP_RUNNER_TOKEN,
# the chart's runner-token Secret). CONTROL_KEY is the per-process key its
# supervisor uses to let it take runs once its memory is capped, and to stop
# new runs before a memory restart. The V8 flag caps each isolate's JS heap at
# 128 MB, the memory a hosted Worker gets, so a heap bomb stops V8 (and the
# supervisor restarts the runner) before it takes the whole pod's memory.
using Workerd = import "/workerd/workerd.capnp";

const runner :Workerd.Config = (
  services = [
    (name = "main", worker = .runnerWorker),
    (name = "gateway", external = (address = "127.0.0.1:8080", http = ())),
    (name = "no-network", network = (allow = [])),
  ],
  sockets = [ (name = "http", address = "*:8081", http = (), service = "main") ],
  v8Flags = ["--max-old-space-size=128"],
);

const runnerWorker :Workerd.Worker = (
  modules = [ (name = "runner.js", esModule = embed "runner.js") ],
  compatibilityDate = "2026-07-01",
  bindings = [
    (name = "LOADER", workerLoader = ()),
    (name = "GATEWAY", service = "gateway"),
    (name = "GATEWAY_HOST", fromEnvironment = "GATEWAY_HOST"),
    (name = "RUNNER_TOKEN", fromEnvironment = "APP_RUNNER_TOKEN"),
    (name = "CONTROL_KEY", fromEnvironment = "APP_RUNNER_CONTROL_KEY"),
  ],
  globalOutbound = "no-network",
);
