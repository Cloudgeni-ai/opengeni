import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { SESSION_WORKFLOW_WAKE_DISPATCHER_PERIOD_MS } from "@opengeni/core";
import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";
import {
  FILE_UPLOAD_REAPER_PERIOD_MS,
  KNOWLEDGE_INDEXING_PERIOD_MS,
  SESSION_STORAGE_MAINTENANCE_PERIOD_MS,
  SITE_AUTH_MAINTENANCE_PERIOD_MS,
} from "../src";
import * as sandboxReaperContract from "../src/sandbox-reaper-contract";

/**
 * Every deployment-wide maintenance cadence skips a tick while its previous
 * execution is open: Schedules with ScheduleOverlapPolicy.SKIP, and the
 * fixed-id workflows internal-maintenance starts with
 * startMaintenanceWorkflowOnce. When the worker running an activity is lost
 * (a deploy replacing its pod, a crash), Temporal notices only at the
 * activity's heartbeat timeout or, without one, its start-to-close timeout.
 * Until then the cadence does nothing. So every activity those workflows
 * schedule must notice a lost worker within one cadence period, or within a
 * minute for cadences shorter than that.
 */
const LOST_WORKER_DETECTION_FLOOR_MS = 60_000;

const source = (path: string) => readFileSync(join(import.meta.dir, "..", "src", path), "utf8");

const PERIODS: Record<string, number> = {
  FILE_UPLOAD_REAPER_PERIOD_MS,
  SESSION_STORAGE_MAINTENANCE_PERIOD_MS,
  KNOWLEDGE_INDEXING_PERIOD_MS,
  SITE_AUTH_MAINTENANCE_PERIOD_MS,
  SESSION_WORKFLOW_WAKE_DISPATCHER_PERIOD_MS,
  // The sandbox cadences use the deployment's configured reaper period; hold
  // them to the one-minute floor.
  periodMs: 0,
};

/** Proxies that no cadence workflow reaches, with the reason. */
const NOT_ON_A_CADENCE: Record<string, string> = {
  legacyReaperActivity:
    "only sandboxReaperWorkflow schedules it, which no cadence starts since sandboxReaperWorkflowV2",
};

type Cadence = { workflowType: string; periodMs: number };

function periodOf(name: string): number {
  const period = PERIODS[name];
  if (period === undefined) throw new Error(`unknown cadence period ${name}; add it to PERIODS`);
  return period;
}

function skipOverlapCadences(): Cadence[] {
  const cadences: Cadence[] = [];
  // Temporal Schedules registered by the worker.
  for (const block of source("index.ts").split("temporal.schedule.create(").slice(1)) {
    const create = block.slice(0, block.indexOf("\n    });"));
    if (!create.includes("ScheduleOverlapPolicy.SKIP")) continue;
    const every = /every:\s*([A-Z_]+)/.exec(create)?.[1];
    const workflowType = /workflowType:\s*"([A-Za-z0-9]+)"/.exec(create)?.[1];
    if (!every || !workflowType) throw new Error(`unparsed Schedule: ${create.slice(0, 200)}`);
    cadences.push({ workflowType, periodMs: periodOf(every) });
  }
  // In-process cadences that start one fixed-id execution unless it is open.
  for (const block of source("internal-maintenance.ts").split("cadences.push(").slice(1)) {
    const start = /startMaintenanceWorkflowOnce\([^)]*?workflowType:\s*"([A-Za-z0-9]+)"/s.exec(
      block,
    );
    if (!start?.[1]) continue;
    const period = /periodMs(?::\s*([A-Za-z_]+))?,/.exec(block);
    if (!period) throw new Error(`cadence without a period: ${block.slice(0, 200)}`);
    cadences.push({ workflowType: start[1], periodMs: periodOf(period[1] ?? "periodMs") });
  }
  return cadences;
}

function workflowFile(workflowType: string): string {
  for (const file of readdirSync(join(import.meta.dir, "..", "src", "workflows"))) {
    if (source(`workflows/${file}`).includes(`export async function ${workflowType}(`)) {
      return `workflows/${file}`;
    }
  }
  throw new Error(`no workflow file exports ${workflowType}`);
}

function durationMs(value: string): number | undefined {
  const text = /^"(\d+) (second|minute|hour)s?"$/.exec(value);
  if (text) {
    const unit = { second: 1_000, minute: 60_000, hour: 3_600_000 }[text[2] as "second"];
    return Number(text[1]) * unit;
  }
  if (/^\d[\d_]*$/.test(value)) return Number(value.replaceAll("_", ""));
  const constant = (sandboxReaperContract as Record<string, unknown>)[value];
  return typeof constant === "number" ? constant : undefined;
}

type ProxyTimeouts = { name: string; lostWorkerDetectionMs: number | undefined };

/** The argument text of the proxyActivities call at `from`. */
function optionsArgument(text: string, from: number): string {
  const open = text.indexOf(">(", from) + 1;
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    if (text[index] === "(") depth++;
    if (text[index] === ")" && --depth === 0) return text.slice(open, index + 1);
  }
  throw new Error("unterminated proxyActivities options");
}

const detectionMs = (options: { heartbeatTimeout?: number; startToCloseTimeout: number }) =>
  options.heartbeatTimeout ?? options.startToCloseTimeout;

function activityProxies(file: string): ProxyTimeouts[] {
  const text = source(file);
  const proxies: ProxyTimeouts[] = [];
  const pattern = /(?:const (\w+) =|function (\w+)\([^)]*\)\s*\{\s*return)\s*proxyActivities</g;
  for (const match of text.matchAll(pattern)) {
    const name = match[1] ?? match[2] ?? "";
    const options = optionsArgument(text, match.index);
    // Shared options (both engines use them): the slowest any branch picks.
    const shared = [...options.matchAll(/WORKFLOW_ACTIVITY_OPTIONS\.(\w+)/g)].map((ref) =>
      detectionMs(WORKFLOW_ACTIVITY_OPTIONS[ref[1] as keyof typeof WORKFLOW_ACTIVITY_OPTIONS]),
    );
    const option = (key: string) => new RegExp(`${key}:\\s*([^,\\n]+),`).exec(options)?.[1];
    const heartbeat = option("heartbeatTimeout");
    const startToClose = option("startToCloseTimeout");
    proxies.push({
      name,
      lostWorkerDetectionMs:
        shared.length > 0
          ? Math.max(...shared)
          : durationMs((heartbeat ?? startToClose ?? "").trim()),
    });
  }
  if (proxies.length === 0) throw new Error(`no activity proxies parsed in ${file}`);
  return proxies;
}

describe("maintenance cadences after a lost worker", () => {
  const cadences = skipOverlapCadences();

  test("finds every skip-overlap maintenance cadence", () => {
    expect(cadences.map((cadence) => cadence.workflowType).sort()).toEqual(
      [
        "browserDeadlineCheckpointSweepWorkflow",
        "fileUploadReaperWorkflow",
        "knowledgeIndexingWorkflow",
        "sandboxIdleCheckpointSweepWorkflow",
        "sandboxReaperWorkflowV2",
        "sessionStorageMaintenanceWorkflow",
        "sessionWorkflowWakeMaintenanceWorkflow",
        "siteAuthMaintenanceWorkflow",
      ].sort(),
    );
  });

  test("every activity they schedule notices a lost worker within the cadence", () => {
    const late: string[] = [];
    for (const cadence of cadences) {
      const file = workflowFile(cadence.workflowType);
      const bound = Math.max(cadence.periodMs, LOST_WORKER_DETECTION_FLOOR_MS);
      for (const proxy of activityProxies(file)) {
        if (NOT_ON_A_CADENCE[proxy.name]) continue;
        if (proxy.lostWorkerDetectionMs === undefined || proxy.lostWorkerDetectionMs > bound) {
          late.push(
            `${cadence.workflowType} (${file}) ${proxy.name}: ${proxy.lostWorkerDetectionMs ?? "unknown"} ms > ${bound} ms`,
          );
        }
      }
    }
    expect(late).toEqual([]);
  });
});
