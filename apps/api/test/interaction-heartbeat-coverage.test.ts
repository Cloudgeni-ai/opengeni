import { describe, expect, test } from "bun:test";
import { moduleFiles, sourceUnit } from "@opengeni/testing/module-source";

/** Each route module and how many times its handlers dispatch an operation. */
const routes = {
  computer: { module: "apps/api/src/routes/computer-sessions", dispatches: 2 },
  browser: { module: "apps/api/src/routes/browser-sessions", dispatches: 4 },
};

/** Calls that move a lifecycle operation to dispatched inside a route. */
const DISPATCH_CALLS = [
  "await ensureDispatchedGeneration(",
  "await dispatchComputerSessionOperation(",
  "await dispatchBrowserSessionOperation(",
];

/** Calls that reach, start or provision the interaction controller. */
const PROVISION_CALLS = [
  "provisionController(",
  "provisionBrowserControlClient(",
  "withComputerCreationController(",
  "withBrowserCreationController(",
];

const HEARTBEAT_CALL = "withInteractionHolderHeartbeat(";

const DISPATCH_HELPER = "async function ensureDispatchedGeneration(";

function occurrences(source: string, needle: string): number[] {
  const found: number[] = [];
  for (let at = source.indexOf(needle); at !== -1; at = source.indexOf(needle, at + 1))
    found.push(at);
  return found;
}

function nextOf(source: string, needles: readonly string[], from: number): number {
  const found = needles.map((needle) => source.indexOf(needle, from)).filter((at) => at !== -1);
  return found.length ? Math.min(...found) : -1;
}

describe("interaction lifecycle heartbeat", () => {
  // The transition reaper settles a dispatched operation whose heartbeat went
  // quiet as lost. Provisioning a controller on a slow or reconnecting machine
  // can take minutes, so a request that provisions after dispatch without a
  // heartbeat loses its operation while it is still working on it.
  for (const [name, { module, dispatches: expected }] of Object.entries(routes)) {
    test(`${name} routes heartbeat every dispatched operation before provisioning its controller`, () => {
      let found = 0;
      for (const { path, text } of moduleFiles(module)) {
        // The dispatch helper's own dispatch is what its callers heartbeat.
        const source = text.includes(DISPATCH_HELPER)
          ? text.replace(sourceUnit(text, DISPATCH_HELPER), "")
          : text;
        for (const dispatch of DISPATCH_CALLS.flatMap((call) => occurrences(source, call))) {
          found += 1;
          const provision = nextOf(source, PROVISION_CALLS, dispatch);
          if (provision === -1) continue;
          const heartbeat = source.indexOf(HEARTBEAT_CALL, dispatch);
          const call = source.slice(dispatch, source.indexOf("\n", dispatch));
          expect({
            path,
            call,
            heartbeatFirst: heartbeat !== -1 && heartbeat < provision,
          }).toEqual({ path, call, heartbeatFirst: true });
        }
      }
      expect(found).toBe(expected);
    });
  }
});
