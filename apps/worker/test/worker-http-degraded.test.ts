import { expect, test } from "bun:test";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import { createWorkerHttpHandler } from "../src/http";

// The Postgres orchestrator reports features it runs degraded (for example
// user schedules while the scheduled-task grant is withheld) on /readyz and
// /healthz without failing them, as the runtime database posture does for a
// missing EXECUTE grant. Without a `degraded` source the bodies are unchanged.
test("degraded features appear on readiness and health without failing them", async () => {
  const settings = testSettings();
  const base = {
    settings,
    observability: createObservability(settings, { component: "worker-test" }),
    checks: { db: () => undefined, nats: () => undefined, temporal: () => undefined },
    timeoutMs: 50,
  };
  let degraded: string[] = [
    "scheduled_tasks: schedules cannot fire until the grant migration runs",
  ];
  const fetch = createWorkerHttpHandler({ ...base, degraded: () => degraded });
  const ready = await fetch(new Request("http://localhost/readyz"));
  expect(ready.status).toBe(200);
  expect(await ready.json()).toMatchObject({ ok: true, degraded });
  const health = await fetch(new Request("http://localhost/healthz"));
  expect(health.status).toBe(200);
  expect(await health.json()).toMatchObject({ ok: true, degraded });

  degraded = [];
  expect(await (await fetch(new Request("http://localhost/readyz"))).json()).not.toHaveProperty(
    "degraded",
  );
  const plain = createWorkerHttpHandler(base);
  expect(await (await plain(new Request("http://localhost/readyz"))).json()).not.toHaveProperty(
    "degraded",
  );
});
