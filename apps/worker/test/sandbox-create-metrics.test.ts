import { describe, expect, test } from "bun:test";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import { runtimeMetricsHooksForObservability } from "../src/observability-metrics/runtime-hooks";

describe("sandbox create image-source metrics", () => {
  test("separates provider-immutable starts from logical-image starts with bounded labels", async () => {
    const observability = createObservability(testSettings(), { component: "worker" });
    const hooks = runtimeMetricsHooksForObservability(observability);
    hooks.onSandboxCreate?.({
      backend: "modal",
      imageSource: "provider_immutable",
      outcome: "completed",
      durationSeconds: 7.5,
    });
    hooks.onSandboxCreate?.({
      backend: "modal",
      imageSource: "logical",
      outcome: "completed",
      durationSeconds: 18,
    });
    hooks.onSandboxCreate?.({
      backend: "daytona",
      imageSource: "logical",
      outcome: "failed",
      durationSeconds: 2,
    });
    hooks.onSandboxProviderApiThrottle?.({ backend: "daytona", operation: "create" });
    hooks.onSandboxTtlRenewal?.({ backend: "daytona", outcome: "completed" });
    hooks.onSandboxTtlRenewal?.({ backend: "daytona", outcome: "failed" });

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_sandbox_creates_total\{[^}]*backend="modal"[^}]*image_source="provider_immutable"[^}]*outcome="completed"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_create_duration_seconds_sum\{[^}]*backend="modal"[^}]*image_source="provider_immutable"[^}]*\} 7\.5\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_create_duration_seconds_sum\{[^}]*backend="modal"[^}]*image_source="logical"[^}]*\} 18\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_creates_total\{[^}]*backend="daytona"[^}]*image_source="logical"[^}]*outcome="failed"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_provider_api_throttles_total\{[^}]*backend="daytona"[^}]*operation="create"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_ttl_renewals_total\{[^}]*backend="daytona"[^}]*outcome="completed"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_ttl_renewals_total\{[^}]*backend="daytona"[^}]*outcome="failed"[^}]*\} 1\b/,
    );
    expect(metrics).not.toMatch(/image_id|rig_version_id|workspace_id|session_id/);
  });
});
