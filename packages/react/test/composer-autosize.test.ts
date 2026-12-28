import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  COMPOSER_MAX_LINES,
  COMPOSER_PHONE_MAX_LINES,
  applyComposerTextareaHeight,
  composerTextareaMaxHeight,
} from "../src/components/composer/textarea-height";
import { registerDom } from "./render-hook";

registerDom();

/** Records every `style.height` write; the element keeps its real declaration underneath. */
function trackHeightWrites(el: HTMLTextAreaElement): string[] {
  const writes: string[] = [];
  const style = el.style;
  const recording = new Proxy(style, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    set(target, property, value) {
      if (property === "height") writes.push(String(value));
      return Reflect.set(target, property, value, target);
    },
  });
  Object.defineProperty(el, "style", { configurable: true, get: () => recording });
  return writes;
}

describe("applyComposerTextareaHeight", () => {
  test("grows from overflow without writing height auto or 0", () => {
    const el = document.createElement("textarea");
    Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 40 });
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => 96 });
    Object.defineProperty(el, "offsetHeight", { configurable: true, get: () => 40 });
    el.style.height = "40px";
    const writes = trackHeightWrites(el);

    applyComposerTextareaHeight(el, 220);
    expect(writes).not.toContain("auto");
    expect(writes).not.toContain("0px");
    expect(writes).toEqual(["96px"]);
  });

  test("steady fit does not rewrite height", () => {
    const el = document.createElement("textarea");
    Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 40 });
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => 40 });
    Object.defineProperty(el, "offsetHeight", { configurable: true, get: () => 40 });
    el.style.height = "40px";
    const writes = trackHeightWrites(el);

    applyComposerTextareaHeight(el, 220, () => 40);
    expect(writes).toEqual([]);
    expect(el.style.height).toBe("40px");
  });

  test("caps at maxPx on grow", () => {
    const el = document.createElement("textarea");
    Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 40 });
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => 400 });
    Object.defineProperty(el, "offsetHeight", { configurable: true, get: () => 40 });

    applyComposerTextareaHeight(el, 220);
    expect(el.style.height).toBe("220px");
  });

  test("shrink writes only the final height — never auto or 0", () => {
    const el = document.createElement("textarea");
    Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(el, "offsetHeight", { configurable: true, get: () => 200 });
    el.style.height = "200px";
    const writes = trackHeightWrites(el);

    applyComposerTextareaHeight(el, 220, () => 48);
    expect(writes).toEqual(["48px"]);
    expect(writes).not.toContain("auto");
    expect(writes).not.toContain("0px");
  });
});

describe("composer line cap", () => {
  const matchMedia = window.matchMedia;
  afterEach(() => {
    window.matchMedia = matchMedia;
  });

  function textareaWithLines(lines: string | null): HTMLTextAreaElement {
    const el = document.createElement("textarea");
    el.style.lineHeight = "20px";
    el.style.paddingTop = "8px";
    el.style.paddingBottom = "8px";
    if (lines !== null) el.style.setProperty("--og-composer-max-lines", lines);
    document.body.append(el);
    return el;
  }

  function phone(matches: boolean) {
    window.matchMedia = ((query: string) =>
      ({
        matches: matches && query.includes("max-width"),
        media: query,
      }) as MediaQueryList) as typeof window.matchMedia;
  }

  test("grows to 9 lines on wider screens and 5 on a phone", () => {
    expect(COMPOSER_MAX_LINES).toBe(9);
    expect(COMPOSER_PHONE_MAX_LINES).toBe(5);
    const el = textareaWithLines(null);
    phone(false);
    expect(composerTextareaMaxHeight(el)).toBe(9 * 20 + 16);
    phone(true);
    expect(composerTextareaMaxHeight(el)).toBe(5 * 20 + 16);
    el.remove();
  });

  test("the --og-composer-max-lines token wins over the default", () => {
    const el = textareaWithLines("3");
    phone(false);
    expect(composerTextareaMaxHeight(el)).toBe(3 * 20 + 16);
    el.remove();
  });

  test("the token is 9 lines, and 5 below the phone breakpoint", () => {
    const tokens = readFileSync(new URL("../styles/tokens.css", import.meta.url), "utf8");
    expect(tokens).toContain("--og-composer-max-lines: 9;");
    expect(tokens).toMatch(
      /@media \(max-width: 639px\) \{\s*:root \{[^}]*--og-composer-max-lines: 5;/,
    );
  });
});
