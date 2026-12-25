import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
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

const whole = (html: string, saved: DecisionCardFieldValues | null = null) =>
  decisionCardHtmlDocument({ html, saved, colors: COLORS, scheme: "light" });

/** The card's own script in a page, the first one there. */
const ownScript = (page: string) =>
  [...page.matchAll(/<script>([\s\S]*?)<\/script>/gu)]
    .map((each) => each[1]!)
    .find((code) => code.includes("[SAVED,SCALE]"))!;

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
  const code = ownScript(whole(html, saved));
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

  test("the small text beside a name isn't part of it, and lines never run together", async () => {
    const guest = (name: string, detail: string, on = true) =>
      `<label class="form-check"><input type="checkbox" name="${name}" value="yes"${on ? " checked" : ""}><span class="form-check-label">${name}<br><span class="text-small">${detail}</span></span></label>`;
    await draw(
      guest("Fjord Hotell", "412,000 kr, 4 December") +
        guest("Lysefjord Camping", "122,000 kr, 14 August", false) +
        `<label>Subject: <input name="subject" value="Hello"></label>
        <label><input type="radio" name="van" value="a" checked><div>The old van</div><div>Until May</div></label>`,
    );
    expect(filled().lines).toEqual([
      "Fjord Hotell",
      "Lysefjord Camping: no",
      "Subject: Hello",
      "The old van, Until May",
    ]);
  });

  test("small text is said when it tells two apart, or is all there is", async () => {
    await draw(`
      <label><input type="checkbox" name="kari1" checked><span style="display:inline">Kari</span><span class="text-small" style="display:inline">Monday (early)</span></label>
      <label><input type="checkbox" name="kari2" checked>Kari<br><small>Tuesday</small></label>
      <label><input type="checkbox" name="copy" checked><small>Send me a copy</small></label>`);
    expect(filled().lines).toEqual(["Kari Monday (early)", "Kari, Tuesday", "Send me a copy"]);
  });

  test("small text above a value is its name", async () => {
    await draw(`
      <label><small style="display:block">Deposit</small><strong>30 %</strong><input type="range" name="deposit" value="30" data-says="30 %"></label>
      <label><div><span class="text-muted" style="display:inline">Discount</span><b style="display:inline">10 %</b></div><input type="range" name="discount" value="10" data-says="10 %"></label>`);
    expect(filled().lines).toEqual(["Deposit, 30 % 30 %", "Discount 10 % 10 %"]);
  });

  test("a word or an amount that is partly bold stays in one piece", async () => {
    const bold = (text: string) => `<b style="display:inline">${text}</b>`;
    const labels = [
      `F${bold("jord")} Hotell`,
      `Pay $${bold("1,200")} now`,
      `Deposit (${bold("30 %")})`,
      `08:00–${bold("11:00")}`,
      `Send it now?<br>Goes to Kari`,
    ];
    await draw(
      labels
        .map(
          (label, at) =>
            `<label><input type="checkbox" name="n${at}" checked><span class="form-check-label">${label}</span></label>`,
        )
        .join(""),
    );
    expect(filled().lines).toEqual([
      "Fjord Hotell",
      "Pay $1,200 now",
      "Deposit (30 %)",
      "08:00–11:00",
      "Send it now? Goes to Kari",
    ]);
  });

  test("a password, a file and a field without a name stay in the page", async () => {
    await draw(
      `<input type="password" name="code" value="secret"><input type="file" name="file"><input value="search"><input name="kept" value="yes" disabled>`,
    );
    expect(filled().fields).toEqual({});
    expect(JSON.stringify(told)).not.toContain("secret");
  });

  test("only what the person's own hand changes counts as a change", async () => {
    await draw(`<label>Share <input name="share" type="number" value="30"></label>`);
    field("share").value = "35";
    field("share").dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(filled()).toMatchObject({ fields: { share: "35" }, edited: false });
    field("share").value = "40";
    await byHand(field("share"), new Event("input", { bubbles: true }));
    expect(filled()).toMatchObject({ fields: { share: "40" }, edited: true, said: "Share 40" });
  });

  test("so does what the page's own buttons change, without an event or as a new control", async () => {
    await draw(`<label>People <input name="people" type="number" value="2"></label>
      <button id="more" type="button">More</button><button id="plain" type="button">Show why</button>`);
    const press = (id: string) =>
      byHand(document.querySelector(`#${id}`)!, new MouseEvent("click", { bubbles: true }));
    await press("plain");
    expect(filled().edited).toBe(false);
    document.querySelector("#more")!.addEventListener("click", () => {
      field("people").value = "3";
      document
        .querySelector("#og-card")!
        .insertAdjacentHTML("beforeend", `<input type="hidden" name="guest" value="Kari">`);
    });
    await press("more");
    expect(last("opengeni.card.controls")!["controls"]).toEqual([
      expect.objectContaining({ name: "people", value: "3", edited: true }),
      expect.objectContaining({ name: "guest", value: "Kari", edited: true }),
    ]);
  });

  test("what a script sets later is told too, and nothing is told twice", async () => {
    await draw(`<label>Share <input name="share" type="number" value="30"></label>`);
    const times = () => told.filter((each) => each["type"] === "opengeni.card.controls").length;
    const before = times();
    field("share").value = "31";
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    expect(filled()).toMatchObject({ fields: { share: "31" }, edited: false });
    expect(times()).toBe(before + 1);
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
    expect(read).toEqual({
      fields: { list: ["a"] },
      said: "A",
      lines: ["A"],
      problem: null,
      edited: false,
    });
  });

  test("what the server wouldn't take is a problem the person sees", () => {
    const problem = (...controls: Record<string, unknown>[]) =>
      readDecisionCardControls(
        { controls: controls.map((each) => ({ kind: "text", value: "x", ...each })) },
        t,
      )!.problem;
    const many = (count: number) => Array.from({ length: count }, (_, at) => ({ name: `n${at}` }));
    expect(problem(...many(60))).toBeNull();
    expect(problem(...many(61))).toBeTruthy();
    expect(problem({ name: "n".repeat(60) })).toBeNull();
    expect(problem({ name: "n".repeat(61) })).toBeTruthy();
    const picked = (count: number) => ({
      name: "who",
      kind: "many",
      value: Array.from({ length: count }, String),
    });
    expect(problem(picked(200))).toBeNull();
    expect(problem(picked(201))).toBeTruthy();
    expect(problem({ name: "text", value: "x".repeat(20_001) })).toBeTruthy();
    // The words are never cut: what doesn't fit isn't sent.
    expect(problem({ name: "text", says: "x".repeat(9_000) })).toBeNull();
    expect(problem({ name: "text", says: "x".repeat(10_001) })).toBeTruthy();
    expect(problem({ name: "deposit", value: "30" }, { name: "deposit", value: "95" })).toBe(
      "Two things on this card have the same name, so it can't be sent.",
    );
  });

  test("a control without words of its own says its name and value", async () => {
    await draw(`
      <input type="hidden" name="send_to" value="everyone">
      <input type="hidden" name="nothing" value="">
      <input type="number" name="seats" value="6">
      <input type="checkbox" name="urgent" checked><input type="checkbox" name="invoice">
      <label>Letter <textarea name="letter">Dear Kari,

Thank you.</textarea></label>
      <label>Range <input type="range" name="range" value="40" data-says=""></label>`);
    expect(filled().lines).toEqual([
      "send_to: everyone",
      "seats: 6",
      "urgent",
      "invoice: no",
      "Letter: as written above",
      "Range: 40",
    ]);
    expect(filled().said).toBe(filled().lines.join(". "));
  });

  test("fields that share a name all go along, and come back where they were", async () => {
    const guests = `<label>First <input name="guest" value="Kari"></label><label>Second <input name="guest" value="Ola"></label>`;
    await draw(guests);
    expect(filled()).toMatchObject({
      fields: { guest: ["Kari", "Ola"] },
      said: "First: Kari, Second: Ola",
      problem: null,
    });
    await draw(guests, { saved: { guest: ["Kari", "Per"] } });
    expect(filled().fields).toEqual({ guest: ["Kari", "Per"] });
  });

  test("a choice and a field that share a name each come back as they were", async () => {
    const kinds = (type: string, other = "") => `
      <label><input type="${type}" name="who" value="Berg">Berg</label>
      <label><input type="${type}" name="who" value="Dahl">Dahl</label>
      <label>Other <input name="who" value="${other}"></label>`;
    const boxes = () => [...document.querySelectorAll<HTMLInputElement>("[name=who]")];
    const back = async (type: string, saved: string[]) => {
      await draw(kinds(type), { saved: { who: saved } });
      expect(filled().fields).toEqual({ who: saved });
      const [berg, dahl, other] = boxes();
      return [berg!.checked, dahl!.checked, other!.value];
    };
    for (const type of ["radio", "checkbox"]) {
      expect(await back(type, ["Dahl", "Kari"])).toEqual([false, true, "Kari"]);
      expect(await back(type, ["Dahl", ""])).toEqual([false, true, ""]);
      // Nothing was picked: the name in the field is theirs, not the choice.
      expect(await back(type, ["Dahl"])).toEqual([false, false, "Dahl"]);
      expect(await back(type, ["Dahl", "Dahl"])).toEqual([false, true, "Dahl"]);
    }
    expect(await back("checkbox", ["Berg", "Dahl", "Kari"])).toEqual([true, true, "Kari"]);
  });

  test("every control is in the words, however many there are", async () => {
    await draw(
      Array.from(
        { length: 41 },
        (_, at) =>
          `<label>Supplier ${at + 1} <input name="s${at}" value="Offer ${at + 1}"></label>`,
      ).join(""),
    );
    expect(filled().lines).toHaveLength(41);
    expect(filled().said).toEndWith("Supplier 41: Offer 41");
  });
});

describe("a card's page", () => {
  test("its own script comes first and removes itself", async () => {
    const page = whole(`<script>window.agent = 1</script>`);
    expect(page.indexOf("[SAVED,SCALE]")).toBeGreaterThan(-1);
    expect(page.indexOf("[SAVED,SCALE]")).toBeLessThan(page.indexOf("window.agent"));
    await draw("<p>Chart</p>", { frame: true });
    expect(removed).toBe(1);
  });

  test("it says that it has no controls, so that the card can stop waiting", async () => {
    await draw("<p>Chart</p>", { frame: true });
    expect(filled()).toEqual({ fields: {}, said: "", lines: [], problem: null, edited: false });
  });

  test("what the person wrote can't end the script it is kept in", () => {
    const page = whole("<p></p>", { note: "</script><script>alert(1)</script>" });
    expect(page).not.toContain("<script>alert(1)");
  });

  test("nothing it tells is about a finger or a key", async () => {
    await draw(`<p id=text>Chart</p>`, { frame: true });
    const text = document.querySelector("#text")!;
    const pointer = (type: string, screenX: number) =>
      byHand(text, new PointerEvent(type, { isPrimary: true, bubbles: true, screenX }));
    await pointer("pointerdown", 10);
    await pointer("pointermove", 300);
    await pointer("pointerup", 300);
    await byHand(text, new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(new Set(told.map((each) => each["type"]))).toEqual(new Set(["opengeni.card.controls"]));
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
