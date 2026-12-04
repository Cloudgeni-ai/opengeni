/**
 * Visual-quality checks for apps (Sites) drawn with the Opengeni look
 * (`/__opengeni/ui.css`, `/__opengeni/charts.js`).
 *
 * - `siteVisualDefects` runs in the rendered page (pass it to a browser's
 *   evaluate, e.g. Playwright's `page.evaluate(siteVisualDefects)`) and lists
 *   what a reader would see as broken: the page scrolling sideways, text
 *   cut off, overlapping or off screen, text smaller than 12px, text below
 *   WCAG AA contrast, touch targets under 44px on a touch screen, cards
 *   in one grid row with different heights, margins that make a stack's or
 *   card's spacing uneven, and KPI cards stretched across the page.
 * - `siteDashboardFindings` also runs in the page and lists what makes a
 *   dashboard slow to read: prose in the first screen, headings written as
 *   sentences, too many KPIs, crowded line charts and long tables.
 * - `lintSiteStyles` reads an app's HTML or CSS and lists font sizes and
 *   spacing off the kit's scale.
 *
 * The CI gallery (`test/e2e/site-ui-visual-quality.browser.e2e.ts`) runs both on
 * agent-style dashboards at phone and desktop widths, light and dark.
 */

/** One problem found in a rendered page. */
export type SiteVisualDefect = {
  rule:
    | "page-overflow"
    | "text-offscreen"
    | "text-clipped"
    | "text-overlap"
    | "text-too-small"
    | "low-contrast"
    | "small-touch-target"
    | "uneven-cards"
    | "uneven-spacing"
    | "stretched-kpi";
  /** A short path to the element, e.g. `main > section:nth-of-type(2) > .og-kpi`. */
  where: string;
  /** The text involved (shortened) or the measured value. */
  detail: string;
};

export type SiteVisualCheckOptions = {
  /** Smallest text size in CSS px. Default 12. */
  minFontPx?: number;
  /** Smallest touch target in CSS px on a coarse pointer. Default 44. */
  minTouchPx?: number;
};

/**
 * Lists the visual defects in the current document. Self-contained (no
 * imports or outer variables), so it can be serialized into a page.
 */
export function siteVisualDefects(options: SiteVisualCheckOptions = {}): SiteVisualDefect[] {
  const minFont = options.minFontPx ?? 12;
  const minTouch = options.minTouchPx ?? 44;
  const out: SiteVisualDefect[] = [];
  const seen = new Set<string>();
  const vw = document.documentElement.clientWidth;
  const add = (rule: SiteVisualDefect["rule"], el: Element, detail: string) => {
    const where = path(el);
    const key = rule + "|" + where + "|" + detail;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ rule, where, detail });
  };
  function path(el: Element): string {
    const parts: string[] = [];
    let node: Element | null = el;
    while (node && node !== document.body && parts.length < 4) {
      const cls = [...node.classList].filter((c) => c.startsWith("og-"))[0];
      let part = node.id ? "#" + node.id : node.tagName.toLowerCase() + (cls ? "." + cls : "");
      const parent: Element | null = node.parentElement;
      if (!node.id && parent) {
        const same = [...parent.children].filter((c) => c.tagName === node!.tagName);
        if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(node) + 1) + ")";
      }
      parts.unshift(part);
      if (node.id) break;
      node = parent;
    }
    return parts.join(" > ");
  }
  const short = (t: string) => {
    const s = t.replace(/\s+/g, " ").trim();
    return s.length > 48 ? s.slice(0, 47) + "…" : s;
  };
  const visible = (el: Element) => {
    if (el.closest("[hidden]")) return false;
    const st = getComputedStyle(el);
    if (st.visibility === "hidden" || st.display === "none" || Number(st.opacity) === 0)
      return false;
    return el.getClientRects().length > 0;
  };
  // ---- colors -------------------------------------------------------------
  const probe = document.createElement("canvas").getContext("2d")!;
  type RGBA = [number, number, number, number];
  const rgba = (c: string): RGBA | null => {
    const m = c.match(/^rgba?\(([^)]+)\)$/);
    if (m) {
      const p = m[1]!
        .split(/[\s,/]+/)
        .filter(Boolean)
        .map(Number);
      return [p[0]!, p[1]!, p[2]!, p[3] ?? 1];
    }
    // Other color syntaxes (oklch, color-mix) normalised by a canvas.
    probe.fillStyle = "#000";
    probe.fillStyle = c;
    const v = String(probe.fillStyle);
    if (v.startsWith("#")) {
      const n = parseInt(v.slice(1), 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
    }
    const r = v.match(/^rgba?\(([^)]+)\)$/);
    if (!r) return null;
    const p = r[1]!
      .split(/[\s,/]+/)
      .filter(Boolean)
      .map(Number);
    return [p[0]!, p[1]!, p[2]!, p[3] ?? 1];
  };
  const over = (top: RGBA, under: RGBA): RGBA => {
    const a = top[3] + under[3] * (1 - top[3]);
    if (!a) return [0, 0, 0, 0];
    const mix = (i: 0 | 1 | 2) => (top[i] * top[3] + under[i] * under[3] * (1 - top[3])) / a;
    return [mix(0), mix(1), mix(2), a];
  };
  const lum = (c: RGBA) => {
    const ch = (v: number) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * ch(c[0]) + 0.7152 * ch(c[1]) + 0.0722 * ch(c[2]);
  };
  // The browser's own page colour (white, or dark under a dark color-scheme).
  const canvas: RGBA = (() => {
    const el = document.createElement("div");
    el.style.cssText = "position:absolute;width:0;height:0;background-color:Canvas";
    document.body.appendChild(el);
    const c = rgba(getComputedStyle(el).backgroundColor);
    el.remove();
    return c && c[3] >= 1 ? c : [255, 255, 255, 1];
  })();
  // The solid colour behind an element, or null when an image or gradient is.
  const backdrop = (el: Element): RGBA | null => {
    const layers: RGBA[] = [];
    for (let n: Element | null = el; n; n = n.parentElement) {
      const st = getComputedStyle(n);
      if (st.backgroundImage !== "none" && !n.classList.contains("og-table-wrap")) return null;
      const c = rgba(st.backgroundColor);
      if (c && c[3] > 0) {
        layers.push(c);
        if (c[3] >= 1) break;
      }
    }
    let base: RGBA = canvas;
    for (let i = layers.length - 1; i >= 0; i--) base = over(layers[i]!, base);
    return base;
  };
  const opacity = (el: Element) => {
    let o = 1;
    for (let n: Element | null = el; n; n = n.parentElement)
      o *= Number(getComputedStyle(n).opacity);
    return o;
  };
  // ---- text ---------------------------------------------------------------
  // Visually hidden text for screen readers (a 1px box that hides overflow).
  const screenReaderOnly = (el: Element) => {
    for (let n: Element | null = el; n && n !== document.body; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.overflow === "visible" && s.clipPath === "none" && s.clip === "auto") continue;
      const r = n.getBoundingClientRect();
      if (r.width <= 2 || r.height <= 2) return true;
    }
    return false;
  };
  type Line = { el: Element; node: Text; r: DOMRect };
  const lines: Line[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let t = walker.nextNode() as Text | null; t; t = walker.nextNode() as Text | null) {
    if (!t.data.trim()) continue;
    const el = t.parentElement;
    if (!el || el.closest("script,style,noscript,template,title,option,textarea")) continue;
    if (!visible(el) || screenReaderOnly(el)) continue;
    const range = document.createRange();
    range.selectNodeContents(t);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
    if (!rects.length) continue;
    const st = getComputedStyle(el);
    const size = parseFloat(st.fontSize);
    if (size < minFont - 0.01) add("text-too-small", el, short(t.data) + " (" + size + "px)");
    // Contrast, WCAG AA: 4.5:1, or 3:1 for large text (24px, or 18.66px bold).
    if (!el.closest(":disabled,[aria-disabled=true]")) {
      const svg = el instanceof SVGElement;
      const fg = rgba(svg ? st.fill : st.color);
      const bg = backdrop(el);
      if (fg && bg) {
        const a = fg[3] * opacity(el);
        const ink = over([fg[0], fg[1], fg[2], a], bg);
        const l1 = lum(ink),
          l2 = lum(bg);
        const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        const large = size >= 24 || (size >= 18.66 && Number(st.fontWeight) >= 700);
        if (ratio < (large ? 3 : 4.5) - 0.005)
          add("low-contrast", el, short(t.data) + " (" + ratio.toFixed(2) + ":1)");
      }
    }
    for (const r of rects) {
      lines.push({ el, node: t, r });
      // Off the screen, unless a scroll container keeps it reachable.
      if (r.right > vw + 1 || r.left < -1) {
        let reachable = false;
        for (let n: Element | null = el; n && n !== document.documentElement; n = n.parentElement) {
          const o = getComputedStyle(n).overflowX;
          if ((o === "auto" || o === "scroll") && n.scrollWidth > n.clientWidth) reachable = true;
        }
        if (!reachable) add("text-offscreen", el, short(t.data));
      }
      // Cut off by an ancestor that hides overflow (an ellipsis on one
      // line is a deliberate truncation, so it passes).
      for (let n: Element | null = el; n && n !== document.body; n = n.parentElement) {
        const ns = getComputedStyle(n);
        const ox = ns.overflowX,
          oy = ns.overflowY;
        // A scroll container keeps what it hides reachable, and clips for
        // its ancestors too.
        if (ox === "auto" || ox === "scroll" || oy === "auto" || oy === "scroll") break;
        const hx = ox === "hidden" || ox === "clip",
          hy = oy === "hidden" || oy === "clip";
        if (!hx && !hy) continue;
        const b = n.getBoundingClientRect();
        const bl = b.left + n.clientLeft,
          bt = b.top + n.clientTop;
        const br = bl + n.clientWidth,
          bb = bt + n.clientHeight;
        const ellipsis = ns.textOverflow === "ellipsis";
        if (hx && !ellipsis && (r.right > br + 1 || r.left < bl - 1))
          add("text-clipped", el, short(t.data));
        if (hy && (r.bottom > bb + 2 || r.top < bt - 2)) add("text-clipped", el, short(t.data));
      }
    }
  }
  // Overlapping text: lines from different text nodes sharing more than a
  // sliver of area.
  lines.sort((a, b) => a.r.top - b.r.top);
  for (let i = 0; i < lines.length; i++) {
    const a = lines[i]!;
    for (let j = i + 1; j < lines.length; j++) {
      const b = lines[j]!;
      if (b.r.top >= a.r.bottom) break;
      if (a.node === b.node) continue;
      const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
      const h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      if (w > 2 && h > Math.min(a.r.height, b.r.height) * 0.3)
        add("text-overlap", a.el, short(a.node.data) + " / " + short(b.node.data));
    }
  }
  // ---- layout ---------------------------------------------------------------
  if (document.documentElement.scrollWidth > vw + 1)
    add(
      "page-overflow",
      document.body,
      document.documentElement.scrollWidth + "px wide in " + vw + "px",
    );
  // Touch targets on a touch screen. Links inside running text and marks
  // inside charts are exempt (WCAG 2.5.8).
  if (matchMedia("(pointer: coarse)").matches) {
    const targets = document.querySelectorAll(
      "a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=tab],[tabindex]:not([tabindex='-1'])",
    );
    for (const el of targets) {
      if (el.closest("svg") || !visible(el) || el.closest(":disabled")) continue;
      if (el.tagName === "A" && getComputedStyle(el).display === "inline") continue;
      // A checkbox or radio inside its label is reached through the label.
      if (el.matches("input[type=checkbox],input[type=radio]") && el.closest("label")) continue;
      const r = el.getBoundingClientRect();
      if (Math.min(r.width, r.height) < minTouch - 0.5)
        add(
          "small-touch-target",
          el,
          short((el as HTMLElement).innerText || el.getAttribute("aria-label") || el.tagName) +
            " (" +
            Math.round(r.width) +
            "×" +
            Math.round(r.height) +
            ")",
        );
    }
  }
  // Cards side by side in a grid row should end on the same line.
  for (const grid of document.querySelectorAll("body *")) {
    if (getComputedStyle(grid).display !== "grid" || !visible(grid)) continue;
    const cards = [...grid.children].filter((c) => {
      if (!visible(c)) return false;
      const s = getComputedStyle(c);
      return parseFloat(s.borderTopWidth) > 0 && parseFloat(s.borderBottomWidth) > 0;
    });
    const rows = new Map<number, Element[]>();
    for (const c of cards) {
      const top = Math.round(c.getBoundingClientRect().top);
      rows.set(top, [...(rows.get(top) ?? []), c]);
    }
    for (const row of rows.values()) {
      if (row.length < 2) continue;
      const hs = row.map((c) => c.getBoundingClientRect().height);
      if (Math.max(...hs) - Math.min(...hs) > 1)
        add("uneven-cards", row[0]!, hs.map((h) => Math.round(h)).join(" / ") + "px");
    }
  }
  // Spacing rhythm: a stack (a grid or flex column with a gap) is spaced by
  // its gap, and a card by its padding. A margin on a stack's item, or the
  // first or last thing in an item or a card, adds space only there.
  const inFlow = (el: Element) => {
    const s = getComputedStyle(el);
    return (
      visible(el) && s.position !== "absolute" && s.position !== "fixed" && s.display !== "contents"
    );
  };
  const edges = (box: Element) => {
    // Only boxes holding blocks: an inline child's box is its text, not its line.
    if ([...box.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim()))
      return;
    const kids = [...box.children].filter(inFlow);
    if (kids.some((k) => getComputedStyle(k).display.startsWith("inline"))) return;
    const first = kids[0],
      last = kids[kids.length - 1];
    const bs = getComputedStyle(box);
    if (!first || !last || bs.display.includes("flex") || bs.display.includes("grid")) return;
    const b = box.getBoundingClientRect();
    const padTop = parseFloat(bs.paddingTop) + parseFloat(bs.borderTopWidth);
    const padBottom = parseFloat(bs.paddingBottom) + parseFloat(bs.borderBottomWidth);
    // Space that the edge item's own margin adds (a stretched grid cell's
    // spare height is not a margin).
    const lead = Math.min(
      first.getBoundingClientRect().top - b.top - padTop,
      parseFloat(getComputedStyle(first).marginTop),
    );
    const trail = Math.min(
      b.bottom - padBottom - last.getBoundingClientRect().bottom,
      parseFloat(getComputedStyle(last).marginBottom),
    );
    if (lead > 1)
      add("uneven-spacing", first, Math.round(lead) + "px margin before the first item");
    if (trail > 1) add("uneven-spacing", last, Math.round(trail) + "px margin after the last item");
  };
  for (const box of document.querySelectorAll("body *")) {
    if (!visible(box)) continue;
    const s = getComputedStyle(box);
    const column =
      s.display.includes("grid") ||
      (s.display.includes("flex") && s.flexDirection.startsWith("column"));
    if (column && parseFloat(s.rowGap) > 0)
      for (const item of [...box.children].filter(inFlow)) {
        const is = getComputedStyle(item);
        if (parseFloat(is.marginTop) > 0.5 || parseFloat(is.marginBottom) > 0.5)
          add(
            "uneven-spacing",
            item,
            "margin " + is.marginTop + " / " + is.marginBottom + " inside a " + s.rowGap + " gap",
          );
        edges(item);
      }
    else if (
      parseFloat(s.borderTopWidth) > 0 &&
      parseFloat(s.borderBottomWidth) > 0 &&
      parseFloat(s.paddingTop) > 0
    )
      edges(box);
  }
  // A few KPI cards should stay card-sized, not stretch across the page.
  for (const kpi of document.querySelectorAll(".og-kpi"))
    if (visible(kpi) && kpi.getBoundingClientRect().width > 360)
      add("stretched-kpi", kpi, Math.round(kpi.getBoundingClientRect().width) + "px wide");
  return out;
}

/** One information-design problem found in a rendered dashboard. */
export type SiteDashboardFinding = {
  rule: "prose-heavy" | "sentence-heading" | "too-many-kpis" | "crowded-line" | "long-table";
  /** A short path to the element, or `body` for the page as a whole. */
  where: string;
  /** The text involved (shortened) or the measured value. */
  detail: string;
};

/**
 * Lists what makes a rendered dashboard hard to read at a glance: paragraphs
 * of prose in the first screen, headings written as sentences, more than six
 * KPIs in a row, line charts with more than five unhighlighted series, and
 * tables showing more than 25 rows at once. Self-contained, like
 * `siteVisualDefects`, so it can be passed to a browser's evaluate.
 */
export function siteDashboardFindings(): SiteDashboardFinding[] {
  const out: SiteDashboardFinding[] = [];
  const where = (el: Element) => {
    const parts: string[] = [];
    for (
      let e: Element | null = el;
      e && e !== document.body && parts.length < 3;
      e = e.parentElement
    ) {
      const cls = [...e.classList].find((c) => c.startsWith("og-"));
      parts.unshift(
        e.id ? `#${e.id}` : cls ? `${e.tagName.toLowerCase()}.${cls}` : e.tagName.toLowerCase(),
      );
    }
    return parts.join(" > ");
  };
  const shown = (el: Element) => {
    if (el.closest("[hidden],details:not([open]) > :not(summary)")) return false;
    const st = getComputedStyle(el);
    return st.display !== "none" && st.visibility !== "hidden" && el.getClientRects().length > 0;
  };
  const words = (t: string) => t.split(/\s+/).filter((w) => /[A-Za-z]{2}/.test(w));
  const data =
    "svg,table,button,select,input,textarea,nav,[role=tab],[role=tablist],.og-kpi,.og-chart,.og-bars,.og-legend,.og-badge,summary,code,pre";
  const headings = "h1,h2,h3,h4,.og-title,.og-heading,caption";
  // Prose in the first screen: blocks of six or more words, outside headings
  // and data.
  let prose = 0;
  let sample = "";
  for (const el of document.querySelectorAll("p,li,blockquote,div,section,dd")) {
    if (!shown(el) || el.closest(data) || el.matches(headings) || el.closest(headings)) continue;
    let text = "";
    for (const n of el.childNodes)
      if (
        n.nodeType === 3 ||
        (n.nodeType === 1 &&
          getComputedStyle(n as Element).display.startsWith("inline") &&
          !(n as Element).matches(data))
      )
        text += n.textContent;
    const ws = words(text);
    if (ws.length < 6 || el.getBoundingClientRect().top + scrollY >= innerHeight) continue;
    prose += ws.length;
    sample ||= text.trim().replace(/\s+/g, " ").slice(0, 60);
  }
  if (prose > 30)
    out.push({
      rule: "prose-heavy",
      where: "body",
      detail: `${prose} words of prose in the first screen: "${sample}…"`,
    });
  for (const el of document.querySelectorAll(headings)) {
    if (!shown(el)) continue;
    const t = (el.textContent || "").trim().replace(/\s+/g, " ");
    const n = t.split(" ").length;
    if (n > 8 || /; /.test(t) || (n >= 4 && /[.!]$/.test(t)))
      out.push({ rule: "sentence-heading", where: where(el), detail: t.slice(0, 80) });
  }
  for (const row of document.querySelectorAll(".og-kpis")) {
    const n = [...row.children].filter(shown).length;
    if (n > 6) out.push({ rule: "too-many-kpis", where: where(row), detail: `${n} KPIs` });
  }
  for (const svg of document.querySelectorAll("svg")) {
    const lines = svg.querySelectorAll("path.og-line");
    if (shown(svg) && lines.length > 5 && !svg.querySelector(".og-line-hl"))
      out.push({ rule: "crowded-line", where: where(svg), detail: `${lines.length} lines` });
  }
  for (const table of document.querySelectorAll("table")) {
    const rows = [...table.querySelectorAll("tbody tr")].filter(shown).length;
    if (shown(table) && rows > 25)
      out.push({ rule: "long-table", where: where(table), detail: `${rows} rows shown` });
  }
  return out;
}

/** One finding from `lintSiteStyles`. */
export type SiteStyleFinding = {
  rule: "font-size-too-small" | "font-size-off-scale" | "spacing-off-scale";
  /** The declaration, e.g. `padding: 14px 18px`. */
  declaration: string;
};

/** Text sizes an app may use, in rem (12, 13, 14, 16, 18, 20, 24, 28, 32px): the kit's tokens (12–28px) plus 18, 24 and 32px for an app's own display text. */
export const SITE_UI_FONT_SCALE_REM = [0.75, 0.8125, 0.875, 1, 1.125, 1.25, 1.5, 1.75, 2] as const;
/** Spacing steps in px (padding, margin, gap). */
export const SITE_UI_SPACE_SCALE_PX = [
  0, 1, 2, 4, 6, 8, 12, 16, 20, 24, 28, 32, 40, 44, 48, 56, 64, 72, 80, 96,
] as const;

/**
 * Lists font sizes and spacing off the Opengeni look's scale in an app's
 * CSS: `<style>` blocks and `style` attributes of HTML, or a stylesheet.
 * `rem`/`em`/`px` lengths are checked; `%`, `vw`, `clamp()` and `var()` are
 * left alone.
 */
export function lintSiteStyles(source: string): SiteStyleFinding[] {
  const css: string[] = [];
  if (/<[a-z!]/i.test(source)) {
    const html = source.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>|<!--[\s\S]*?-->/gi, "");
    for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) css.push(m[1]!);
    for (const m of html.matchAll(/\sstyle\s*=\s*("([^"]*)"|'([^']*)')/gi))
      css.push(m[2] ?? m[3] ?? "");
  } else css.push(source);
  const findings: SiteStyleFinding[] = [];
  const px = (v: string): number | null => {
    const m = v.match(/^(-?[\d.]+)(px|rem|em)?$/);
    if (!m) return null;
    const n = parseFloat(m[1]!);
    return m[2] === "rem" || m[2] === "em" ? n * 16 : m[2] === "px" || n === 0 ? n : null;
  };
  const fonts = new Set<number>(SITE_UI_FONT_SCALE_REM.map((r) => r * 16));
  const spaces = new Set<number>(SITE_UI_SPACE_SCALE_PX);
  for (const block of css) {
    const text = block.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const m of text.matchAll(
      /(?:^|[;{\s])(font-size|font|padding(?:-[a-z]+)*|margin(?:-[a-z]+)*|gap|row-gap|column-gap)\s*:\s*([^;}]+)/gi,
    )) {
      const prop = m[1]!.toLowerCase();
      const value = m[2]!.trim().replace(/\s*!important$/, "");
      const declaration = prop + ": " + value;
      if (prop === "font-size" || prop === "font") {
        // `font: 500 0.875rem/1.43 …`: the size is the token before a `/` or the family.
        const token =
          prop === "font-size"
            ? value
            : (value.match(/(?:^|\s)(-?[\d.]+(?:px|rem|em))(?=\/|\s)/)?.[1] ?? "");
        const size = px(token);
        if (size == null) continue;
        if (size < 12) findings.push({ rule: "font-size-too-small", declaration });
        else if (!fonts.has(Math.round(size * 100) / 100))
          findings.push({ rule: "font-size-off-scale", declaration });
        continue;
      }
      // Check each plain length; `auto`, percentages, viewport units and
      // functions such as var() and calc() are left alone.
      let plain = value;
      for (let prev = ""; prev !== plain;) {
        prev = plain;
        plain = plain.replace(/[a-z-]+\([^()]*\)/gi, " ");
      }
      for (const part of plain.split(/\s+/)) {
        const v = px(part);
        if (v != null && !spaces.has(Math.abs(Math.round(v * 100) / 100))) {
          findings.push({ rule: "spacing-off-scale", declaration });
          break;
        }
      }
    }
  }
  return findings;
}
