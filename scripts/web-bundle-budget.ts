/**
 * Byte budgets for the pages people land on, measured from the production
 * build's Vite manifest. The build's eager-graph check (apps/web/vite-eager-graph.ts)
 * fails when a page loads code it never imports; this gate fails when a page's
 * own code grows. CI runs it right after the production web build.
 *
 * Each limit is the measured size plus 1% or 8 KiB, whichever is larger,
 * rounded up to a whole KiB, and a page may load 3 more files. The headroom
 * lets PRs queued together each add a little without failing the batch. When a
 * change grows a page on purpose, rebuild (`bun run --cwd apps/web build`),
 * run `bun run check:web-bundle-budget`, and replace that page's measurement
 * with the new one in the same PR, saying why in the PR.
 */
import { appendFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";

export const KIB = 1024;

/** A page may load this many files more than measured. */
export const FILE_HEADROOM = 3;

/** Measured size plus 1% or 8 KiB, whichever is larger, rounded up to a whole KiB. */
export function budgetFor(measured: number): number {
  if (!Number.isSafeInteger(measured) || measured < 0) {
    throw new TypeError("a measured size must be a non-negative integer");
  }
  return Math.ceil((measured + Math.max(measured * 0.01, 8 * KIB)) / KIB) * KIB;
}

export type ManifestEntry = {
  file: string;
  imports?: string[];
  css?: string[];
  isEntry?: boolean;
};
export type Manifest = Record<string, ManifestEntry>;

export type PageGraph = Readonly<{
  name: string;
  /** Route modules loaded with the entry, as manifest key suffixes. */
  routes: readonly string[];
  /** Measured raw bytes, gzip bytes and file count (index.html, JS and CSS). */
  measured: Readonly<{ raw: number; gzip: number; files: number }>;
}>;

/**
 * Linux/x64, Bun 1.4.5, NODE_ENV=production, 2 Dec 2026 (GK round 21). The
 * Console overview and API keys pages were 2.80 MB / 781 KB / 84 files before
 * YAML became on-demand; a Console session, agent and the Members or Usage
 * pages were 4.66 MB, 5.96 MB and 6.03 MB raw (1.35, 1.77, 1.80 MB gzip)
 * before the conversation hooks, model marks and models UI got leaf chunks
 * and the transcript, agent editor and test chat loaded on demand. The leaf
 * chunks add 5 files and 13 KB raw (8 KB gzip) to a chat opened directly.
 * The two chat pages were measured again on 7 Dec 2026, when the recorder the
 * composer's microphone uses learned to reopen a silent microphone and move its
 * live transcript to the new input (about 8 KB raw, 1.6 KB gzip, on main's
 * 5.15 MB and 5.42 MB raw then).
 * The first load and sign-in page were measured again on 8 Dec 2026, when
 * meetings learned to keep images pinned to a moment: the image shapes in the
 * recordings contract and the desktop app-shot route that sends a shortcut's
 * screenshot to the meeting being recorded add about 6.5 KB raw (1.2 KB gzip)
 * on main's 2.32 MB and 2.34 MB raw then.
 * The two chat pages were measured again on 9 Dec 2026, when the Inbox became
 * one calm list (#8722): its grouped rows and the Inbox settings moving to
 * Preferences shift the entry-aware split, which adds one small shared chunk
 * and about 4.5 KB raw (1.5 KB gzip) on main's 5.20 MB and 5.48 MB raw then.
 * The question form's choice rows and secret field, which that split had put
 * in a chunk every new chat loads, now stay with the form.
 * The Console pages were measured again on 9 Dec 2026, when the shared list
 * rows learned a desktop column header and page headers a sized ⋯ menu (calm
 * management pages): about 2.5 KB raw (0.6 KB gzip) on main's 2.73 MB raw then.
 * The two chat pages were measured again on 10 Dec 2026 for the calm
 * workbench (chats side by side, the one-tool session panel,
 * the calm chat header and the Details tool). It adds about 5.7 KB raw (0.9 KB
 * gzip) to the first load and every page on it, and about 37-40 KB raw (14 KB
 * gzip, 4 files) to the chat pages, the side pane and Details loading on
 * demand.
 * The two chat pages were measured again on 10 Dec 2026 for calm phones and
 * instant pages (#8719): the pasted-text chip, the New Chat audience gates
 * that decide when a paste may upload, the shared model picker and the
 * tap-to-reveal reply actions add about 15-16 KB raw (8 KB gzip, 1 file) on
 * main's 5.24 MB and 5.53 MB raw then.
 * The two chat pages were measured again on 11 Dec 2026, when the chat header
 * showed who can see a chat and its agent or model beside the title again
 * (#8834): the visibility mark, the agent read and the composer's model mark
 * add one small shared chunk and about 6 KB raw (2.2 KB gzip) on main's
 * 5.29 MB and 5.58 MB raw then.
 * The first load and sign-in page were measured again on 13 Dec 2026 (main
 * plus #8895), when the chat header's controls became 44 px touch boxes on
 * phones: their touch-only rules add about 2.4 KB of CSS to every page, on
 * main's 2.35 MB and 2.37 MB raw then.
 * The first load, sign-in page and Console pages were measured again on
 * 13 Dec 2026, when update approvals learned to show what changes (#8909).
 * The changes view's strings join the shared message catalog, and the line
 * diff's row builder moves into the contracts text diff the Console already
 * loads, so web and mobile share it; the new shared modules shift the
 * entry-aware split. Against main then, that adds about 1 KB raw (0.4 KB less
 * gzip) and one file to the first load and sign-in page, and about 6-7 KB raw
 * (1.6-1.8 KB gzip) and three small files to each Console page. The Skill
 * review code itself loads only with a chat.
 * The two chat pages were measured again on 15 Dec 2026 (main plus #8971),
 * when a tool refused for a missing card started asking for the card in the
 * chat. A chat now carries the card checkout and its return, the step that
 * continues the chat once the card is verified, the failed turn's Add a card
 * and Retry, and the new refusal event in the timeline; the row itself and
 * the dialog load on demand. That adds about 29 KB raw (10 KB gzip) and one
 * small shared chunk on main's 5.33 MB and 5.62 MB raw then.
 * The four Console pages that do not load the members and usage page were
 * measured again on 16 Dec 2026, when the model picker's shared modules learned
 * the Google Antigravity subscription (its name, payer text and Gemini mark).
 * Against main then that adds about 0.8 KB gzip to each of them; the other
 * pages stay inside their headroom.
 * The first load, sign-in page and those four Console pages were measured
 * again on 16 Dec 2026 (main plus #8975), when the composer learned to keep
 * host model context frozen with a message through submission and every
 * retry, including after a restart. Against main then that adds about 2.9 KB
 * raw (0.9 KB gzip) to the first load and sign-in page and about 2.7 KB raw
 * (0.8 KB gzip) to each of those Console pages, with no new files; the chat
 * pages stay inside their headroom.
 * The first load and sign-in page were measured again on 18 Dec 2026, when the
 * meeting recorder learned to lay itself out by its own width (container
 * queries instead of the viewport breakpoint), so a narrow column in a wide
 * window no longer squeezes the meeting name. Its container rules add about
 * 0.8 KB raw (0.1 KB gzip) of CSS to every page, with no new files, on main's
 * 2.40 MB and 2.42 MB raw then, which had grown to within 1 KB of the limit.
 * The four Console pages that do not load the members and usage page were
 * measured again on 19 Dec 2026, when live voice calls learned the GPT-Live
 * capability descriptor, the OpenAI live route and live video sharing. The
 * shared realtime module those pages already load grows by about 2.9 KB raw,
 * about 4.3 KB raw (0.8 KB gzip) per page with one new file, on main's
 * 2.82 MB raw then, which had grown to within 2.7 KB of the limit.
 * The chat opened directly page and the Console opened directly, Console API
 * keys and Console session pages were measured again on 19 Dec 2026, when
 * Stop, End call and dictation's Done stopped looking alike in the composer.
 * The new composer and call strings join the shared message catalog, the stop
 * control's optional confirmation field joins the contracts, and dictation's
 * full-row strip joins the composer. Against main then (whose chat page
 * already measured 5.40 MB raw, within 11 KB of its limit) that adds about
 * 17.5 KB raw (4.6 KB gzip) to the chat page and 3.9 KB raw (0.9 KB gzip) to
 * those Console pages, with no new files; the other pages except members and
 * usage stay inside their headroom.
 * All Console pages were measured again on 22 Dec 2026, when they stopped
 * loading the chat's model policy, rail context and machine hooks for the icons
 * beside them: 57 KB raw (17 KB gzip) and five files less on each.
 * The two chat pages were measured again on 26 Dec 2026, when a chat learned to
 * show the decision cards that wait in it. The chip and what counts for it add
 * about 13-15 KB raw (4 KB gzip). The stack itself loads only once a card waits,
 * which shifts the entry-aware split and adds two small shared chunks, on main's
 * 158 and 181 files then, the second already at its limit.
 */
export const PAGE_GRAPHS: readonly PageGraph[] = [
  { name: "first load", routes: [], measured: { raw: 2_399_335, gzip: 637_345, files: 54 } },
  {
    name: "chat opened directly",
    routes: ["src/routes/workspace.tsx", "src/routes/session-route.tsx"],
    // 14 Dec 2026: the shared session view's guided setup card and review (job
    // sources, cloud lines, plan, run now) and the agent setup SDK calls (#8916).
    // Measured again on 15 Dec 2026 with #8971's card checkout.
    // 22 Dec 2026: the largest chat hooks and pages became named hooks, whose
    // property names stay in the bundle: about 68 KB raw (18 KB gzip) here and
    // on the new-chat page, while the first load every page shares is 42 KB raw
    // (13 KB gzip) smaller.
    // 24 Dec 2026: the workspace's own archive time and "Never archive
    // automatically" in the chat's menus: about 5 KB of code. They also shift
    // the entry-aware split, which brings a few small meeting and dictation
    // helpers and longer import lists: in all about 25 KB raw (10 KB gzip) and
    // three files here and on the new-chat page, on main's 5.48 MB and 5.82 MB
    // raw then.
    // 24 Dec 2026: decision cards; their words, rules and the inbox count add 30 KB
    // raw (10 KB gzip) and two files here, and 10 KB raw (3 KB gzip) to every page.
    measured: { raw: 5_590_261, gzip: 1_639_446, files: 160 },
  },
  {
    name: "new chat in a workspace",
    routes: [
      "src/routes/workspace.tsx",
      "packages/react/src/app/routes/sessions-index.tsx",
      "src/routes/session-route.tsx",
    ],
    // 14 Dec 2026: as chat opened directly, plus the featured agent cards (#8916).
    // 22 Dec 2026: as chat opened directly, the named hooks.
    // 23 Dec 2026: a person's own shortcuts. Their code joins chunks this page
    // already had, but shifts how entry-aware splitting groups the transcript's
    // Markdown and motion code: two files more than main's 176, bytes unchanged.
    // 24 Dec 2026: as chat opened directly, "Never archive automatically".
    // 24 Dec 2026: decision cards, as above.
    // 29 Dec 2026: main had grown to 40 bytes under the gzip limit. Browser
    // accounts settling after one read add 56 bytes raw (119 gzip), which left it.
    measured: { raw: 5_984_753, gzip: 1_768_527, files: 181 },
  },
  {
    name: "sign-in page",
    routes: ["src/components/signed-out-page.tsx"],
    measured: { raw: 2_423_762, gzip: 647_265, files: 61 },
  },
  {
    name: "Console opened directly",
    routes: ["src/routes/console/shell.tsx", "src/routes/console/overview.tsx"],
    // 14 Dec 2026: the shared session view's guided setup card, its job sources
    // and cloud rows, and the agent setup contract and SDK calls it uses (#8916).
    // 19 Dec 2026: fits main 78fa43e6's measurement.
    // 24 Dec 2026: decision cards, as above.
    measured: { raw: 2_696_974, gzip: 731_123, files: 78 },
  },
  {
    name: "Console API keys opened directly",
    routes: ["src/routes/console/shell.tsx", "src/routes/console/api-keys.tsx"],
    // 14 Dec 2026: as Console opened directly (#8916).
    // 24 Dec 2026: decision cards, as above.
    measured: { raw: 2_696_537, gzip: 731_010, files: 77 },
  },
  {
    name: "Console session opened directly",
    routes: ["src/routes/console/shell.tsx", "src/routes/console/session-detail.tsx"],
    // 14 Dec 2026: as Console opened directly (#8916).
    // 24 Dec 2026: decision cards, as above.
    measured: { raw: 2_716_216, gzip: 737_936, files: 79 },
  },
  {
    name: "Console agent opened directly",
    routes: ["src/routes/console/shell.tsx", "src/routes/console/agent-detail.tsx"],
    // 14 Dec 2026: the agent page's guided setup (setup review, trigger summary,
    // tool picker and connect cards) and the featured ready-made agents (#8916).
    // 19 Dec 2026: fits main 78fa43e6's measurement.
    // 24 Dec 2026: decision cards, as above.
    measured: { raw: 2_739_886, gzip: 746_545, files: 82 },
  },
  {
    name: "Console members or usage opened directly",
    routes: ["src/routes/console/shell.tsx", "src/routes/console/organization-pages.tsx"],
    // 7 Dec 2026: the Billing page it embeds gained the shared PlanCard and
    // inline credit rows (#8603).
    // 10 Dec 2026: main's later pages plus the shared management primitives'
    // quiet icon button and detail-header inline actions (#8729).
    // 17 Dec 2026: the shared React package's class names gained their og
    // prefix (rounded-og-md, text-og-fg and so on), about 3 bytes per class
    // name with no new modules; every page grows about 25 KB raw (3 KB gzip)
    // and only this one left its headroom.
    // 19 Dec 2026: the clearer run controls; against main's 2.98 MB raw
    // (838.9 KB gzip, 107 files) then it adds about 19 KB raw (7.1 KB gzip)
    // and two files, which left its gzip headroom.
    // 24 Dec 2026: decision cards. The card screens load on demand; their words
    // and what the inbox count needs join shared chunks: about 20 KB raw (7 KB
    // gzip) and four files, on main's 2.84 MB raw (785 KB gzip, 97 files) then.
    // 29 Dec 2026: main had grown to 135 bytes under the gzip limit. The recent
    // sign-in before account deletion adds 35 bytes raw (142 gzip), which left it.
    measured: { raw: 2_885_570, gzip: 800_775, files: 101 },
  },
];

/** Single files: the largest first-load file, lazy chunk and stylesheet. */
export const FILE_MEASUREMENTS = {
  firstLoadFileGzip: 98_923,
  lazyChunkRaw: 833_296,
  lazyChunkGzip: 302_402,
  cssGzip: 54_854,
} as const;

/** Manifest keys a page loads: the entry and its routes, with their static imports. */
export function pageKeys(manifest: Manifest, routes: readonly string[]): Set<string> {
  const entries = Object.keys(manifest).filter((key) => manifest[key]!.isEntry);
  if (entries.length !== 1) throw new Error(`expected one web entry, found ${entries.length}`);
  const roots = [...entries];
  for (const route of routes) {
    const key = Object.keys(manifest).find((candidate) => candidate.endsWith(route));
    if (!key) throw new Error(`the bundle manifest has no route ${route}`);
    roots.push(key);
  }
  const seen = new Set<string>();
  const pending = [...roots];
  while (pending.length > 0) {
    const key = pending.pop()!;
    if (seen.has(key)) continue;
    const entry = manifest[key];
    if (!entry) throw new Error(`the bundle manifest is missing static import ${key}`);
    seen.add(key);
    pending.push(...(entry.imports ?? []));
  }
  return seen;
}

/** Files a page downloads: index.html plus each key's JS and CSS. */
export function pageFiles(manifest: Manifest, keys: Iterable<string>): Set<string> {
  const files = new Set<string>(["index.html"]);
  for (const key of keys) {
    files.add(manifest[key]!.file);
    for (const css of manifest[key]!.css ?? []) files.add(css);
  }
  return files;
}

export type Size = { raw: number; gzip: number };

export type Measurements = {
  pages: ReadonlyMap<string, Size & { files: number }>;
  firstLoadFileGzip: number;
  lazyChunk: Size;
  cssGzip: number;
};

type Unit = "raw" | "gzip" | "files";
export type BudgetLine = {
  label: string;
  unit: Unit;
  actual: number;
  measured: number;
  limit: number;
};

/** Every measured number beside its limit. */
export function budgetLines(input: Measurements): BudgetLine[] {
  const lines: BudgetLine[] = [];
  const bytes = (label: string, unit: "raw" | "gzip", actual: number, measured: number) =>
    lines.push({ label, unit, actual, measured, limit: budgetFor(measured) });
  for (const page of PAGE_GRAPHS) {
    const actual = input.pages.get(page.name);
    if (!actual) throw new Error(`no measurement for ${page.name}`);
    bytes(`${page.name} raw bytes`, "raw", actual.raw, page.measured.raw);
    bytes(`${page.name} gzip bytes`, "gzip", actual.gzip, page.measured.gzip);
    lines.push({
      label: `${page.name} files`,
      unit: "files",
      actual: actual.files,
      measured: page.measured.files,
      limit: page.measured.files + FILE_HEADROOM,
    });
  }
  const files = FILE_MEASUREMENTS;
  bytes("largest first-load file gzip", "gzip", input.firstLoadFileGzip, files.firstLoadFileGzip);
  bytes("largest lazy chunk raw", "raw", input.lazyChunk.raw, files.lazyChunkRaw);
  bytes("largest lazy chunk gzip", "gzip", input.lazyChunk.gzip, files.lazyChunkGzip);
  bytes("largest stylesheet gzip", "gzip", input.cssGzip, files.cssGzip);
  return lines;
}

export function checkBudgets(input: Measurements): string[] {
  return budgetLines(input)
    .filter((line) => line.actual > line.limit)
    .map((line) => {
      const headroom = line.unit === "files" ? FILE_HEADROOM : "headroom";
      return `${line.label}: ${line.actual} exceeds ${line.limit} (measured ${line.measured} plus ${headroom})`;
    });
}

/**
 * Room at or below this is worth a warning. In the 138 batch and main builds of
 * 20-24 Dec 2026, about three in four builds that grew a page grew it by no more
 * than this. It stays under the 8 KiB a new measurement starts with, so a page
 * that hasn't grown never warns.
 */
export const LOW_ROOM: Readonly<Record<Unit, number>> = {
  raw: 8 * KIB - 1,
  gzip: 2 * KIB,
  files: 0,
};

/** The run summary for a build that fits but is close to a limit, or null. */
export function lowRoomSummary(input: Measurements): string | null {
  const low = budgetLines(input).filter(
    (line) => line.actual <= line.limit && line.limit - line.actual <= LOW_ROOM[line.unit],
  );
  if (low.length === 0) return null;
  const shown = (line: BudgetLine, value: number) =>
    line.unit === "files" ? String(value) : `${(value / KIB).toFixed(1)} KiB`;
  return [
    "### Web bundle close to its limit",
    "",
    "This build passes. The next pull requests that grow these pages may not fit together.",
    "",
    "| Budget | Size | Limit | Room left |",
    "| --- | ---: | ---: | ---: |",
    ...low.map(
      (line) =>
        `| ${line.label} | ${shown(line, line.actual)} | ${shown(line, line.limit)} | ${shown(line, line.limit - line.actual)} |`,
    ),
    "",
  ].join("\n");
}

async function main(): Promise<void> {
  const distDir = path.resolve(import.meta.dir, "../apps/web/dist");
  const manifest = (await Bun.file(path.join(distDir, ".vite/manifest.json")).json()) as Manifest;
  const sizes = new Map<string, Size>();
  const size = async (file: string): Promise<Size> => {
    let known = sizes.get(file);
    if (!known) {
      const bytes = await Bun.file(path.join(distDir, file)).bytes();
      known = { raw: bytes.byteLength, gzip: Bun.gzipSync(bytes).byteLength };
      sizes.set(file, known);
    }
    return known;
  };
  const total = async (files: Iterable<string>) => {
    const all = await Promise.all([...files].map(size));
    return all.reduce((sum, item) => ({ raw: sum.raw + item.raw, gzip: sum.gzip + item.gzip }), {
      raw: 0,
      gzip: 0,
    });
  };

  const pages = new Map<string, Size & { files: number }>();
  for (const page of PAGE_GRAPHS) {
    const files = pageFiles(manifest, pageKeys(manifest, page.routes));
    pages.set(page.name, { ...(await total(files)), files: files.size });
  }
  const insights = Object.keys(manifest).find((key) => key.endsWith("src/routes/insights.tsx"));
  for (const page of PAGE_GRAPHS) {
    if (insights && pageKeys(manifest, page.routes).has(insights)) {
      throw new Error(`Insights must stay lazy, outside the ${page.name} graph`);
    }
  }

  const firstLoad = pageFiles(manifest, pageKeys(manifest, []));
  const firstLoadFileGzip = Math.max(
    ...(await Promise.all([...firstLoad].map(async (file) => (await size(file)).gzip))),
  );
  const assets = await readdir(path.join(distDir, "assets"));
  const lazy = await Promise.all(
    assets
      .filter((file) => file.endsWith(".js") && !firstLoad.has(`assets/${file}`))
      .map((file) => size(`assets/${file}`)),
  );
  const css = await Promise.all(
    assets.filter((file) => file.endsWith(".css")).map((file) => size(`assets/${file}`)),
  );
  const lazyChunk = {
    raw: Math.max(...lazy.map((item) => item.raw)),
    gzip: Math.max(...lazy.map((item) => item.gzip)),
  };
  const cssGzip = Math.max(...css.map((item) => item.gzip));

  console.log(
    JSON.stringify(
      { pages: Object.fromEntries(pages), firstLoadFileGzip, lazyChunk, cssGzip },
      null,
      2,
    ),
  );
  const failures = checkBudgets({ pages, firstLoadFileGzip, lazyChunk, cssGzip });
  if (failures.length > 0) {
    console.error(`web bundle budget failed:\n- ${failures.join("\n- ")}`);
    console.error(
      "If the growth is intended, replace the measurement in scripts/web-bundle-budget.ts and say why in the PR.",
    );
    process.exit(1);
  }
  // Only pushes (batches, main and release branches): a pull request's own build
  // says nothing about what is queued beside it.
  const { GITHUB_EVENT_NAME, GITHUB_STEP_SUMMARY } = process.env;
  const lowRoom = lowRoomSummary({ pages, firstLoadFileGzip, lazyChunk, cssGzip });
  if (lowRoom && GITHUB_STEP_SUMMARY && GITHUB_EVENT_NAME === "push") {
    try {
      appendFileSync(GITHUB_STEP_SUMMARY, `${lowRoom}\n`);
    } catch (error) {
      console.warn("could not write the run summary", error);
    }
  }
}

if (import.meta.main) await main();
