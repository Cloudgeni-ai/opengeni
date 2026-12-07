#!/usr/bin/env bash
# psql through the long-lived loadtest-tools pod (postgres:17 image with the
# loadtest-credentials Secret as env). Usage: psql_tools [psql args] (stdin ok)
ensure_tools_pod() {
  kubectl -n "$LOADTEST_NAMESPACE" apply -f "$HARNESS_DIR/k8s/tools.yaml" >/dev/null
  kubectl -n "$LOADTEST_NAMESPACE" wait --for=condition=Ready pod/loadtest-tools --timeout=300s >/dev/null
}
psql_tools() {
  kubectl -n "$LOADTEST_NAMESPACE" exec -i loadtest-tools -- psql "$@"
}
