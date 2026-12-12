import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const SCRAPE_IDENTITY = "and on(namespace, release, environment, component, instance)";
const DEPLOYMENT_SCOPE =
  "namespace={{ .Release.Namespace | quote }},release={{ .Release.Name | quote }},environment={{ $environment | quote }}";

describe("turn-capacity Prometheus alerts", () => {
  test("describes the stuck-turn signal as physical attempt telemetry", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const start = template.indexOf("        - alert: OpenGeniTurnStuck\n");
    const end = template.indexOf("        - alert:", start + 1);
    expect(start).toBeGreaterThanOrEqual(0);
    const alert = template.slice(start, end);
    expect(alert).toContain(
      `opengeni_turn_oldest_no_progress_age_seconds{${DEPLOYMENT_SCOPE}} > 900`,
    );
    expect(alert).toContain("made no durable progress for over 15 minutes");
    expect(alert).toContain("tracks physical runAgentTurn attempts");
  });

  test("labels the complete rule group with exact deployment identity", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );

    const groupStart = template.indexOf("    - name: opengeni.rules\n");
    const rulesStart = template.indexOf("      rules:\n", groupStart);
    expect(groupStart).toBeGreaterThanOrEqual(0);
    expect(rulesStart).toBeGreaterThan(groupStart);
    expect(template.slice(groupStart, rulesStart)).toContain(`      labels:
        namespace: {{ .Release.Namespace | quote }}
        environment: {{ $environment | quote }}
        release: {{ .Release.Name | quote }}`);
  });

  test("alerts on provider-dispatch and first-byte p95 measured from the attempt start", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    for (const [name, milestone] of [
      ["OpenGeniTurnStartupProviderDispatchP95High", "provider_dispatch"],
      ["OpenGeniTurnStartupProviderDispatchP95Critical", "provider_dispatch"],
      ["OpenGeniTurnStartupFirstByteP95High", "first_byte"],
    ] as const) {
      const expression = alertExpression(template, name);
      // Time queued behind an earlier turn in the same chat is serialization,
      // not latency we can act on, so the cumulative clock never alerts.
      expect(expression).toContain("opengeni_turn_startup_since_attempt_start_seconds_bucket");
      expect(expression).not.toContain("opengeni_turn_startup_milestone_duration_seconds");
      expect(expression).toContain(`milestone="${milestone}"`);
      expect(expression).toContain("histogram_quantile(");
      expect(expression).toContain("turnStartupMinSamples");
      for (const selector of metricSelectors(expression)) {
        expect(selector).toContain(DEPLOYMENT_SCOPE);
      }
      expect(expression).not.toContain("sessionId");
      expect(expression).not.toContain("turnId");
    }
    expect(template).not.toContain("OpenGeniTurnStartupQueueP95High");
    expect(template).not.toContain("turnStartupQueueP95Seconds");
  });

  test("alerts on runnable prompts waiting, not prompts held behind an active turn", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const warning = ruleBlock(template, "alert", "OpenGeniTurnReadyPromptWaiting");
    const critical = ruleBlock(template, "alert", "OpenGeniTurnReadyPromptWaitingCritical");
    for (const name of [
      "OpenGeniTurnReadyPromptWaiting",
      "OpenGeniTurnReadyPromptWaitingCritical",
    ]) {
      const expression = alertExpression(template, name);
      expect(expression).toContain("opengeni_turns_queued_oldest_age_seconds");
      expect(expression).toContain('hold="ready"');
      expect(expression).not.toContain("behind_active_turn");
      for (const selector of metricSelectors(expression)) {
        expect(selector).toContain(DEPLOYMENT_SCOPE);
      }
    }
    expect(warning).toContain("> {{ $turnReadyPromptAgeSeconds }}");
    expect(warning).toContain("unless on()");
    expect(warning).toContain("> {{ $turnReadyPromptAgeCriticalSeconds }}");
    expect(warning).toContain("notification_policy: investigate");
    expect(critical).toContain("severity: critical");
    expect(critical).toContain("notification_policy: page");
    expect(critical).toContain("opengeni_turn_eligible_backlog");
    expect(template).toContain("{{- $turnReadyPromptAgeSeconds := int (default 60 ");
    expect(template).toContain("{{- $turnReadyPromptAgeCriticalSeconds := int (default 300 ");
    expect(template).toContain(
      "(le $turnReadyPromptAgeCriticalSeconds $turnReadyPromptAgeSeconds)",
    );
  });

  test("renders disjoint startup alert scopes for separate releases and environments", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const expression = alertExpression(template, "OpenGeniTurnStartupFirstByteP95High");
    const production = renderDeploymentScope(expression, {
      namespace: "opengeni-shared",
      release: "release-a",
      environment: "production",
    });
    const staging = renderDeploymentScope(expression, {
      namespace: "opengeni-shared",
      release: "release-b",
      environment: "staging",
    });

    expect(production).toContain(
      'namespace="opengeni-shared",release="release-a",environment="production"',
    );
    expect(production).not.toContain('release="release-b"');
    expect(staging).toContain(
      'namespace="opengeni-shared",release="release-b",environment="staging"',
    );
    expect(staging).not.toContain('environment="production"');
  });

  test("alerts when bounded logical turns terminate failed without first-byte availability", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const availability = alertExpression(template, "OpenGeniTurnStartupFirstByteAvailabilityLow");
    const latency = alertExpression(template, "OpenGeniTurnStartupFirstByteP95High");

    expect(availability).toContain("opengeni_turn_startup_milestone_duration_seconds_count");
    expect(availability).toContain('milestone="first_byte",outcome="completed"');
    expect(availability).toContain('milestone="first_byte",outcome="failed"');
    expect(availability).toContain('outcome=~"completed|failed"');
    expect(availability).not.toContain("opengeni_model_request_phases_total");
    expect(availability).toContain("or on(provider)");
    expect(availability).toContain("0 * sum by (provider)");
    expect(availability).toContain("turnStartupFirstByteAvailabilityRatio");
    expect(availability).toContain("turnStartupMinSamples");
    for (const selector of metricSelectors(availability)) {
      expect(selector).toContain(DEPLOYMENT_SCOPE);
    }
    expect(latency).toContain('milestone="first_byte",outcome="completed"');
    expect(latency).not.toContain('outcome="failed"');
    expect(latency).not.toContain("opengeni_model_request_phases_total");
  });

  test("alerts on actual SuperGrok valid-event idle timeout terminals", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const idleTimeout = alertExpression(template, "OpenGeniSuperGrokResponseStreamIdleTimeout");

    expect(idleTimeout).toContain('provider="supergrok-subscription"');
    expect(idleTimeout).toContain('phase="terminal"');
    expect(idleTimeout).toContain('outcome="timed_out"');
    expect(idleTimeout).not.toContain("requestId");
  });

  test("alerts on exact Modal provider loss even without an overdue backlog", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const expression = alertExpression(template, "OpenGeniModalProviderMissingBeforeCapture");
    expect(expression).toContain("opengeni_sandbox_provider_missing_before_capture_total");
    expect(expression).toContain('backend="modal"');
    expect(expression).toContain("increase(");
    expect(expression).toContain("[30m]) > 0");
    expect(expression).toContain("unless");
    expect(expression).toContain("offset 30m");
    expect(expression).toContain(
      `opengeni:sandbox_recovery_observations_recent:fresh_max{${DEPLOYMENT_SCOPE},kind="provider_missing_before_capture"}`,
    );
    expect(expression).not.toContain("opengeni:sandbox_rotation_backlog:fresh_max");
    for (const selector of metricSelectors(expression)) {
      expect(selector).toContain(DEPLOYMENT_SCOPE);
      expect(selector).not.toMatch(/workspace_id|session_id|sandbox_group_id|instance_id/);
    }
  });

  test("warns before provider expiry when a deadline rotation remains process-blocked", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const alert = template.slice(
      template.indexOf("        - alert: OpenGeniSandboxDeadlineProcessBlocked\n"),
      template.indexOf("        - alert: OpenGeniModalProviderMissingBeforeCapture\n"),
    );
    expect(alert).toContain(
      `opengeni:sandbox_rotation_backlog:fresh_max{${DEPLOYMENT_SCOPE},kind="process_blocked"} > 0`,
    );
    expect(alert).toContain("for: 10m");
    expect(alert).toContain("severity: warning");
    expect(alert).not.toContain("session_id");
  });

  test("warns on authorized Modal checkpoint fallback selection, not inferred restore success", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const expression = alertExpression(template, "OpenGeniModalCheckpointFallbackSelected");
    expect(expression).toContain("opengeni_sandbox_checkpoint_fallback_total");
    expect(expression).toContain('backend="modal",outcome=~"selected|selected_shared"');
    expect(expression).not.toContain("fresh_workspace");
    expect(expression).toContain("[30m]) > 0");
    expect(expression).toContain("unless");
    expect(expression).toContain("offset 30m");
    expect(expression).toContain(
      `opengeni:sandbox_recovery_observations_recent:fresh_max{${DEPLOYMENT_SCOPE},kind="checkpoint_fallback_selected"}`,
    );
    expect(expression).not.toContain("opengeni:sandbox_rotation_backlog:fresh_max");
    for (const selector of metricSelectors(expression)) {
      expect(selector).toContain(DEPLOYMENT_SCOPE);
      expect(selector).not.toMatch(/workspace_id|session_id|sandbox_group_id|instance_id/);
    }
    const alert = template.slice(
      template.indexOf("        - alert: OpenGeniModalCheckpointFallbackSelected\n"),
      template.indexOf("        - alert: OpenGeniModalFreshWorkspaceContinuity\n"),
    );
    expect(alert).toContain("severity: warning");
    expect(alert).toContain("Selection does not prove restoration succeeded.");
  });

  test("warns separately when a lost Modal group continues on an empty workspace", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const expression = alertExpression(template, "OpenGeniModalFreshWorkspaceContinuity");
    expect(expression).toContain('backend="modal",outcome="fresh_workspace"');
    expect(expression).toContain("[30m]) > 0");
    expect(expression).toContain("unless");
    expect(expression).toContain("offset 30m");
    expect(expression).toContain(
      `opengeni:sandbox_recovery_observations_recent:fresh_max{${DEPLOYMENT_SCOPE},kind="fresh_workspace_selected"}`,
    );
    for (const selector of metricSelectors(expression)) {
      expect(selector).toContain(DEPLOYMENT_SCOPE);
      expect(selector).not.toMatch(/workspace_id|session_id|sandbox_group_id|instance_id/);
    }
    const alert = template.slice(
      template.indexOf("        - alert: OpenGeniModalFreshWorkspaceContinuity\n"),
      template.indexOf("        - alert: OpenGeniSandboxCheckpointDeletionFailed\n"),
    );
    expect(alert).toContain("severity: warning");
    expect(alert).toContain("warned every group member");
  });

  test("shows fenced checkpoint growth at info level, separate from deletion failures", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const failed = alertExpression(template, "OpenGeniSandboxCheckpointDeletionFailed");
    expect(failed).toContain('state="delete_failed"');
    expect(failed).not.toContain("delete_fenced");
    const expression = alertExpression(template, "OpenGeniSandboxCheckpointDeletionFenced");
    const fenced = `opengeni:sandbox_checkpoint_artifacts:fresh_max{${DEPLOYMENT_SCOPE},state="delete_fenced"}`;
    // First sample (the backfill, or the first fence after a release that
    // reported no series) or growth over the last hour.
    const normalized = expression.replace(/\s+/g, " ");
    expect(normalized).toContain(
      `( ${fenced} > 0 unless max_over_time(${fenced}[1h] offset 1h) ) or`,
    );
    expect(normalized).toContain(`or ( ${fenced} > ${fenced} offset 1h )`);
    for (const selector of metricSelectors(expression)) {
      expect(selector).toContain(DEPLOYMENT_SCOPE);
    }
    const alert = ruleBlock(template, "alert", "OpenGeniSandboxCheckpointDeletionFenced");
    expect(alert).toContain("severity: info");
    expect(alert).toContain("list_fenced_sandbox_checkpoint_artifacts_v1");
    expect(alert).toContain("resolve_fenced_sandbox_checkpoint_artifacts_v1");
  });

  test("alerts on bounded runtime, tool, lifecycle, API, and recovery failures", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const expected = new Map([
      ["OpenGeniTurnFailureRatioHigh", ["opengeni_turns_total", 'outcome="failed"']],
      [
        "OpenGeniTurnRecoveryRatioHigh",
        [
          "opengeni_turn_recoveries_total",
          'cause!~"provider|route_change|organization_limit|customer_tool_server"',
        ],
      ],
      [
        "OpenGeniTurnWorkerDeathRecovered",
        ["opengeni_turn_worker_death_recoveries_total", 'outcome="recovering"'],
      ],
      [
        "OpenGeniTurnWorkerDeathRecoveryExhausted",
        ["opengeni_turn_worker_death_recoveries_total", 'outcome="exhausted"'],
      ],
      [
        "OpenGeniModelCallFailureRatioHigh",
        ["opengeni_model_calls_total", 'outcome="failed"', "sum by (provider)"],
      ],
      [
        "OpenGeniMcpStrictConnectFailed",
        [
          "opengeni_mcp_lifecycle_operations_total",
          'policy="strict"',
          'outcome=~"failed|refused_by_policy|auth_needed"',
          'origin!="customer"',
        ],
      ],
      [
        "OpenGeniCustomerMcpStrictConnectFailed",
        [
          "opengeni_mcp_lifecycle_operations_total",
          'origin="customer"',
          'policy="strict"',
          'outcome=~"failed|refused_by_policy|auth_needed"',
        ],
      ],
      [
        "OpenGeniCustomerMcpConnectFailureRatioHigh",
        [
          "opengeni_mcp_lifecycle_operations_total",
          'origin="customer"',
          'phase="connect"',
          'outcome!~"refused_by_policy|auth_needed"',
        ],
      ],
      [
        "OpenGeniCustomerMcpToolFailureRatioHigh",
        ["opengeni_mcp_tool_calls_total", 'origin="customer"', 'outcome!="rejected"'],
      ],
      [
        "OpenGeniMcpCloseFailed",
        ["opengeni_mcp_lifecycle_operations_total", 'phase="close"', 'outcome="failed"'],
      ],
      [
        "OpenGeniMcpBestEffortConnectFailureRatio",
        ["opengeni_mcp_lifecycle_operations_total", 'policy="best_effort"', 'outcome="failed"'],
      ],
      [
        "OpenGeniMcpToolFailureRatio",
        [
          "opengeni_mcp_tool_calls_total",
          'outcome=~"provider_declared_error|auth_needed|outcome_uncertain|timeout|thrown_transport_error|thrown_protocol_error"',
        ],
      ],
      ["OpenGeniMcpToolOutcomeUncertain", ["outcome_uncertain"]],
      ["OpenGeniCustomerMcpToolOutcomeUncertain", ['origin="customer"', "outcome_uncertain"]],
      [
        "OpenGeniNatsSubscriptionTerminated",
        ["opengeni_nats_subscription_terminations_total", "sum by (kind, recovery)"],
      ],
      ["OpenGeniHttp5xxRatioHigh", ["opengeni_http_requests_total", 'status=~"5.."']],
      [
        "OpenGeniCoreReadLatencyHigh",
        [
          "opengeni_http_request_duration_seconds_bucket",
          'method="GET"',
          'route=~"/v1/workspaces/:workspaceId|/v1/workspaces/:workspaceId/sessions|/v1/workspaces/:workspaceId/sessions/:id"',
        ],
      ],
    ]);

    for (const [alert, signals] of expected) {
      const expression = alertExpression(template, alert);
      for (const signal of signals)
        expect(expression, `${alert} missing ${signal}`).toContain(signal);
      for (const selector of metricSelectors(expression))
        expect(selector).toContain(DEPLOYMENT_SCOPE);
      expect(expression).not.toMatch(/workspace_id|session_id|turn_id|tool_name|server_id/);
      if (alert === "OpenGeniMcpToolFailureRatio") {
        expect(expression).not.toContain("cancelled");
      }
    }
    const bestEffort = alertExpression(template, "OpenGeniMcpBestEffortConnectFailureRatio");
    expect(bestEffort.match(/outcome!~"refused_by_policy\|auth_needed"/g)).toHaveLength(2);
    // Our MCP alerts count only servers we run. A series without an origin
    // label (an older worker during a rollout) still counts as ours.
    for (const alert of [
      "OpenGeniMcpStrictConnectFailed",
      "OpenGeniMcpBestEffortConnectFailureRatio",
      "OpenGeniMcpToolFailureRatio",
    ])
      for (const selector of metricSelectors(alertExpression(template, alert)))
        expect(selector, alert).toContain('origin!="customer"');
  });

  test("alerts on product-level failures users hit, with plain-language copy", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const expected = new Map([
      [
        "OpenGeniApiRouteRejectionsAbnormal",
        [
          "opengeni_http_requests_total",
          "opengeni_http_request_rejections_total",
          'reason!="agent_attempt_caller_stale"',
          'status=~"401|403|409|422"',
          "sum by (method, route, status)",
          "[1d] offset 30m",
          'route=~"/v1/[m]cp"',
        ],
      ],
      [
        "OpenGeniHandoffAttachRefused",
        [
          "opengeni_http_requests_total",
          '(browser|computer)-sessions/:[A-Za-z]+/attachments"',
          'status=~"4.."',
        ],
      ],
      [
        "OpenGeniInteractionOperationFailureRatio",
        [
          "opengeni_interaction_operations_total",
          'outcome=~"failed|denied|outcome_unknown"',
          'reason!~"destination_.+|locator_.+|invalid_action"',
        ],
      ],
      [
        "OpenGeniHandoffsExpiringUnanswered",
        ["opengeni_interaction_interventions_total", 'outcome="expired"'],
      ],
      [
        "OpenGeniConnectFailureRatio",
        ["opengeni_connect_attempts_total", 'state=~"failed|uncertain"'],
      ],
      [
        "OpenGeniIntegrationOAuthCallbackFailures",
        ["opengeni_integration_oauth_callbacks_total", 'outcome="failure"'],
      ],
      ["OpenGeniAgentToolErrorRatio", ["opengeni_agent_tool_calls_total", 'outcome="error"']],
      ["OpenGeniMachineConnectRejected", ["opengeni_machine_connect_total", 'outcome="denied"']],
      ["OpenGeniAttachedBrowserUnavailable", ["opengeni_attached_browser_unavailable_total"]],
      [
        "OpenGeniApiMissingPermissionSpike",
        ["opengeni_http_request_rejections_total", 'reason=~"permission:.+"'],
      ],
    ]);
    for (const [alert, signals] of expected) {
      const expression = alertExpression(template, alert);
      for (const signal of signals)
        expect(expression, `${alert} missing ${signal}`).toContain(signal);
      for (const selector of metricSelectors(expression))
        expect(selector, `${alert} selector is not deployment-scoped`).toContain(DEPLOYMENT_SCOPE);
      // Group only by bounded labels; route templates may name `:workspaceId`.
      for (const grouping of expression.matchAll(/(?:by|on) \(([^)]*)\)/g))
        expect(grouping[1]).not.toMatch(/workspace|account|subject|session|user|tool_name/i);
      const block = ruleBlock(template, "alert", alert);
      expect(block).toContain("severity: warning");
      for (const annotation of [
        "summary:",
        "headline:",
        "user_impact:",
        "next_step:",
        "description:",
      ])
        expect(block, `${alert} missing ${annotation}`).toContain(`            ${annotation}`);
      expect(block, `${alert} misspells the brand`).not.toMatch(
        /^ {12}(summary|headline|user_impact|next_step|description|action|value):.*\bOpenGeni\b/m,
      );
    }
    // Email sign-in refusals are abuse protection: every rejection selector
    // (both arms, numerators and baselines) leaves that one route out.
    const routeRejections = [
      ...alertExpression(template, "OpenGeniApiRouteRejectionsAbnormal").matchAll(
        /opengeni_http_request_rejections_total\{(.*?)\}\[/g,
      ),
    ].map((match) => match[1] ?? "");
    expect(routeRejections).toHaveLength(7);
    for (const selector of routeRejections)
      expect(selector).toEndWith(
        'reason!="agent_attempt_caller_stale",route!="/v1/auth/sign-in/email"',
      );
  });

  test("alerts on release-owned turn-worker restarts and crash loops", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );

    for (const [alert, threshold] of [
      ["OpenGeniTurnWorkerRestarted", "> 0"],
      ["OpenGeniTurnWorkerCrashLoop", "> 1"],
    ] as const) {
      const expression = alertExpression(template, alert);
      expect(expression).toContain("kube_pod_container_status_restarts_total");
      expect(expression).toContain("kube_pod_labels");
      expect(expression).toContain("label_app_kubernetes_io_instance={{ .Release.Name | quote }}");
      expect(expression).toContain('label_app_kubernetes_io_component="worker-turns"');
      expect(expression).toContain("* on(namespace, pod) group_left()");
      expect(expression).toContain(threshold);
      expect(expression).not.toMatch(/workspace_id|session_id|turn_id|attempt_id/);
    }
  });

  test("scopes streaming alerts to the exact deployment", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    for (const alert of [
      "OpenGeniModelRequestPreDispatchP95High",
      "OpenGeniModelProviderTtftRegression",
      "OpenGeniEventAppendLatencyHigh",
      "OpenGeniEventPublishLatencyHigh",
    ]) {
      for (const selector of metricSelectors(alertExpression(template, alert))) {
        expect(selector).toContain(DEPLOYMENT_SCOPE);
      }
    }
  });

  test("never alerts on absolute provider TTFT; judges each provider against its own baseline on its response start where reported", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    expect(template).not.toContain("OpenGeniStreamingFirstTokenSlow");
    expect(template).not.toMatch(/- alert:[^\n]*\n\s+expr:[^\n]*opengeni_stream_ttft_seconds/);

    const recent = recordExpression(template, "opengeni:model_provider_ttft_seconds:p90_30m");
    const baseline = recordExpression(
      template,
      "opengeni:model_provider_ttft_seconds:p90_24h_baseline",
    );
    for (const expression of [recent, baseline]) {
      expect(expression).toContain("histogram_quantile(0.9, sum by (le, provider)");
      expect(expression).toContain("opengeni_model_provider_ttft_seconds_bucket");
      expect(expression).toContain('content="any"');
      for (const selector of metricSelectors(expression)) {
        expect(selector).toContain(DEPLOYMENT_SCOPE);
      }
    }
    expect(recent).toContain("[30m]");
    // The baseline excludes the window being judged.
    expect(baseline).toContain("[24h] offset 30m");
    expect(
      recordExpression(template, "opengeni:model_provider_ttft_requests:24h_baseline"),
    ).toContain("[24h] offset 30m");

    // Response start (headers or the first socket event) for providers that
    // report it: the provider accepted the request, before request shape counts.
    const headersRecent = recordExpression(
      template,
      "opengeni:model_provider_headers_seconds:p90_30m",
    );
    const headersBaseline = recordExpression(
      template,
      "opengeni:model_provider_headers_seconds:p90_24h_baseline",
    );
    for (const expression of [headersRecent, headersBaseline]) {
      expect(expression).toContain("histogram_quantile(0.9, sum by (le, provider)");
      expect(expression).toContain("opengeni_model_request_phase_duration_seconds_bucket");
      expect(expression).toContain('phase="headers"');
      for (const selector of metricSelectors(expression)) {
        expect(selector).toContain(DEPLOYMENT_SCOPE);
      }
    }
    expect(headersRecent).toContain("[30m]");
    expect(headersBaseline).toContain("[24h] offset 30m");
    expect(
      recordExpression(template, "opengeni:model_provider_headers_requests:24h_baseline"),
    ).toContain("[24h] offset 30m");

    // Every regression-signal series makes the same per-provider choice from the
    // headers baseline, so a window is never judged against the other signal.
    for (const name of [
      "opengeni:model_provider_regression_signal_seconds:p90_30m",
      "opengeni:model_provider_regression_signal_seconds:p90_24h_baseline",
      "opengeni:model_provider_regression_signal_requests:30m",
      "opengeni:model_provider_regression_signal_requests:24h_baseline",
    ]) {
      const expression = recordExpression(template, name);
      expect(expression).toContain('"signal", "headers"');
      expect(expression).toContain('"signal", "first_content"');
      expect(expression).toContain(
        `unless on(provider) (opengeni:model_provider_headers_requests:24h_baseline{${DEPLOYMENT_SCOPE}} > 0)`,
      );
    }

    const regression = ruleBlock(template, "alert", "OpenGeniModelProviderTtftRegression");
    expect(regression).not.toContain("opengeni:model_provider_ttft_");
    expect(regression).toContain(
      "> {{ $providerTtftRegressionRatio }} * opengeni:model_provider_regression_signal_seconds:p90_24h_baseline",
    );
    expect(regression).toContain("> {{ $providerTtftRegressionFloorSeconds }}");
    expect(regression).toContain(">= {{ $providerTtftRecentMinSamples }}");
    expect(regression).toContain(">= {{ $providerTtftBaselineMinSamples }}");
    // Our own saturation is attributed to us first.
    expect(regression).toContain("unless on()");
    expect(regression).toContain("opengeni_model_request_pre_dispatch_seconds_bucket");
    expect(regression).toContain("severity: warning");
    expect(regression).toContain("notification_policy: investigate");
    expect(regression).toContain(
      "runbook_url: https://github.com/Cloudgeni-ai/opengeni/blob/main/docs/launch-monitoring.md",
    );
  });

  test("tiers attempt preparation latency tightly and without duplicate incidents", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const warning = ruleBlock(template, "alert", "OpenGeniTurnStartupProviderDispatchP95High");
    const critical = ruleBlock(template, "alert", "OpenGeniTurnStartupProviderDispatchP95Critical");
    const preDispatch = ruleBlock(template, "alert", "OpenGeniModelRequestPreDispatchP95High");

    expect(warning).toContain("> {{ $turnStartupProviderDispatchP95Seconds }}");
    expect(warning).toContain("unless on()");
    expect(warning).toContain("> {{ $turnStartupProviderDispatchCriticalP95Seconds }}");
    expect(warning).toContain("notification_policy: investigate");
    expect(critical).toContain("> {{ $turnStartupProviderDispatchCriticalP95Seconds }}");
    expect(critical).toContain("severity: critical");
    expect(critical).toContain("notification_policy: page");
    expect(critical).toContain('milestone="provider_dispatch"');
    expect(preDispatch).toContain("opengeni_model_request_pre_dispatch_seconds_bucket");
    expect(preDispatch).toContain("> {{ $modelRequestPreDispatchP95Seconds }}");
    expect(preDispatch).toContain(">= {{ $modelRequestMinSamples }}");
    // The first action names the per-stage split, not a guess at the cause.
    expect(preDispatch).toContain("opengeni_model_request_pre_dispatch_stage_seconds");
    for (const block of [warning, critical, preDispatch]) {
      expect(block).toContain("action:");
      expect(block).toContain(
        "runbook_url: https://github.com/Cloudgeni-ai/opengeni/blob/main/docs/launch-monitoring.md",
      );
      for (const selector of metricSelectors(block)) {
        expect(selector).toContain(DEPLOYMENT_SCOPE);
      }
    }
    expect(template).toContain("{{- $turnStartupProviderDispatchP95Seconds := int (default 20 ");
    expect(template).toContain(
      "(le $turnStartupProviderDispatchCriticalP95Seconds $turnStartupProviderDispatchP95Seconds)",
    );
  });

  test("describes dispatch latency as attempt preparation, excluding queue and capacity waits", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    for (const name of [
      "OpenGeniTurnStartupProviderDispatchP95High",
      "OpenGeniTurnStartupProviderDispatchP95Critical",
    ]) {
      const dispatch = ruleBlock(template, "alert", name);
      expect(dispatch).toContain("start of the turn attempt");
      expect(dispatch).toContain("time behind an earlier turn");
      expect(dispatch).toContain("capacity waits");
      expect(dispatch).toContain("opengeni_turn_startup_phase_duration_seconds");
      expect(dispatch).toContain("opengeni_model_request_pre_dispatch_stage_seconds");
      expect(dispatch).toContain("Do not subtract histogram quantiles");
    }
  });

  test("alerts from durable model-aware compaction lifecycle instead of a static token guess", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const expression = alertExpression(template, "OpenGeniCompactionNotFiring");

    expect(expression).toContain("opengeni_context_compaction_oldest_pending_age_seconds");
    expect(expression).toContain("opengeni_context_compaction_monitor_fresh");
    expect(expression).toContain("on(namespace, release, environment, component, instance)");
    expect(expression).toContain("> 900");
    expect(expression).not.toContain("opengeni_model_input_tokens_bucket");
    expect(expression).not.toContain("opengeni_context_compaction_last_event_timestamp_seconds");
    expect(expression).not.toContain("150000");
    for (const selector of metricSelectors(expression)) {
      expect(selector).toContain(DEPLOYMENT_SCOPE);
      expect(selector).toContain('component="worker-control"');
    }
  });

  test("requires complete fresh ready-worker telemetry before global MAX queue records", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const freshness = recordExpression(template, "opengeni:turn_capacity_monitor:fresh");
    const saturation = alertExpression(template, "OpenGeniTurnSlotsSaturated");
    expect(saturation.split(SCRAPE_IDENTITY)).toHaveLength(4);
    expect(freshness).toContain("min(opengeni_turn_capacity_monitor_fresh");
    expect(freshness).toContain(
      "time() - min(opengeni_turn_capacity_monitor_last_success_timestamp_seconds",
    );
    expect(freshness).toContain("< 60");
    expect(freshness).toContain("min(up{");
    expect(freshness).toContain("and on(namespace, release, instance)");
    expect(freshness).toContain("kube_deployment_status_replicas_available");
    expect(freshness).toContain('deployment="{{ $fullName }}-worker-turns"');
    for (const gauge of [
      "opengeni_turn_eligible_backlog",
      "opengeni_turn_eligible_backlog_oldest_age_seconds",
    ]) {
      const expression = recordExpression(
        template,
        `${gauge.replace("opengeni_", "opengeni:")}:fresh_max`,
      );
      expect(expression.trimStart()).toStartWith(`max(${gauge}{`);
      expect(expression).toContain("opengeni:turn_capacity_monitor:fresh");
      expect(expression).not.toContain(`sum(${gauge}`);
      expect(freshness).toContain(gauge);
    }
    for (const expression of [freshness, saturation]) {
      expect(expression).not.toContain("vector(0)");
    }
  });

  test("detects the worst stale or missing expected turn-worker monitor", async () => {
    const [ruleTemplate, monitorTemplate] = await Promise.all([
      readFile(new URL("../templates/prometheusrule.yaml", import.meta.url), "utf8"),
      readFile(new URL("../templates/servicemonitor.yaml", import.meta.url), "utf8"),
    ]);
    const stale = recordExpression(ruleTemplate, "opengeni:turn_capacity_monitor:fresh");
    expect(alertExpression(ruleTemplate, "OpenGeniTurnCapacityMonitorStale")).toContain(
      "absent(opengeni:turn_capacity_monitor:fresh",
    );

    expect(stale).toContain("min(opengeni_turn_capacity_monitor_fresh");
    expect(stale).toContain(
      "time() - min(opengeni_turn_capacity_monitor_last_success_timestamp_seconds",
    );
    expect(stale).toContain("min(up{namespace=");
    expect(stale).toContain('opengeni_workload_component="worker-turns"');
    expect(stale).toContain("count(opengeni_turn_capacity_monitor_fresh");
    expect(stale).not.toContain("max(opengeni_turn_capacity_monitor_fresh");
    // MIN catches the worst old sample; MAX is used only to reject clocks more
    // than five seconds in the future, never to mask an old replica.
    expect(stale).toContain(
      "time() - max(opengeni_turn_capacity_monitor_last_success_timestamp_seconds",
    );
    expect(stale).toContain(">= -5");
    expect(monitorTemplate).toContain(
      "sourceLabels: [__meta_kubernetes_service_label_app_kubernetes_io_component]\n" +
        "          targetLabel: opengeni_workload_component",
    );
  });

  test("makes launch queue tiers prompt, sustained and mutually exclusive", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const warning = ruleBlock(template, "alert", "OpenGeniTurnEligibleBacklogOld");
    const critical = ruleBlock(template, "alert", "OpenGeniTurnEligibleBacklogCritical");
    const saturation = ruleBlock(template, "alert", "OpenGeniTurnSlotsSaturated");
    const ceiling = ruleBlock(template, "alert", "OpenGeniTurnWorkersAtScalingCeiling");
    expect(warning).toContain("> 30");
    expect(warning).toContain("unless\n");
    expect(warning).toContain("> 120");
    expect(warning).toContain("for: 1m");
    expect(warning).toContain("notification_policy: investigate");
    expect(critical).toContain("> 120");
    expect(critical).toContain("for: 30s");
    expect(critical).toContain("notification_policy: page");
    for (const early of [saturation, ceiling]) {
      expect(early).toContain("unless on()");
      expect(early).toContain("opengeni:turn_eligible_backlog_oldest_age_seconds:fresh_max");
      expect(early).toContain("> 30");
      expect(early).toContain("for: 1m");
    }
    expect(saturation).toContain("kube_horizontalpodautoscaler_spec_max_replicas");
    expect(ceiling).toContain("deriv(opengeni:turn_eligible_backlog:fresh_max");
    expect(ceiling).toContain("[2m]) > 0");
    for (const name of [
      "OpenGeniTurnEligibleBacklogOld",
      "OpenGeniTurnEligibleBacklogCritical",
      "OpenGeniTurnSlotsSaturated",
      "OpenGeniTurnCapacityMonitorStale",
      "OpenGeniTurnWorkerPodPending",
      "OpenGeniTurnWorkersAtScalingCeiling",
    ]) {
      const block = ruleBlock(template, "alert", name);
      expect(block).toContain("action:");
      expect(block).toContain(
        "runbook_url: https://github.com/Cloudgeni-ai/opengeni/blob/main/docs/launch-monitoring.md",
      );
      expect(block).not.toContain("vector(0)");
    }
    expect(critical).toContain("legacy video/retry");
    // Worker rollouts leave a new or draining pod unreported for a minute or
    // two; only sustained blindness is worth a warning.
    expect(ruleBlock(template, "alert", "OpenGeniTurnCapacityMonitorStale")).toContain("for: 5m");
  });

  test("scopes sustained Pending worker alerts to the exact release, not every Pod", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const block = ruleBlock(template, "alert", "OpenGeniTurnWorkerPodPending");
    expect(block).toContain('phase="Pending"');
    expect(block).toContain("label_app_kubernetes_io_instance={{ .Release.Name | quote }}");
    expect(block).toContain('label_app_kubernetes_io_component="worker-turns"');
    expect(block).toContain("* on(namespace, pod) group_left()");
    expect(block).toContain("for: 2m");
  });

  test("alerts on one overdue durable recovery only while its global projection is fresh", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const backlog = alertExpression(template, "OpenGeniSessionRecoveryBacklogStale");
    const stale = alertExpression(template, "OpenGeniSessionRecoveryMonitorStale");
    const block = ruleBlock(template, "alert", "OpenGeniSessionRecoveryBacklogStale");

    // The age of the single oldest session past its recorded backoff, never
    // the backlog size: sessions sleeping in Retry-After/connectivity backoff
    // are scheduled, and sustained 429s must not page.
    expect(backlog).toContain("opengeni_session_recovery_oldest_overdue_seconds");
    expect(backlog).not.toContain("opengeni_session_recovery_backlog");
    expect(backlog).not.toContain("opengeni_session_recovery_scheduled");
    expect(backlog.trimEnd()).toEndWith(") > 300");
    expect(block).toContain("for: 5m");
    expect(block).toContain("more than 10 minutes past its recovery due time");
    expect(backlog).toContain("opengeni_session_recovery_monitor_fresh");
    expect(backlog.split(SCRAPE_IDENTITY)).toHaveLength(3);
    expect(backlog.trimStart()).toStartWith("max by (state) (");
    expect(backlog).not.toContain("and on()");
    expect(backlog).toContain('component="worker-control"');
    expect(backlog).not.toMatch(/session_id|workspace_id|attempt_id/);
    expect(stale).toContain("absent(opengeni_session_recovery_monitor_fresh");
    expect(stale).toContain("min(opengeni_session_recovery_monitor_fresh");
    expect(stale).toContain(
      "time() - min(opengeni_session_recovery_monitor_last_success_timestamp_seconds",
    );
    expect(stale).not.toContain("max(opengeni_session_recovery_monitor_fresh");
    expect(stale).not.toContain(
      "max(opengeni_session_recovery_monitor_last_success_timestamp_seconds",
    );
    for (const expression of [backlog, stale]) {
      for (const selector of metricSelectors(expression)) {
        expect(selector).toContain(DEPLOYMENT_SCOPE);
      }
    }
  });

  test("fences the complete OpenSandbox failure catalog to the selected backend", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    expect(template).toContain("{{- if $opensandboxEnabled }}");

    const expected = new Map([
      [
        "OpenGeniOpenSandboxApiThrottled",
        [
          "opengeni_sandbox_provider_api_throttles_total",
          'rest_client_requests_total{namespace="opensandbox-system",code="429"}',
        ],
      ],
      [
        "OpenGeniOpenSandboxTtlRenewalFailed",
        ["opengeni_sandbox_ttl_renewals_total", 'outcome="failed"'],
      ],
      [
        "OpenGeniOpenSandboxPoolDepleted",
        [
          "opensandbox_pool_status_available",
          "opensandbox_pool_spec_buffer_min",
          "opensandbox_pool_spec_pool_max",
        ],
      ],
      [
        "OpenGeniOpenSandboxInventoryStale",
        [
          `opengeni_sandbox_inventory_refresh_timestamp_seconds{${DEPLOYMENT_SCOPE},domain="opensandbox_kubernetes"}`,
        ],
      ],
      [
        "OpenGeniOpenSandboxPodPending",
        [`opengeni:opensandbox_workload_pods:fresh_max{${DEPLOYMENT_SCOPE},condition="pending"}`],
      ],
      [
        "OpenGeniOpenSandboxImagePullFailed",
        [
          `opengeni:opensandbox_workload_pods:fresh_max{${DEPLOYMENT_SCOPE},condition="image_pull"}`,
        ],
      ],
      [
        "OpenGeniOpenSandboxControllerError",
        [
          "controller_runtime_reconcile_errors_total",
          "opensandbox-controller-manager",
          "kube_pod_container_status_restarts_total",
        ],
      ],
      [
        "OpenGeniOpenSandboxCapacityExhausted",
        [
          `opengeni:opensandbox_workload_pods:fresh_max{${DEPLOYMENT_SCOPE},condition="unschedulable"}`,
        ],
      ],
      ["OpenGeniOpenSandboxCleanupStuck", ["opengeni:opensandbox_cleanup_stuck:fresh_max"]],
      [
        "OpenGeniOpenSandboxExpirationOverdue",
        ["opengeni:opensandbox_expiration_overdue:fresh_max"],
      ],
    ]);

    for (const [alert, signals] of expected) {
      const expression = alertExpression(template, alert);
      for (const signal of signals)
        expect(expression, `${alert} missing ${signal}`).toContain(signal);
      expect(expression).not.toMatch(/workspace_id|session_id|sandbox_id|attempt_id/);
    }
    expect(template).toContain(
      "The pinned controller metrics endpoint reports reconcile errors; Kubernetes readiness and restart truth remain independent backstops.",
    );
    expect(template).not.toMatch(/opensandbox_batchsandbox_(?:status|deletion|finalizer|spec)/);
  });
});

describe("prompt-cache prefix Prometheus alerts", () => {
  test("read the per-call warm-miss classification, not a hit ratio", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const changed = alertExpression(template, "OpenGeniPromptCachePrefixChanged");
    // A release that edits model-facing text is release_changed and must not
    // page; only a change within one deployment is a defect.
    expect(changed).toContain('class=~"tools_changed|system_changed"');
    expect(changed).not.toContain("release_changed");
    expect(changed).toContain("[24h])) >= 5");
    const history = alertExpression(template, "OpenGeniPromptCacheHistoryRewriteLossHigh");
    expect(history).toContain('class=~"history_rewritten|thinking_dropped"');
    expect(history).toContain("opengeni_model_cached_tokens_total");
    expect(history).toContain(") > 0.02");
    // One busy chat must be enough: a rewrite that hits a provider with few
    // chats still has to alert.
    expect(history).toContain("[6h])) >= 1000000");
    const blind = alertExpression(template, "OpenGeniPromptCacheDiagnosticsBlind");
    expect(blind).toContain('class="unobserved"');
    expect(blind).toContain(") > 0.5");
    for (const expression of [changed, history, blind]) {
      expect(expression).not.toContain("cache_hit_ratio");
      for (const selector of metricSelectors(expression)) {
        expect(selector).toContain(DEPLOYMENT_SCOPE);
      }
    }
  });
});

describe("Codex pool Prometheus alerts", () => {
  test("cache telemetry alerts distinguish missing fields from absent usage, not counter skew", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );
    const expression = alertExpression(template, "OpenGeniCodexPromptCacheTelemetryMissing");
    // HTTP-200 headers can arrive before streamed usage, or the stream can fail
    // without usage. These counters are not a matched numerator/denominator.
    // Explicit missing fields alert even while other calls report, but only
    // from 3 calls and over 5% of calls that reported usage: one call never
    // pages. A call with no usage at all (status="no_usage") is neither a
    // missing field nor a usage observation. Absent usage must alert on
    // active traffic but never on an idle provider.
    const usage = `opengeni_model_cache_read_telemetry_total{${DEPLOYMENT_SCOPE},provider="codex-subscription"`;
    expect(expression.replace(/\s+/g, " ").trim()).toBe(
      `( sum(increase(${usage},status="missing"}[30m])) >= 3 ` +
        `and on() sum(increase(${usage},status="missing"}[30m])) ` +
        `/ clamp_min(sum(increase(${usage},status=~"reported|missing"}[30m])), 1) > 0.05 ) ` +
        `or ( sum(increase(opengeni_model_calls_total{${DEPLOYMENT_SCOPE},provider="codex-subscription",outcome="completed"}[30m])) >= 20 ` +
        `and on() (sum(rate(${usage},status=~"reported|missing"}[30m])) or vector(0)) == 0 )`,
    );
  });

  test("deduplicates low-pool counters by deployment and workspace", async () => {
    const template = await readFile(
      new URL("../templates/prometheusrule.yaml", import.meta.url),
      "utf8",
    );

    for (const alertName of [
      "OpenGeniCodexCredentialPoolEmpty",
      "OpenGeniCodexCredentialPoolSingle",
    ]) {
      const expression = alertExpression(template, alertName);
      expect(expression).toContain(
        "sum by (namespace, release, environment, component, workspace_key)",
      );
      expect(expression).not.toContain("pod");
      expect(expression).not.toContain("instance");
      for (const selector of metricSelectors(expression)) {
        expect(selector).toContain(DEPLOYMENT_SCOPE);
      }
    }

    expect(template).toContain('Workspace pool {{ "{{ $labels.workspace_key }}" }} observed zero');
    expect(template).toContain(
      'Workspace pool {{ "{{ $labels.workspace_key }}" }} observed exactly one',
    );
  });
});

function ruleBlock(template: string, kind: "record" | "alert", name: string): string {
  const start = template.indexOf(`        - ${kind}: ${name}\n`);
  if (start < 0) throw new Error(`Missing ${kind} ${name}`);
  const remainder = template.slice(start + 1);
  const next = remainder.search(/\n        - (?:alert|record):/);
  return next < 0 ? template.slice(start) : template.slice(start, start + 1 + next);
}

function recordExpression(template: string, name: string): string {
  const block = ruleBlock(template, "record", name);
  const start = block.indexOf("          expr: |\n");
  if (start < 0) throw new Error(`Missing recording expression ${name}`);
  return block.slice(start + "          expr: |\n".length);
}

function alertExpression(template: string, alertName: string): string {
  const marker = `- alert: ${alertName}\n`;
  const start = template.indexOf(marker);
  if (start < 0) throw new Error(`Missing alert ${alertName}`);
  const expressionStart = template.indexOf("          expr:", start);
  if (expressionStart < 0) {
    throw new Error(`Missing expression boundaries for ${alertName}`);
  }
  const expressionLineEnd = template.indexOf("\n", expressionStart);
  const expressionLine = template.slice(expressionStart, expressionLineEnd);
  if (expressionLine === "          expr: |") {
    const expressionEnd = template.indexOf("          for:", expressionLineEnd);
    if (expressionEnd < 0) throw new Error(`Missing multiline expression end for ${alertName}`);
    return template.slice(expressionLineEnd + 1, expressionEnd);
  }
  return expressionLine.slice("          expr:".length).trim();
}

function metricSelectors(expression: string): string[] {
  return [...expression.matchAll(/opengeni_[a-zA-Z0-9_:]+\{([^\n]*)\}/g)].map(
    (match) => match[1] ?? "",
  );
}

function renderDeploymentScope(
  expression: string,
  scope: { namespace: string; release: string; environment: string },
): string {
  return expression
    .replaceAll("{{ .Release.Namespace | quote }}", JSON.stringify(scope.namespace))
    .replaceAll("{{ .Release.Name | quote }}", JSON.stringify(scope.release))
    .replaceAll("{{ $environment | quote }}", JSON.stringify(scope.environment));
}

test("platform reliability ratios exclude customer-provider and customer-plan failures consistently", async () => {
  const template = await readFile(
    new URL("../templates/prometheusrule.yaml", import.meta.url),
    "utf8",
  );
  for (const name of [
    "OpenGeniTurnFailureRatioHigh",
    "OpenGeniModelCallFailureRatioHigh",
    "OpenGeniTurnStartupFirstByteAvailabilityLow",
  ]) {
    const selectors = metricSelectors(alertExpression(template, name));
    expect(selectors.length).toBeGreaterThan(2);
    for (const selector of selectors)
      expect(selector).toMatch(
        /failure_origin!~"customer_provider\|customer_plan(\|customer_tool_server)?"/,
      );
  }
  // Turns a customer's own tool server failed are not ours either.
  for (const name of [
    "OpenGeniTurnFailureRatioHigh",
    "OpenGeniTurnStartupFirstByteAvailabilityLow",
  ])
    for (const selector of metricSelectors(alertExpression(template, name)))
      expect(selector).toContain(
        'failure_origin!~"customer_provider|customer_plan|customer_tool_server"',
      );
  // Recovery/exhaustion and other system signals are not suppressed by provider choice.
  expect(alertExpression(template, "OpenGeniTurnRecoveryRatioHigh")).not.toContain(
    "failure_origin",
  );
});
