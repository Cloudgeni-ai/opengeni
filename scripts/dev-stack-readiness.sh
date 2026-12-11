# Readiness of the `bun run dev` application services, sourced by
# scripts/dev-stack.sh. Callers provide the service port variables,
# `dev_processes_running` (returns non-zero once a started service exited) and
# the global `failed_process_status`.

# A cold first start (empty caches, images and databases) can take several
# minutes on a laptop. Exited services still stop the launch immediately.
OPENGENI_DEV_READINESS_DEFAULT_TIMEOUT_SECONDS=600

stack_endpoint_names=()
stack_endpoint_urls=()
stack_unready=()

stack_endpoints() {
  stack_endpoint_names=("API" "control worker" "turn worker" "artifact materializer" "artifact outbox" "web")
  stack_endpoint_urls=(
    "http://127.0.0.1:${OPENGENI_API_PORT}/healthz"
    "http://127.0.0.1:${OPENGENI_WORKER_HTTP_PORT}/healthz"
    "http://127.0.0.1:${OPENGENI_TURN_WORKER_HTTP_PORT}/healthz"
    "http://127.0.0.1:${OPENGENI_ARTIFACT_MATERIALIZER_HTTP_PORT}/healthz"
    "http://127.0.0.1:${OPENGENI_ARTIFACT_OUTBOX_HTTP_PORT}/healthz"
    "http://127.0.0.1:${OPENGENI_WEB_PORT}/"
  )
}

# Prints why an endpoint is not ready; succeeds without output when it is.
stack_endpoint_problem() {
  local url="$1" timeout="$2" code status
  code="$(curl -sS -o /dev/null -m "$timeout" -w '%{http_code}' "$url" 2>/dev/null)" && status=0 || status=$?
  if [ "$status" -eq 0 ] && [ "${code:-0}" -ge 200 ] && [ "$code" -lt 400 ]; then
    return 0
  fi
  case "$status" in
  0) echo "answered HTTP ${code}" ;;
  7) echo "not accepting connections yet" ;;
  28) echo "no answer within ${timeout}s" ;;
  *) echo "request failed (curl exit ${status})" ;;
  esac
  return 1
}

# Fills stack_unready with "name: url (reason)" lines; succeeds when all are ready.
stack_http_ready() {
  local timeout="${STACK_PROBE_TIMEOUT:-1}" index problem
  stack_endpoints
  stack_unready=()
  for ((index = 0; index < ${#stack_endpoint_urls[@]}; index++)); do
    if ! problem="$(stack_endpoint_problem "${stack_endpoint_urls[$index]}" "$timeout")"; then
      stack_unready+=("${stack_endpoint_names[$index]}: ${stack_endpoint_urls[$index]} (${problem})")
    fi
  done
  [ "${#stack_unready[@]}" -eq 0 ]
}

print_stack_unready() {
  local line
  for line in ${stack_unready[@]+"${stack_unready[@]}"}; do
    echo "  - ${line}" >&2
  done
  echo "Each service logs to this terminal; see the output above from the services listed." >&2
}

stack_readiness_timeout_seconds() {
  local value="${OPENGENI_DEV_READINESS_TIMEOUT_SECONDS:-}"
  if [[ "$value" =~ ^[1-9][0-9]*$ ]]; then
    echo "$value"
    return
  fi
  if [ -n "$value" ]; then
    echo "Ignoring OPENGENI_DEV_READINESS_TIMEOUT_SECONDS=${value}: expected a whole number of seconds." >&2
  fi
  echo "$OPENGENI_DEV_READINESS_DEFAULT_TIMEOUT_SECONDS"
}

wait_for_stack_readiness() {
  local timeout started report_every next_report pending line
  timeout="$(stack_readiness_timeout_seconds)"
  started=$SECONDS
  report_every="${STACK_READINESS_REPORT_SECONDS:-30}"
  next_report=$((SECONDS + report_every))
  while ! STACK_PROBE_TIMEOUT=5 stack_http_ready; do
    if ! dev_processes_running; then
      return 1
    fi
    if [ $((SECONDS - started)) -ge "$timeout" ]; then
      echo "Opengeni dev stack did not become ready within ${timeout} seconds. Not ready:" >&2
      print_stack_unready
      echo "If this machine is just slow, raise OPENGENI_DEV_READINESS_TIMEOUT_SECONDS in .env. Stopping all processes." >&2
      failed_process_status=1
      return 1
    fi
    if [ "$SECONDS" -ge "$next_report" ]; then
      pending=""
      for line in ${stack_unready[@]+"${stack_unready[@]}"}; do
        pending="${pending:+${pending}, }${line%%:*}"
      done
      echo "Opengeni setup: still starting after $((SECONDS - started))s; waiting for ${pending}."
      next_report=$((SECONDS + report_every))
    fi
    sleep 0.5
  done
  echo "Opengeni dev stack ready: API, workers, artifact services, and web are reachable."
}

monitor_dev_stack() {
  local unhealthy_checks=0
  while dev_processes_running; do
    if STACK_PROBE_TIMEOUT=5 stack_http_ready; then
      unhealthy_checks=0
    else
      unhealthy_checks=$((unhealthy_checks + 1))
      # A slow probe under host load is not an outage, and process exits are
      # caught above. Stop only after about 2 minutes of continuous unreadiness.
      if [ "$unhealthy_checks" -ge 24 ]; then
        echo "Opengeni dev stack lost aggregate readiness. Stopping instead of leaving a partial stack running. Not ready:" >&2
        print_stack_unready
        failed_process_status=1
        return 1
      fi
    fi
    sleep 5
  done
  return 1
}
