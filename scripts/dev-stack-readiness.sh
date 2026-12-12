# Readiness of the `bun run dev` application services, sourced by
# scripts/dev-stack.sh. Callers provide the service port variables,
# `dev_processes_running` (returns non-zero once a started service exited) and
# the global `failed_process_status`.

# A cold first start (empty caches, images and databases) can take several
# minutes on a laptop. Exited services still stop the launch immediately.
OPENGENI_DEV_READINESS_DEFAULT_TIMEOUT_SECONDS=600

stack_endpoint_names=()
stack_endpoint_urls=()
# Per endpoint: why it was not ready when last probed ("" once ready).
stack_endpoint_problems=()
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

# Probes every endpoint once and fills stack_unready with "name: url (reason)"
# lines. Before each probe it checks the started processes and returns 2 as soon
# as one has exited. With a deadline (a $SECONDS value) as $1, each probe is
# capped to the time left. Endpoints the round reaches after the deadline are
# not probed: they keep the reason from their last probe, or count as not
# rechecked if that probe succeeded, so only a complete round reports ready.
# $SECONDS counts whole seconds, so the deadline second itself still gets a
# probe of up to 1 second: a wait never ends early and overruns by about a
# second at most. Returns 0 when every endpoint answered in this round.
stack_http_ready() {
  local timeout="${STACK_PROBE_TIMEOUT:-1}" deadline="${1:-}" index probe_timeout remaining problem
  stack_endpoints
  for ((index = 0; index < ${#stack_endpoint_urls[@]}; index++)); do
    if [ -z "${stack_endpoint_problems[$index]+set}" ]; then
      stack_endpoint_problems[index]="not checked yet"
    fi
    if ! dev_processes_running; then
      return 2
    fi
    probe_timeout="$timeout"
    if [ -n "$deadline" ]; then
      remaining=$((deadline - SECONDS))
      if [ "$remaining" -lt 0 ]; then
        stack_endpoint_problems[index]="${stack_endpoint_problems[$index]:-not rechecked before the deadline}"
        continue
      fi
      if [ "$remaining" -lt 1 ]; then
        remaining=1
      fi
      if [ "$remaining" -lt "$probe_timeout" ]; then
        probe_timeout="$remaining"
      fi
    fi
    if problem="$(stack_endpoint_problem "${stack_endpoint_urls[$index]}" "$probe_timeout")"; then
      stack_endpoint_problems[index]=""
    else
      stack_endpoint_problems[index]="$problem"
    fi
  done
  stack_unready=()
  for ((index = 0; index < ${#stack_endpoint_urls[@]}; index++)); do
    if [ -n "${stack_endpoint_problems[$index]}" ]; then
      stack_unready+=("${stack_endpoint_names[$index]}: ${stack_endpoint_urls[$index]} (${stack_endpoint_problems[$index]})")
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
  local timeout started deadline report_every next_report pending line status
  timeout="$(stack_readiness_timeout_seconds)"
  started=$SECONDS
  deadline=$((started + timeout))
  report_every="${STACK_READINESS_REPORT_SECONDS:-30}"
  next_report=$((SECONDS + report_every))
  stack_endpoint_problems=()
  while true; do
    STACK_PROBE_TIMEOUT=5 stack_http_ready "$deadline" && status=0 || status=$?
    if [ "$status" -eq 2 ] || ! dev_processes_running; then
      return 1
    fi
    if [ "$status" -eq 0 ]; then
      break
    fi
    if [ "$SECONDS" -gt "$deadline" ]; then
      stack_readiness_timed_out "$timeout"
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
    # A round that started after the deadline could not probe anything, so
    # report the last complete round instead.
    if [ "$SECONDS" -gt "$deadline" ]; then
      stack_readiness_timed_out "$timeout"
      return 1
    fi
  done
  echo "Opengeni dev stack ready: API, workers, artifact services, and web are reachable."
}

stack_readiness_timed_out() {
  echo "Opengeni dev stack did not become ready within $1 seconds. Not ready:" >&2
  print_stack_unready
  echo "If this machine is just slow, raise OPENGENI_DEV_READINESS_TIMEOUT_SECONDS in .env. Stopping all processes." >&2
  failed_process_status=1
}

stack_outage_stop() {
  echo "Opengeni dev stack lost aggregate readiness for $1 seconds. Stopping instead of leaving a partial stack running. Not ready:" >&2
  print_stack_unready
  failed_process_status=1
}

monitor_dev_stack() {
  # A slow probe under host load is not an outage, and process exits are caught
  # before every probe. Stop only after this many seconds of continuous
  # unreadiness; probes are capped to that budget, so stalled endpoints cannot
  # stretch it.
  local outage_limit="${STACK_MONITOR_OUTAGE_SECONDS:-120}" outage_started="" round_started status
  stack_endpoint_problems=()
  while dev_processes_running; do
    if [ -n "$outage_started" ] && [ "$SECONDS" -gt $((outage_started + outage_limit)) ]; then
      stack_outage_stop "$outage_limit"
      return 1
    fi
    round_started=$SECONDS
    STACK_PROBE_TIMEOUT=5 stack_http_ready $((${outage_started:-$round_started} + outage_limit)) &&
      status=0 || status=$?
    if [ "$status" -eq 2 ]; then
      return 1
    fi
    if [ "$status" -eq 0 ]; then
      outage_started=""
    else
      outage_started="${outage_started:-$round_started}"
      if [ "$SECONDS" -gt $((outage_started + outage_limit)) ]; then
        stack_outage_stop "$outage_limit"
        return 1
      fi
    fi
    sleep 5
  done
  return 1
}
