import { Context } from "@temporalio/activity";

export function currentActivityContext(): Context | null {
  try {
    return Context.current();
  } catch {
    return null;
  }
}

export function heartbeatIfRunning(): void {
  try {
    Context.current().heartbeat();
  } catch {
    // Direct embedded calls have no Temporal context. In-flight controller
    // operations still settle under their exact durable database claim.
  }
}
