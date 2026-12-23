import { afterEach, expect, spyOn, test } from "bun:test";
import * as core from "@opengeni/core";
import type { Context } from "hono";
import { requireInteractionAttachmentAccess } from "../src/http/interaction-attachment";
import * as metrics from "../src/interaction-metrics";

const spies: { mockRestore(): void }[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

test.each([
  ["human_session", false, false],
  ["configured_key", false, false],
  [undefined, false, false],
  ["agent_attempt", false, true],
  ["service", false, true],
  ["api_key", false, true],
  // A product's server attaching for one of its own signed-in people.
  ["api_key", true, false],
] as const)(
  "caller %s, for an external person: %s, is a program: %s",
  async (kind, external, program) => {
    const marked = spyOn(metrics, "markAutomatedInteractionAttachment");
    spies.push(
      marked,
      spyOn(core, "requireAccessGrantAuthorization").mockResolvedValue({
        grant: { principalKind: kind },
      } as never),
      spyOn(core, "externalAttributionForAuthorization").mockReturnValue(
        (external ? { effectiveSubjectId: "person" } : null) as never,
      ),
    );
    const context = { req: { param: () => "workspace", header: () => undefined } };
    await requireInteractionAttachmentAccess(
      context as unknown as Context,
      { settings: {} } as never,
    );
    expect(marked).toHaveBeenCalledTimes(program ? 1 : 0);
  },
);
