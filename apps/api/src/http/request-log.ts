import { resolveFirstPartyDelegationVerificationSecrets } from "@opengeni/config";
import type { ErrorCode } from "@opengeni/contracts";
import type { AppDependencies } from "@opengeni/core";
import { type Observability, withMcpTelemetry, withTraceContext } from "@opengeni/observability";
import type { Context, Hono } from "hono";
import { isOAuthCallbackRoute, observeOAuthCallback } from "../integration-connect-metrics";
import {
  interactionFailureReasonFromError,
  observeInteractionRouteOutcome,
} from "../interaction-metrics";
import { offlineConnectedMachineId } from "./interaction-control-error";
import { registeredHandlerRoutePath } from "./registered-route-label";
import {
  type HttpRejectionFacts,
  declaredRejectionReason,
  delegatedRequestLogAttributes,
  httpRejectionFactsFromEnvelope,
  httpRejectionFactsFromError,
  readRejectionEnvelope,
  rejectedCallerLogAttributes,
  rejectedTargetLogAttributes,
} from "./rejection-telemetry";
import { errorCodeForStatus, httpStatusForError } from "./request-errors";
import { HTTP_REQUEST_CHILD_SPAN_LIMIT, requestSpanTraceParent } from "./request-trace";
import { routeLabel } from "./route-labels";
import { observedSdkVersion } from "./sdk-version";

export function installRequestCompletionLog(
  deps: AppDependencies,
  app: Hono,
  observability: Observability,
  correlationIds: WeakMap<Context, string>,
  logHttpFailure: (c: Context, status: number, code: ErrorCode, error?: unknown) => void,
): void {
  app.use("*", async (c, next) => {
    const url = new URL(c.req.url);
    const route = routeLabel(url.pathname, registeredHandlerRoutePath(c));
    const correlationId = correlationIds.get(c) ?? crypto.randomUUID();
    const start = performance.now();
    const sdkVersion = observedSdkVersion(c.req.header("x-opengeni-sdk-version"));
    const span = observability.startSpan(
      `HTTP ${c.req.method} ${route}`,
      {
        "http.request.method": c.req.method,
        "opengeni.route": route,
        ...(sdkVersion ? { "opengeni.sdk.version": sdkVersion } : {}),
      },
      {
        ...requestSpanTraceParent(
          c.req.header("traceparent"),
          deps.settings.observabilityTrustIncomingTraceContext === true,
        ),
        kind: "server",
        childSpanLimit: HTTP_REQUEST_CHILD_SPAN_LIMIT,
      },
    );
    return await withMcpTelemetry(observability, span.traceId, () =>
      withTraceContext(span, async () => {
        try {
          await next();
          const status = c.res.status || 200;
          // Hono normally handles exceptions in onError before next() resolves.
          // Also cover a handler returning a 5xx without throwing.
          if (status >= 500) logHttpFailure(c, status, errorCodeForStatus(status), c.error);
          const durationSeconds = (performance.now() - start) / 1000;
          observability.recordHttpRequest({
            method: c.req.method,
            route,
            status,
            durationSeconds,
          });
          span.end({
            attributes: {
              "http.response.status_code": status,
              "opengeni.duration_ms": Math.round(durationSeconds * 1000),
            },
            ...(c.error ? { error: c.error } : {}),
          });
          const rejection =
            status >= 400
              ? httpRejectionFactsFromEnvelope(
                  await readRejectionEnvelope(c.res),
                  errorCodeForStatus(status),
                  {
                    status,
                    declared: declaredRejectionReason(c.req.raw),
                    thrown: c.error,
                  },
                )
              : null;
          const interactionFailure = observeInteractionRouteOutcome(observability, {
            context: c,
            method: c.req.method,
            route,
            status,
            durationMs: durationSeconds * 1000,
            rejectionReason: rejection?.reason,
            failureReason: status >= 400 ? interactionFailureReasonFromError(c.error) : null,
            offlineMachineId: offlineConnectedMachineId(c.error),
          });
          if (isOAuthCallbackRoute(route)) {
            observeOAuthCallback(observability, {
              route,
              status,
              location: c.res.headers.get("location"),
            });
          }
          if (rejection) {
            observability.recordHttpRejection({
              method: c.req.method,
              route,
              status,
              code: rejection.code,
              reason: rejection.reason,
            });
          }
          observability.info("HTTP request completed", {
            method: c.req.method,
            route,
            status,
            durationMs: Math.round(durationSeconds * 1000),
            traceId: span.traceId,
            spanId: span.spanId,
            correlationId,
            ...(sdkVersion ? { sdkVersion } : {}),
            ...interactionFailure,
            ...(rejection ? rejectionLogAttributes(rejection) : {}),
            ...(rejection ? rejectedTargetLogAttributes(url.pathname) : {}),
            ...(rejection
              ? await rejectedCallerLogAttributes(
                  c.req.raw.headers,
                  resolveFirstPartyDelegationVerificationSecrets(deps.settings),
                )
              : {}),
            ...(await delegatedRequestLogAttributes(
              c.req.raw.headers,
              resolveFirstPartyDelegationVerificationSecrets(deps.settings),
              { interactionFailed: !!interactionFailure },
            )),
          });
        } catch (error) {
          const status = httpStatusForError(error);
          const errorCode = errorCodeForStatus(status);
          const durationSeconds = (performance.now() - start) / 1000;
          observability.recordHttpRequest({
            method: c.req.method,
            route,
            status,
            durationSeconds,
          });
          const rejection = httpRejectionFactsFromError(error, errorCode, status);
          const interactionFailure = observeInteractionRouteOutcome(observability, {
            context: c,
            method: c.req.method,
            route,
            status,
            durationMs: durationSeconds * 1000,
            rejectionReason: rejection.reason,
            failureReason: interactionFailureReasonFromError(error),
            offlineMachineId: offlineConnectedMachineId(error),
          });
          observability.recordHttpRejection({
            method: c.req.method,
            route,
            status,
            code: rejection.code,
            reason: rejection.reason,
          });
          span.end({
            attributes: {
              "http.response.status_code": status,
              "opengeni.duration_ms": Math.round(durationSeconds * 1000),
            },
            error,
          });
          logHttpFailure(c, status, errorCode, error);
          // An exception escaping onError has no HTTP completion line.
          if (interactionFailure) {
            try {
              observability.info("Interaction request failed", {
                method: c.req.method,
                route,
                status,
                correlationId,
                ...interactionFailure,
                ...(await delegatedRequestLogAttributes(
                  c.req.raw.headers,
                  resolveFirstPartyDelegationVerificationSecrets(deps.settings),
                  { interactionFailed: true },
                )),
              });
            } catch {
              // Preserve the original failure.
            }
          }
          throw error;
        }
      }),
    );
  });
}

function rejectionLogAttributes(rejection: HttpRejectionFacts) {
  return {
    rejectionCode: rejection.code,
    rejectionReason: rejection.reason,
    ...(rejection.fingerprint ? { rejectionFingerprint: rejection.fingerprint } : {}),
    ...(rejection.detail ? { rejectionDetail: rejection.detail } : {}),
  };
}
