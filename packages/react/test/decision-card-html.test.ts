import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  decisionCardHasControls,
  readDecisionCardControls,
  type DecisionCardFieldValues,
} from "../src/decision-card-controls";
import { decisionCardHtmlDocument } from "../src/decision-card-html";
import { createOpenGeniText } from "../src/messages/runtime";

const t = createOpenGeniText({});
const COLORS = {
  card: "#ffffff",
  fg: "#111111",
  muted: "#666666",
  soft: "#f5f5f5",
  border: "#dddddd",
  borderStrong: "#cccccc",
  accent: "#000000",
  accentFg: "#ffffff",
  danger: "#cc0000",
};
const SEAL = "only-the-card-knows";

const whole = (html: string, saved: DecisionCardFieldValues | null = null, seal?: string) =>
  decisionCardHtmlDocument({
    html,
    saved,
    colors: COLORS,
    scheme: "light",
    ...(seal ? { seal } : {}),
  });

/** The card's own script in a page, the first one there. */
const ownScript = (page: string) =>
  [...page.matchAll(/<script>([\s\S]*?)<\/script>/gu)]
    .map((each) => each[1]!)
    .find((code) => code.includes("[SAVED,SEAL,SCALE]"))!;

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

let told: Record<string, unknown>[];
let removed: number;

/** Runs the card's script over the agent's HTML, in the phone app or in a browser's frame. */
async function draw(
  html: string,
  { saved = null, frame = false }: { saved?: DecisionCardFieldValues | null; frame?: boolean } = {},
) {
  told = [];
  removed = 0;
  Object.assign(window, {
    ReactNativeWebView: frame
      ? undefined
      : { postMessage: (message: string) => void told.push(JSON.parse(message)) },
  });
  Object.defineProperty(document, "currentScript", {
    configurable: true,
    value: { remove: () => (removed += 1) },
  });
  document.body.innerHTML = `<div id="og-card">${html}</div>`;
  const code = ownScript(whole(html, saved, frame ? SEAL : undefined));
  // oxlint-disable-next-line no-new-func -- the page runs it as its first script
  new Function("parent", code)({ postMessage: (message: never) => void told.push(message) });
  window.dispatchEvent(new Event("DOMContentLoaded"));
  await settle();
}

const last = (type: string) => told.filter((each) => each["type"] === type).at(-1);
const filled = () => readDecisionCardControls(last("opengeni.card.controls"), t)!;
const field = (name: string) => document.querySelector<HTMLInputElement>(`[name="${name}"]`)!;

/** What a person's own hand does, as a browser marks it. */
async function byHand(target: Element, event: Event) {
  Object.defineProperty(event, "isTrusted", { value: true });
  target.dispatchEvent(event);
  await settle();
}

beforeEach(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(async () => {
  await GlobalRegistrator.unregister();
});

describe("what a card's own controls say", () => {
  test("a slider, a list, a pick, an option, a day and a text, in words and as values", async () => {
    await draw(`
      <label><span data-name>Deposit</span><input name="deposit" type="range" min="0" max="50" value="30" data-says="45,000 (30%)"></label>
      ${["Alder", "Bakken", "Dahl", "Elm"]
        .map(
          (name) =>
            `<label><input type="checkbox" name="customers" value="${name}"${name === "Elm" ? "" : " checked"}><span data-name>${name}</span></label>`,
        )
        .join("")}
      <label><input type="radio" name="plan" value="a"><span data-name>Plan A</span></label>
      <label><input type="radio" name="plan" value="b" checked><span data-name>Plan B</span></label>
      <label>Room <select name="room"><option value="1">Blue</option><option value="2" selected>Green</option></select></label>
      <label>Day <input type="date" name="day" value="2026-02-03"></label>
      <label>Note <input type="text" name="note" value="Ring first"></label>`);
    expect(filled().fields).toEqual({
      deposit: "30",
      customers: ["Alder", "Bakken", "Dahl"],
      plan: "b",
      room: "2",
      day: "2026-02-03",
      note: "Ring first",
    });
    const said = filled().said.replace(/\s/gu, " ");
    expect(said).toContain("Deposit 45,000 (30%). 3 of 4. Not Elm. Plan B. Room Green.");
    expect(said).toContain("Note: Ring first");
    expect(filled()).toMatchObject({ problem: null, edited: false });
  });

  test("a password, a file and a field without a name stay in the page", async () => {
    await draw(
      `<input type="password" name="code" value="secret"><input type="file" name="file"><input value="search"><input name="kept" value="yes" disabled>`,
    );
    expect(filled().fields).toEqual({});
    expect(JSON.stringify(told)).not.toContain("secret");
  });

  test("only the person's own hand counts as a change", async () => {
    await draw(`<label>Share <input name="share" type="number" value="30"></label>`);
    field("share").value = "35";
    field("share").dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(filled()).toMatchObject({ fields: { share: "35" }, edited: false });
    field("share").value = "40";
    await byHand(field("share"), new Event("input", { bubbles: true }));
    expect(filled()).toMatchObject({ fields: { share: "40" }, edited: true, said: "Share 40" });
  });

  test("drawn again, it shows what the person had set and tells the agent's own script", async () => {
    await draw(
      `<input name="share" type="number" value="30">
       <input type="checkbox" name="who" value="a" checked><input type="checkbox" name="who" value="b">`,
      { saved: { share: "40", who: ["b"] } },
    );
    expect(filled()).toMatchObject({ fields: { share: "40", who: ["b"] }, edited: true });
  });

  test("a control that isn't filled in is the card's problem, by name", async () => {
    await draw(`<label>Reason <input name="reason" required></label>`);
    expect(filled().problem).toMatch(/^Reason/u);
  });

  test("what a page sends is checked before anything is made of it", () => {
    expect(readDecisionCardControls(null, t)).toBeNull();
    expect(readDecisionCardControls({ controls: "all" }, t)).toBeNull();
    const read = readDecisionCardControls(
      {
        controls: [
          null,
          { name: "", kind: "value", value: "1" },
          { name: "odd", kind: "script", value: "1" },
          { name: "list", kind: "many", value: ["a", 2, null], on: ["A", {}], off: "B" },
        ],
        problem: { toString: "no" },
      },
      t,
    );
    expect(read).toEqual({ fields: { list: ["a"] }, said: "A", problem: null, edited: false });
    const long = readDecisionCardControls(
      { controls: [{ name: "text", kind: "text", value: "x".repeat(20_001), says: "x" }] },
      t,
    )!;
    expect(long.problem).toBeTruthy();
  });

  test("only HTML with a named control waits for what it says", () => {
    expect(decisionCardHasControls('<input type="range" name="share">')).toBe(true);
    expect(decisionCardHasControls("<textarea rows=2 name = 'text'></textarea>")).toBe(true);
    expect(decisionCardHasControls('<input type="search"><p name="x">Chart</p>')).toBe(false);
  });
});

describe("a card's page", () => {
  test("its own script comes first and removes itself, with the seal in it", async () => {
    const page = whole(`<script>window.agent = 1</script>`, null, SEAL);
    expect(page.indexOf(SEAL)).toBeGreaterThan(-1);
    expect(page.indexOf(SEAL)).toBeLessThan(page.indexOf("window.agent"));
    expect(page.split(SEAL).length).toBe(2);
    await draw("<p>Chart</p>", { frame: true });
    expect(removed).toBe(1);
  });

  test("what the person wrote can't end the script it is kept in", () => {
    const page = whole("<p></p>", { note: "</script><script>alert(1)</script>" });
    expect(page).not.toContain("<script>alert(1)");
  });

  test("in a frame, a finger or a key counts only when it is the person's", async () => {
    await draw("<p id=text>Chart</p>", { frame: true });
    const down = () => new PointerEvent("pointerdown", { isPrimary: true, bubbles: true });
    const key = () => new KeyboardEvent("keydown", { key: "y", bubbles: true });
    const target = document.querySelector("#text")!;
    target.dispatchEvent(down());
    target.dispatchEvent(key());
    await settle();
    expect(last("opengeni.card.drag")).toBeUndefined();
    expect(last("opengeni.card.key")).toBeUndefined();
    await byHand(target, down());
    await byHand(target, key());
    expect(last("opengeni.card.drag")).toMatchObject({ seal: SEAL, phase: "start" });
    expect(last("opengeni.card.key")).toMatchObject({ seal: SEAL, key: "y" });
  });

  test("letting go of a card that was dragged doesn't press what was under the finger", async () => {
    await draw(`<button id="row" type="button">Alder</button>`);
    const row = document.querySelector("#row")!;
    let pressed = 0;
    row.addEventListener("click", () => (pressed += 1));
    const at = (type: string, screenX: number) =>
      byHand(row, new PointerEvent(type, { isPrimary: true, bubbles: true, screenX }));
    const click = () => byHand(row, new MouseEvent("click", { bubbles: true, detail: 1 }));
    await at("pointerdown", 100);
    await at("pointermove", 105);
    await click();
    expect(pressed).toBe(1);
    await at("pointerdown", 100);
    await at("pointermove", 130);
    await click();
    expect(pressed).toBe(1);
  });

  test("in large text it keeps the size its width has room for", async () => {
    const style: { webkitTextSizeAdjust?: string } = {};
    Object.defineProperty(document.documentElement, "style", { value: style });
    const size = () => Math.round(Number.parseFloat(style.webkitTextSizeAdjust ?? "100"));
    const page = decisionCardHtmlDocument({
      html: "<p>Chart</p>",
      saved: null,
      colors: COLORS,
      scheme: "light",
      textScale: 2,
    });
    Object.assign(window, { ReactNativeWebView: { postMessage: () => {} } });
    Object.defineProperty(document, "currentScript", {
      configurable: true,
      value: { remove: () => {} },
    });
    document.body.innerHTML = "<div id=og-card><p>Chart</p></div>";
    // Too wide until the text is at most one and a half times as large.
    Object.defineProperty(document.body, "clientWidth", { value: 300 });
    Object.defineProperty(document.body, "scrollWidth", {
      get: () => (size() > 150 ? 340 : 300),
    });
    // oxlint-disable-next-line no-new-func -- the page runs it as its first script
    new Function("parent", ownScript(page))({ postMessage: () => {} });
    window.dispatchEvent(new Event("DOMContentLoaded"));
    expect(size()).toBe(150);
  });
});
