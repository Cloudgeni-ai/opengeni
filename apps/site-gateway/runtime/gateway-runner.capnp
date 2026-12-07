# The self-hosted gateway (gateway.capnp) with app server code: its
# APP_SERVER_RUNNER binding reaches the runner (runner.capnp).
#
#   workerd serve --experimental --directory-path=do-storage=/data \
#     --external-addr=runner=<runner service>:<port> gateway-runner.capnp
using Workerd = import "/workerd/workerd.capnp";
using Gateway = import "gateway.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = Gateway.gatewayWorkerWithRunner),
    (name = "internet", network = (allow = ["public", "private"])),
    (name = "do-storage", disk = (path = "/data", writable = true)),
    (name = "runner", external = (address = "127.0.0.1:8081", http = ())),
  ],
  sockets = [ Gateway.httpSocket ],
);

