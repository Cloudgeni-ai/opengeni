import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserAction, BrowserObservation } from "@opengeni/contracts";
import { AgentBrowserDriver, ManagedBrowserRunner } from "../src";

// A fill replaces the field's text in one edit, as typing over selected text
// does. A shop's quantity field that puts 1 back as soon as it is empty must
// end up with the requested number, not that 1 in front of it.
const e2e = process.env.OPENGENI_BROWSERD_E2E === "1" ? test : test.skip;

const page = `<!doctype html><title>Product</title>
<label for="quantity">Quantity</label><input id="quantity" type="number" min="1" value="1">
<label for="note">Note</label><input id="note" value="old note">
<p id="log">Ready</p>
<script>
const quantity = document.getElementById("quantity");
const edits = [];
quantity.addEventListener("input", () => {
  if (quantity.value === "") quantity.value = "1";
  edits.push(quantity.value);
  document.getElementById("log").textContent = "Quantity edits " + edits.join(",");
});
document.getElementById("note").addEventListener("input", (event) => {
  document.getElementById("log").textContent = "Note [" + event.target.value + "]";
});
</script>`;

e2e(
  "a fill replaces a field that refills itself when empty, and an empty fill clears a field",
  async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(page, { headers: { "content-type": "text/html" } }),
    });
    const directory = await mkdtemp("/tmp/ogb-fill-replace-");
    const runner = await ManagedBrowserRunner.create({
      profileDirectory: join(directory, "profile"),
      headed: false,
      ...(process.env.OPENGENI_BROWSER_EXECUTABLE
        ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
        : {}),
    });
    const driver = new AgentBrowserDriver({
      browserSessionId: randomUUID(),
      controllerGeneration: randomUUID(),
      runner,
    });
    const act = async (observation: BrowserObservation, action: BrowserAction) =>
      await driver.dispatch({
        protocolVersion: 1,
        operationId: randomUUID(),
        browserSessionId: observation.browserSessionId,
        controllerGeneration: observation.target.controllerGeneration,
        targetId: observation.target.id,
        expectedTargetGeneration: observation.target.targetGeneration,
        expectedDocumentGeneration: observation.target.documentGeneration,
        expectedFrameId: observation.frameId!,
        actor: { kind: "agent", subjectId: "fill-replace" },
        action,
      });
    const fill = (label: string, value: string): BrowserAction => ({
      type: "fill",
      locator: { kind: "label", text: label, exact: true },
      value,
    });
    try {
      const started = await driver.start(`http://127.0.0.1:${server.port}/`);
      const targetId = started.target.id;

      // One edit straight to 10: the field was never empty, so it never
      // put its 1 back.
      expect(
        JSON.stringify(await act(await driver.observe(targetId), fill("Quantity", "10"))),
      ).toContain("Quantity edits 10");
      expect(
        JSON.stringify(await act(await driver.observe(targetId), fill("Note", "new note"))),
      ).toContain("Note [new note]");
      expect(JSON.stringify(await act(await driver.observe(targetId), fill("Note", "")))).toContain(
        "Note []",
      );
    } finally {
      await driver.close();
      server.stop(true);
      await rm(directory, { recursive: true, force: true });
    }
  },
  120_000,
);
