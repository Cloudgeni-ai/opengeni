import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserActionCommand, BrowserObservation } from "@opengeni/contracts";
import { BrowserInteractionController } from "@opengeni/interaction";
import { AgentBrowserDriver, ManagedBrowserRunner } from "../src";
import { CdpCommandTimeoutError, CdpConnection } from "../src/cdp";
import type { BrowserCdpConnection } from "../src/cdp-driver/types";

const e2e = process.env.OPENGENI_BROWSERD_E2E === "1" ? test : test.skip;

// A search form whose results keep replacing their frame once submitted, so
// the page's frame tree never holds still long enough for an outline read.
// replaced() resolves once the results next replace their frame (at once
// before the search starts), so a test can read the frame tree only after a
// real change instead of racing the timer.
const RESTLESS_RESULTS = `<!doctype html><title>Search</title>
<form id="search"><input aria-label="Search" name="q"></form>
<div id="results"></div>
<script>
globalThis.searched = [];
const waiting = [];
globalThis.replaced = () =>
  globalThis.churn === undefined ? null : new Promise((resolve) => waiting.push(resolve));
document.getElementById("search").addEventListener("submit", (event) => {
  event.preventDefault();
  searched.push(document.querySelector("input").value);
  const results = "<ul>" + "<li><a href=#>result</a></li>".repeat(400) + "</ul>";
  globalThis.churn = setInterval(() => {
    const frame = document.createElement("iframe");
    frame.srcdoc = results;
    document.getElementById("results").replaceChildren(frame);
    for (const resolve of waiting.splice(0)) resolve();
  }, 10);
});
</script>`;

const NATIVE_DROPDOWN = `<!doctype html><title>Order</title>
<label>Size <select id="size"><option value="s">Small</option><option value="m">Medium</option><option value="l" disabled>Large</option><option value="x" hidden>Extra large</option><option value="t" style="display:none">Tiny</option><optgroup label="Seasonal" hidden><option value="p">Pumpkin</option></optgroup></select></label>
<label>Delivery <select id="delivery"><option>Standard</option><option>Express</option></select></label>
<label>Toppings <select id="toppings" multiple size="3"><option>Cheese</option><option>Olives</option></select></label>
<label>City <input list="cities"></label><datalist id="cities"><option value="Lisbon"></option></datalist>
<script>
globalThis.changes = 0;
globalThis.events = [];
globalThis.keys = [];
for (const type of ["keydown", "keypress", "keyup"])
  document.addEventListener(type, (event) => keys.push(type + " " + event.key), true);
const size = document.getElementById("size");
size.addEventListener("change", () => changes++);
for (const type of ["focus", "blur", "input", "change", "keydown"])
  size.addEventListener(type, () => events.push(type));
// A page that confirms a choice with a dialog from its change handler.
document.getElementById("delivery").addEventListener("change", (event) => alert("Delivery: " + event.target.value));
</script>`;

/**
 * The driver's own connection, except that each command first waits for
 * before(method), which can also refuse it by throwing.
 */
function interceptedConnection(
  connection: CdpConnection,
  before: (method: string, sessionId: string | undefined) => Promise<unknown> | undefined,
): BrowserCdpConnection {
  return {
    send: async <T = Record<string, unknown>>(
      method: string,
      params?: Readonly<Record<string, unknown>>,
      options?: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal },
    ) => {
      await before(method, options?.sessionId);
      return await connection.send<T>(method, params, options);
    },
    on: connection.on.bind(connection),
    onDisconnect: connection.onDisconnect.bind(connection),
    onDroppedMessage: connection.onDroppedMessage.bind(connection),
    close: connection.close.bind(connection),
    waitForEvent: connection.waitForEvent.bind(connection),
  };
}

async function withBrowser(
  run: (input: {
    driver: AgentBrowserDriver;
    controller: BrowserInteractionController;
    start: (html: string) => Promise<BrowserObservation>;
    command: (
      observation: BrowserObservation,
      action: BrowserActionCommand["action"],
      observationMode?: BrowserActionCommand["observationMode"],
    ) => BrowserActionCommand;
    evaluate: (expression: string) => Promise<unknown>;
    /** Runs before each of the driver's frame tree reads, until set to null.
     * A page that changes on every pace then changes between any two reads,
     * however quickly the driver reads, so no outline read can settle. */
    paceFrameReads: (pace: (() => Promise<unknown>) | null) => void;
    /** Lets the action's time run out while the browser scrolls its target
     * into view for the nth time: that scroll never answers. */
    runOutOfTimeInScroll: (nth: number) => { reached: () => boolean };
  }) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp("/tmp/ogb-dispatch-outcome-");
  const browserSessionId = randomUUID();
  const controllerGeneration = `controller-${randomUUID()}`;
  const runner = await ManagedBrowserRunner.create({
    profileDirectory: join(directory, "profile"),
    headed: false,
    ...(process.env.OPENGENI_BROWSER_EXECUTABLE
      ? { browserExecutablePath: process.env.OPENGENI_BROWSER_EXECUTABLE }
      : {}),
  });
  let pace: (() => Promise<unknown>) | null = null;
  let scrollsLeft = 0;
  let clock: { mockRestore: () => void } | null = null;
  const beforeCommand = async (method: string, session: string | undefined) => {
    if (method === "Page.getFrameTree") await pace?.();
    if (method !== "DOM.scrollIntoViewIfNeeded" || scrollsLeft === 0) return;
    scrollsLeft -= 1;
    if (scrollsLeft > 0) return;
    const late = Date.now() + 10 * 60_000;
    clock = spyOn(Date, "now").mockImplementation(() => late);
    throw new CdpCommandTimeoutError(method, session);
  };
  const driver = new AgentBrowserDriver({
    browserSessionId,
    controllerGeneration,
    runner,
    connect: async (endpoint) =>
      interceptedConnection(await CdpConnection.connect(endpoint), beforeCommand),
  });
  const controller = new BrowserInteractionController({
    browserSessionId,
    controllerGeneration,
    driver,
  });
  let cdp: CdpConnection | null = null;
  let sessionId: string | null = null;
  try {
    await run({
      driver,
      controller,
      start: async (html) => {
        const initial = await driver.start(`data:text/html,${encodeURIComponent(html)}`);
        const endpoint = await runner.run<{ cdpUrl: string }>(["get", "cdp-url"]);
        cdp = await CdpConnection.connect(endpoint.cdpUrl);
        sessionId = (
          await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
            targetId: initial.target.id,
            flatten: true,
          })
        ).sessionId;
        return initial;
      },
      command: (observation, action, observationMode = "full") => ({
        protocolVersion: 1,
        operationId: randomUUID(),
        browserSessionId,
        controllerGeneration,
        targetId: observation.target.id,
        expectedTargetGeneration: observation.target.targetGeneration,
        expectedDocumentGeneration: observation.target.documentGeneration!,
        expectedFrameId: observation.frameId!,
        actor: { kind: "human", subjectId: "dispatch-outcome-fixture" },
        observationMode,
        action,
      }),
      evaluate: async (expression) =>
        (
          await cdp!.send<{ result: { value: unknown } }>(
            "Runtime.evaluate",
            { expression, returnByValue: true, awaitPromise: true },
            { sessionId: sessionId! },
          )
        ).result.value,
      paceFrameReads: (next) => {
        pace = next;
      },
      runOutOfTimeInScroll: (nth) => {
        scrollsLeft = nth;
        return { reached: () => clock !== null };
      },
    });
  } finally {
    (clock as { mockRestore: () => void } | null)?.mockRestore();
    await (cdp as CdpConnection | null)?.close();
    await driver.close();
    await rm(directory, { recursive: true, force: true });
  }
}

e2e(
  "actions that ran stay completed when only the outline after them cannot be read",
  async () => {
    await withBrowser(async ({ driver, controller, start, command, evaluate, paceFrameReads }) => {
      const initial = await start(RESTLESS_RESULTS);
      // Once the search starts, every frame tree read waits for the results'
      // next frame, so the tree always differs between the reads around an
      // outline, however fast the machine.
      paceFrameReads(() => evaluate("replaced()"));
      const search = { kind: "label", text: "Search" } as const;
      const receipt = await controller.run(
        command(initial, {
          type: "batch",
          actions: [
            { type: "fill", locator: search, value: "quarterly report" },
            { type: "press", locator: search, key: "Enter" },
          ],
        }),
      );
      expect(await evaluate("searched")).toEqual(["quarterly report"]);
      expect(receipt.error).toBeNull();
      expect(receipt.state).toBe("completed");
      expect(receipt.observation).toBeNull();
      expect(receipt.notes).toEqual([
        {
          actionIndex: 1,
          kind: "observation_unavailable",
          message: expect.stringContaining("could not be read"),
        },
      ]);
      // The browser was never lost: once the page holds still, it reads as usual.
      paceFrameReads(null);
      await evaluate("clearInterval(churn)");
      const after = await driver.observe(initial.target.id);
      expect(after.target.id).toBe(initial.target.id);
    });
  },
  60_000,
);

e2e(
  "clicking an option of a native dropdown selects it",
  async () => {
    await withBrowser(async ({ driver, controller, start, command, evaluate }) => {
      const initial = await start(NATIVE_DROPDOWN);
      const size = { kind: "role", role: "combobox", name: "Size" } as const;
      const option = (name: string) =>
        ({ kind: "role", role: "option", name, exact: true }) as const;
      // As a person does it: open the dropdown, then pick an option in it.
      const picked = await controller.run(
        command(initial, {
          type: "batch",
          actions: [
            { type: "click", locator: size },
            { type: "click", locator: option("Medium") },
          ],
        }),
      );
      expect(picked.error).toBeNull();
      expect(picked.state).toBe("completed");
      expect(await evaluate('[document.getElementById("size").value, changes]')).toEqual(["m", 1]);
      // The page saw what a person's choice produces: focus from opening the
      // list, then input and change, and no blur or key on the way.
      expect(await evaluate("events")).toEqual(["focus", "input", "change"]);
      // Closing the list made no key event anywhere on the page.
      expect(await evaluate("keys")).toEqual([]);
      // The dropdown's list closed, as after a person's choice.
      expect(
        await evaluate(
          '[document.getElementById("size").matches(":open"), document.activeElement.id]',
        ),
      ).toEqual([false, "size"]);

      // The dropdown need not be open: one click on an option chooses it.
      const view = await driver.observe(initial.target.id);
      const direct = await controller.run(
        command(view, { type: "click", locator: option("Small") }, "none"),
      );
      expect(direct.state).toBe("completed");
      expect(await evaluate('[document.getElementById("size").value, changes]')).toEqual(["s", 2]);

      // A disabled option is refused before anything changes.
      const disabled = await controller.run(
        command(view, { type: "click", locator: option("Large") }, "none"),
      );
      expect(disabled.state).toBe("failed");
      expect(disabled.error?.code).toBe("invalid_action");
      // So is a hidden one: by its own attribute, by style, or by its group.
      for (const value of ["x", "t", "p"]) {
        const hidden = await controller.run(
          command(
            view,
            { type: "click", locator: { kind: "css", selector: `#size option[value="${value}"]` } },
            "none",
          ),
        );
        expect(hidden.state).toBe("failed");
        expect(hidden.error?.message).toBe(
          "this option of a native dropdown is disabled or hidden and cannot be chosen",
        );
      }
      expect(await evaluate('[document.getElementById("size").value, changes]')).toEqual(["s", 2]);

      // An option of a list box has its own box and is clicked like any element.
      const listed = await controller.run(
        command(view, { type: "click", locator: option("Olives") }, "none"),
      );
      expect(listed.state).toBe("completed");
      expect(
        await evaluate('[...document.getElementById("toppings").selectedOptions].map(o => o.text)'),
      ).toEqual(["Olives"]);

      // Any other element the page does not render is a definite refusal
      // before input, not a lost browser.
      const suggestion = await controller.run(
        command(
          view,
          { type: "click", locator: { kind: "css", selector: "#cities option" } },
          "none",
        ),
      );
      expect(suggestion.state).toBe("failed");
      expect(suggestion.error).toEqual({
        code: "invalid_action",
        message: "browser element has no box on the page to act on; it is hidden or not rendered",
        retryable: false,
      });

      // A choice whose change handler opens a dialog did run: the value
      // changed, and the receipt says so and shows the dialog to answer.
      for (const action of [
        { type: "click" as const, locator: option("Express") },
        {
          type: "select",
          locator: { kind: "role", role: "combobox", name: "Delivery" },
          values: ["Standard"],
        },
      ] satisfies BrowserActionCommand["action"][]) {
        const current = await driver.observe(initial.target.id);
        const confirmed = await controller.run(command(current, action));
        expect(confirmed.state).not.toBe("failed");
        expect(confirmed.error?.message ?? "").not.toContain("did not run");
        expect(confirmed.observation?.dialog?.message).toBe(
          `Delivery: ${action.type === "click" ? "Express" : "Standard"}`,
        );
        const answered = await controller.run(
          command(confirmed.observation!, { type: "handle_dialog", response: "accept" }, "none"),
        );
        expect(answered.state).toBe("completed");
        expect(await evaluate('document.getElementById("delivery").value')).toBe(
          action.type === "click" ? "Express" : "Standard",
        );
      }
    });
  },
  60_000,
);

// Bringing the target into view is not input. When the action's time runs out
// during that scroll, the click never happened, and the receipt must say so:
// "the input was sent, do not repeat it" would leave the click undone.
for (const { nth, scroll, html } of [
  {
    nth: 1,
    scroll: "the scroll to its target",
    html: `<!doctype html><title>Orders</title><script>globalThis.clicks = 0</script>
<button onclick="clicks++">Confirm order</button>`,
  },
  {
    // The page scrolls itself back up once after the target was scrolled to,
    // so the driver has to bring the target into view a second time.
    nth: 2,
    scroll: "a repeated scroll to a target the page moved away",
    html: `<!doctype html><title>Orders</title><style>body{margin:0;height:6000px}button{position:absolute;top:4000px}</style>
<button onclick="clicks++">Confirm order</button>
<script>globalThis.clicks = 0; addEventListener("scroll", () => scrollTo(0, 0), { once: true })</script>`,
  },
])
  e2e(
    `an action that runs out of time during ${scroll} says nothing was sent`,
    async () => {
      await withBrowser(async ({ controller, start, command, evaluate, runOutOfTimeInScroll }) => {
        const initial = await start(html);
        const outOfTime = runOutOfTimeInScroll(nth);
        const result = await controller.run(
          command(
            initial,
            { type: "click", locator: { kind: "role", role: "button", name: "Confirm order" } },
            "none",
          ),
        );
        expect(outOfTime.reached()).toBe(true);
        expect(result.state).toBe("failed");
        expect(result.error?.code).toBe("tab_not_responding");
        expect(result.error?.message).toContain("nothing was sent");
        expect(await evaluate("clicks")).toBe(0);
      });
    },
    60_000,
  );
