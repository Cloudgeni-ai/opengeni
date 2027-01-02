import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, symlink, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  IsolatedProcessLimitError,
  type IsolatedProcessLimits,
  IsolatedProcessStoppedError,
  isolatedProcessAvailable,
  runIsolatedProcess,
} from "./isolated-process";
import { DEFAULT_OCR_LANGUAGES } from "./limits";
import { type PageReading, pageText, repairUtf8 } from "./page-text";

const MIB = 1024 * 1024;

/** Memory one file may use, LibreOffice included: two fit in a default worker. */
const MEMORY_BYTES = 700 * MIB;
/**
 * Converting a very large spreadsheet takes more. Such a file is read again
 * with up to this much, alone, and for less time so others don't wait long.
 */
const LARGE_MEMORY_BYTES = 2_048 * MIB;
const LARGE_MILLISECONDS = 10 * 60 * 1000;
/**
 * Well above what ordinary large documents take. Only reading counts, never
 * waiting, so a file that never finishes fails with a reason instead of being
 * read again.
 */
const MILLISECONDS = 28 * 60 * 1000;
/** With a limited wait, both readings and the waits for memory end within this. */
const TOTAL_MILLISECONDS = 33 * 60 * 1000;
const RESULT_BYTES = 24 * MIB;
/** Room for converted copies and scratch files beside the original. */
const WORK_BYTES = 768 * MIB;

/** Hands out this process's memory: `take` resolves once `bytes` fit, with their release. */
export type DocumentParserMemory = {
  readonly totalBytes: number;
  /** The longest a read waits for its share when it sets no wait of its own. */
  readonly waitMilliseconds?: number;
  take(bytes: number, signal?: AbortSignal): Promise<() => void>;
};

/** Reading this file takes more than one file may use; it will again. */
export class DocumentTooLargeToReadError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      "This file is too large or complex to read. Split it into smaller files and upload them.",
      options,
    );
    this.name = "DocumentTooLargeToReadError";
  }
}

/** Other files are being read. This one wasn't, so it says nothing about the file. */
export class DocumentReadWaitingError extends Error {
  /** The file ran out of the ordinary share: start with the large one next time. */
  readonly large: boolean;

  constructor(options: ErrorOptions & { large?: boolean } = {}) {
    super("Other files are being read right now. Try again in a moment.", options);
    this.name = "DocumentReadWaitingError";
    this.large = options.large ?? false;
  }
}

/** The reading process ended without an answer, for example when the host ran out of memory. */
export class DocumentReadStoppedError extends Error {
  constructor(options?: ErrorOptions) {
    super("Reading this file stopped unexpectedly. Try again.", options);
    this.name = "DocumentReadStoppedError";
  }
}

// Reads a few pages at a time, so a long document never holds all its pages in
// memory. Writes one line of JSON per page: a `PageReading`.
//
// The parser reads a page's picture when the page has little or no text or
// shows a picture. Two things it misses in a PDF:
// - When a font doesn't say which characters it holds, the parser drops all of
//   the page's stored text. Then no text on the page is the stored one, and
//   the page is read again without pictures.
// - It doesn't see pictures inside other objects of a page (form XObjects).
//   PDFium finds them, and the parser reads the page as a picture.
const SCRIPT = `
import { readFileSync } from "node:fs";
export default async ({ args, write }) => {
  const load = async (url) => {
    const module = await import(url);
    return { ...module.default, ...module };
  };
  const { LiteParse } = await load(args.library);
  const common = { numWorkers: 1, quiet: true, ocrLanguage: args.ocrLanguages };
  const parser = new LiteParse({ ...common, ocrEnabled: true, includeComplexity: true });
  const bytes = readFileSync("file");
  const pdf = bytes.subarray(0, 1024).includes("%PDF-");
  let pictures;
  const showsHiddenPicture = async (number) => {
    if (!args.pdfium) return false;
    try {
      pictures ??= hiddenPictures((await load(args.pdfium)).PDFiumLibrary, bytes);
      return (await pictures)(number);
    } catch {
      return false;
    }
  };
  for await (const { result } of parser.parseBatches(bytes, { batchSize: 25 })) {
    const stored = new Map();
    const dropped = pdf
      ? result.pages.filter((page) => page.textItems.every((item) => item.confidence != null))
      : [];
    if (dropped.length) {
      const again = new LiteParse({
        ...common,
        ocrEnabled: false,
        targetPages: dropped.map((page) => page.pageNum).join(","),
      });
      for (const page of (await again.parse(bytes)).pages) stored.set(page.pageNum, page.text);
    }
    for (const page of result.pages) {
      const reading = { text: page.text, stored: stored.get(page.pageNum) || undefined };
      if (pdf && !page.complexity?.needsOcr && (await showsHiddenPicture(page.pageNum))) {
        try {
          const [shot] = await new LiteParse({ ...common, dpi: 200 }).screenshot(bytes, [
            page.pageNum,
          ]);
          reading.pictures = (await parser.parse(shot.imageBuffer)).text;
        } catch {}
      }
      write(JSON.stringify(reading) + "\\n");
    }
  }
};

const PAGE_SHARE = 0.05;
const IMAGE = 3;
const FORM = 5;
/** Tells whether a page has a picture inside a form that covers a twentieth of it or more. */
async function hiddenPictures(PDFiumLibrary, bytes) {
  const pdfium = (await PDFiumLibrary.init()).module;
  // PDFium asks for the parts it needs, so it holds no second copy of a large file.
  const readPart = pdfium.addFunction((_, position, buffer, size) => {
    pdfium.HEAPU8.set(bytes.subarray(position, position + size), buffer);
    return 1;
  }, "iiiii");
  const access = pdfium.wasmExports.malloc(12);
  new Uint32Array(pdfium.HEAPU8.buffer, access, 3).set([bytes.length, readPart, 0]);
  const document = pdfium._FPDF_LoadCustomDocument(access, 0);
  const matrix = pdfium.wasmExports.malloc(24);
  const multiply = (a, b) => [
    a[0] * b[0] + a[1] * b[2],
    a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2],
    a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4],
    a[4] * b[1] + a[5] * b[3] + b[5],
  ];
  const placed = (object, outer) => {
    pdfium._FPDFPageObj_GetMatrix(object, matrix);
    return multiply([...new Float32Array(pdfium.HEAPU8.buffer, matrix, 6)], outer);
  };
  const largest = (form, outer, depth) => {
    let area = 0;
    for (let index = 0; index < pdfium._FPDFFormObj_CountObjects(form); index++) {
      const object = pdfium._FPDFFormObj_GetObject(form, index);
      const type = pdfium._FPDFPageObj_GetType(object);
      if (type === IMAGE) {
        const [a, b, c, d] = placed(object, outer);
        area = Math.max(area, Math.abs(a * d - b * c));
      } else if (type === FORM && depth < 10) {
        area = Math.max(area, largest(object, placed(object, outer), depth + 1));
      }
    }
    return area;
  };
  return (number) => {
    const page = document && pdfium._FPDF_LoadPage(document, number - 1);
    if (!page) return false;
    const pageArea = pdfium._FPDF_GetPageWidthF(page) * pdfium._FPDF_GetPageHeightF(page);
    try {
      for (let index = 0; index < pdfium._FPDFPage_CountObjects(page); index++) {
        const object = pdfium._FPDFPage_GetObject(page, index);
        if (pdfium._FPDFPageObj_GetType(object) !== FORM) continue;
        const area = largest(object, placed(object, [1, 0, 0, 1, 0, 0]), 0);
        if (area >= PAGE_SHARE * pageArea) return true;
      }
      return false;
    } finally {
      pdfium._FPDF_ClosePage(page);
    }
  };
}
`;

/** The text of a PDF, Office file or image, read in a separate process. */
export async function readFileText(
  bytes: Uint8Array,
  options: {
    signal?: AbortSignal | undefined;
    memory?: DocumentParserMemory | undefined;
    /** The longest wait for memory; without it, the memory's own, or as long as it takes. */
    waitMilliseconds?: number | undefined;
    /** Start with the large share, for a file that already ran out of the ordinary one. */
    large?: boolean | undefined;
    /** Languages to read pictures in, as Tesseract names them: "eng", "nor+eng". */
    ocrLanguages?: string | undefined;
    /** One reading within limits; replaced in tests. */
    readWithin?: typeof readFileTextWithin;
  } = {},
): Promise<string> {
  const { signal, memory, readWithin = readFileTextWithin } = options;
  const waitMilliseconds = options.waitMilliseconds ?? memory?.waitMilliseconds;
  const total = memory?.totalBytes ?? Number.POSITIVE_INFINITY;
  const ordinary = Math.min(MEMORY_BYTES, total);
  const large = Math.min(LARGE_MEMORY_BYTES, total);
  const within = async (memoryBytes: number, milliseconds: number, wait = waitMilliseconds) => {
    const release = await takeMemory(memory, memoryBytes, signal, wait, memoryBytes > ordinary);
    try {
      return await readWithin(
        bytes,
        {
          milliseconds,
          memoryBytes,
          directoryBytes: bytes.byteLength + WORK_BYTES,
          resultBytes: RESULT_BYTES,
        },
        signal,
        options.ocrLanguages,
      );
    } finally {
      release?.();
    }
  };
  if (options.large && large > ordinary) return await within(large, LARGE_MILLISECONDS);
  const started = performance.now();
  try {
    return await within(ordinary, MILLISECONDS);
  } catch (error) {
    const outOfMemory =
      error instanceof DocumentTooLargeToReadError &&
      error.cause instanceof IsolatedProcessLimitError &&
      error.cause.limit === "memory";
    if (!outOfMemory || large <= ordinary) throw error;
    const left = TOTAL_MILLISECONDS - LARGE_MILLISECONDS - (performance.now() - started);
    return await within(
      large,
      LARGE_MILLISECONDS,
      waitMilliseconds === undefined ? undefined : Math.min(waitMilliseconds, left),
    );
  }
}

async function takeMemory(
  memory: DocumentParserMemory | undefined,
  bytes: number,
  signal: AbortSignal | undefined,
  waitMilliseconds: number | undefined,
  large: boolean,
): Promise<(() => void) | undefined> {
  if (!memory || waitMilliseconds === undefined) return await memory?.take(bytes, signal);
  if (waitMilliseconds <= 0) throw new DocumentReadWaitingError({ large });
  const timeout = AbortSignal.timeout(waitMilliseconds);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    return await memory.take(bytes, stop);
  } catch (error) {
    if (!stop.aborted) throw error;
    signal?.throwIfAborted();
    throw new DocumentReadWaitingError({ large, cause: error });
  }
}

/** The libraries stay outside bundles, so their own locations are looked up here. */
function libraryPath(name = "@llamaindex/liteparse"): string {
  return createRequire(import.meta.url).resolve(name);
}

/** Without it, only pictures inside other objects of a PDF page are missed. */
function pdfiumUrl(): string | undefined {
  try {
    return pathToFileURL(libraryPath("@hyzyla/pdfium")).href;
  } catch {
    return undefined;
  }
}

let installed: boolean | undefined;
/** Whether this process has the library at all; some server images leave it out. */
export function fileReaderInstalled(): boolean {
  if (installed === undefined) {
    try {
      libraryPath();
      installed = true;
    } catch {
      installed = false;
    }
  }
  return installed;
}

/** One reading of a file within exact limits. */
export async function readFileTextWithin(
  bytes: Uint8Array,
  limits: IsolatedProcessLimits,
  signal?: AbortSignal,
  ocrLanguages?: string,
): Promise<string> {
  const languages = installedLanguages(ocrLanguages);
  if (!isolatedProcessAvailable()) return await readFileTextHere(bytes, languages);
  const library = libraryPath();
  try {
    const pages = await runIsolatedProcess({
      script: SCRIPT,
      args: {
        library: pathToFileURL(library).href,
        pdfium: pdfiumUrl(),
        ocrLanguages: languages,
      },
      files: { file: bytes },
      env: ocrEnvironment(),
      limits,
      signal,
      prepare: linkOcrData,
    });
    // Pages joined like this give the text of a whole parse.
    return Buffer.from(pages.buffer, pages.byteOffset, pages.byteLength)
      .toString("utf8")
      .split("\n")
      .filter(Boolean)
      .map((page) => pageText(JSON.parse(page) as PageReading))
      .join("\n\n");
  } catch (error) {
    await removeAbandonedOfficePipes().catch(() => undefined);
    if (error instanceof IsolatedProcessLimitError) {
      throw new DocumentTooLargeToReadError({ cause: error });
    }
    if (error instanceof IsolatedProcessStoppedError) {
      throw new DocumentReadStoppedError({ cause: error });
    }
    throw error;
  }
}

/** For a host whose executable can't run a script, such as a compiled one. */
async function readFileTextHere(bytes: Uint8Array, ocrLanguage: string): Promise<string> {
  const { LiteParse } = await import("@llamaindex/liteparse");
  const parser = new LiteParse({ ocrEnabled: true, numWorkers: 1, quiet: true, ocrLanguage });
  const result = await parser.parse(Buffer.from(bytes));
  return typeof result?.text === "string" ? repairUtf8(result.text) : "";
}

const warnedLanguages = new Set<string>();
/**
 * The wanted languages this host has OCR data for. One without it would fail
 * every scanned file. Where no place is named, the parser downloads the data.
 */
export function installedLanguages(
  wanted = DEFAULT_OCR_LANGUAGES,
  directory = process.env.TESSDATA_PREFIX,
): string {
  if (!directory) return wanted;
  const has = (language: string) => existsSync(join(directory, `${language}.traineddata`));
  const languages = wanted.split("+");
  for (const missing of languages.filter((language) => !has(language))) {
    if (warnedLanguages.has(missing)) continue;
    warnedLanguages.add(missing);
    console.warn(`No OCR data for "${missing}" in ${directory}; pictures are read without it`);
  }
  return languages.filter(has).join("+") || DEFAULT_OCR_LANGUAGES;
}

/**
 * Images ship the OCR data and name its place. Elsewhere the parser downloads
 * it once, so the process also needs the host's way out to the internet.
 */
function ocrEnvironment(): Record<string, string | undefined> {
  const names = process.env.TESSDATA_PREFIX
    ? ["TESSDATA_PREFIX"]
    : [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        // Where the data is kept on Windows.
        "APPDATA",
      ];
  return Object.fromEntries(names.map((name) => [name, process.env[name]]));
}

/** Shares the host's downloaded OCR data, or every file would download it again. */
async function linkOcrData(directory: string): Promise<void> {
  if (process.env.TESSDATA_PREFIX || process.platform === "win32") return;
  const shared = join(homedir(), ".tesseract-rs");
  try {
    await mkdir(shared, { recursive: true });
    await symlink(shared, join(directory, ".tesseract-rs"));
  } catch {
    // An unwritable home directory: this file downloads its own copy.
  }
}

/**
 * LibreOffice keeps one socket outside its temporary directory and leaves it
 * there when killed. Removes those that nothing listens on any more.
 */
async function removeAbandonedOfficePipes(): Promise<void> {
  if (process.platform === "win32") return;
  const root = "/tmp";
  const prefix = `OSL_PIPE_${process.getuid?.()}_SingleOfficeIPC_`;
  for (const name of await readdir(root)) {
    if (!name.startsWith(prefix)) continue;
    const path = join(root, name);
    const info = await lstat(path).catch(() => null);
    // One this young may not be listening yet.
    if (!info?.isSocket() || Date.now() - info.mtimeMs < 1_000) continue;
    if (await refusesConnections(path)) await unlink(path).catch(() => undefined);
  }
}

function refusesConnections(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    const settle = (refused: boolean) => {
      socket.destroy();
      resolve(refused);
    };
    socket.once("connect", () => settle(false));
    socket.once("error", (error: NodeJS.ErrnoException) => settle(error.code === "ECONNREFUSED"));
    socket.setTimeout(1_000, () => settle(false));
  });
}
