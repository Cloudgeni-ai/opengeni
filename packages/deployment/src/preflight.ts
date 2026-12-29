import { type DeploymentContract, temporalDisabled } from "./contract";
import type { PreflightCheck, PreflightCheckId } from "./plan-types";

export function preflightChecksFor(contract: DeploymentContract): PreflightCheck[] {
  const checks: PreflightCheck[] = [];
  if (contract.runtime.platform === "kubernetes") {
    checks.push(
      check(
        "kubernetes-context",
        true,
        "Verify Kubernetes context, namespace, service accounts, and API access.",
      ),
    );
    checks.push(
      check(
        "container-registry",
        true,
        "Verify immutable Opengeni images can be pulled by the workload plane.",
      ),
    );
  }
  checks.push(
    check("postgres-connectivity", true, "Verify API and migration jobs can connect to Postgres."),
  );
  if (contract.database.pgvectorRequired) {
    checks.push(
      check(
        "postgres-pgvector",
        true,
        "Verify the pgvector extension is installed or can be enabled.",
      ),
    );
  }
  checks.push(
    check("postgres-migrations", true, "Verify migrations can run safely and idempotently."),
  );
  if (!temporalDisabled(contract)) {
    checks.push(
      check(
        "temporal-connectivity",
        true,
        "Verify API and workers can reach the configured Temporal endpoint.",
      ),
    );
    checks.push(
      check(
        "temporal-worker-task-queue",
        true,
        "Verify workers can poll the configured namespace and task queue.",
      ),
    );
  }
  checks.push(
    check("nats-pubsub", true, "Verify API and workers can publish and subscribe through NATS."),
  );
  checks.push(
    check(
      "object-storage-read-write",
      true,
      "Verify object storage write, read, and URL or mount behavior.",
    ),
  );
  checks.push(
    check(
      "secret-delivery",
      true,
      "Verify required runtime secrets are delivered without leaking unintended values.",
    ),
  );
  checks.push(
    check(
      "access-boundary",
      contract.access.mode !== "disabled",
      "Verify user-facing API, MCP, files, sessions, schedules, and SSE are behind the configured access boundary.",
    ),
  );
  checks.push(
    check(
      "product-access-resolver",
      true,
      `Verify product access mode ${contract.product.accessMode} resolves account/workspace grants.`,
    ),
  );
  if (contract.product.accessMode === "managed") {
    checks.push(
      check(
        "managed-auth-email",
        true,
        "Verify Better Auth email/password signup, email delivery, verification, session cookies, and API-key creation.",
      ),
    );
  }
  if (contract.product.billingMode === "stripe") {
    checks.push(
      check(
        "billing-stripe-webhook",
        true,
        "Verify Stripe Checkout test-mode top-up, webhook signature handling, duplicate handling, local credit grant, refund/dispute adjustment, and low-balance blocking.",
      ),
    );
  }
  if (contract.product.usageLimitsMode !== "none") {
    checks.push(
      check(
        "usage-limits",
        true,
        "Verify the selected usage limit provider blocks capped costly writes and records usage.",
      ),
    );
  }
  if (contract.ingress.enabled) {
    checks.push(
      check(
        "ingress-sse",
        true,
        "Verify ingress supports long-lived SSE streams and reconnect replay.",
      ),
    );
  }
  if (contract.observability.backend !== "none") {
    checks.push(
      check(
        "otel-export",
        true,
        "Verify logs, metrics, and traces reach the configured observability path.",
      ),
    );
  }
  checks.push(
    check(
      "sandbox-readiness",
      contract.sandbox.backend !== "none",
      "Verify the selected sandbox backend can start and run a command.",
    ),
  );
  checks.push(
    check(
      "backup-policy",
      true,
      "Verify backup, retention, and restore drill expectations for durable data.",
    ),
  );
  checks.push(
    check(
      "conformance-session",
      true,
      "Verify a scripted Opengeni session can create, stream, replay, run, and complete.",
    ),
  );
  return checks;
}

function check(id: PreflightCheckId, required: boolean, description: string): PreflightCheck {
  return { id, required, description };
}
