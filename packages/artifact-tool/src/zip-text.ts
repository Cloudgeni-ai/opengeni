/**
 * JSZip encodes text in blocks of 16,384 UTF-16 units, each on its own, so a
 * character whose two halves meet a block edge becomes two U+FFFD. These
 * helpers hand it UTF-8 bytes instead, also for the libraries that write
 * through it.
 */
type TextArchive = {
  files: Record<string, { name: string; dir: boolean; async(type: "string"): Promise<string> }>;
  file(name: string, data: string): unknown;
};

type WriteFile = (this: unknown, ...args: unknown[]) => unknown;

type ExcelWriter = {
  addContentTypes?: (archive: { zip: TextArchive }, model: unknown) => Promise<void>;
};

type PptxWriter = {
  createChartMediaRels?: (slide: unknown, archive: TextArchive, pending: unknown[]) => void;
};

/** Makes `target.file` store text as UTF-8 bytes until the returned function is called. */
function storeTextAsUtf8(target: object): () => void {
  const own = Object.getOwnPropertyDescriptor(target, "file");
  const file = Reflect.get(target, "file") as WriteFile;
  const replacement: WriteFile = function (...args) {
    const [name, data, options] = args;
    const { base64, binary } = (options ?? {}) as { base64?: boolean; binary?: boolean };
    return typeof data === "string" && !base64 && !binary
      ? file.call(this, name, new TextEncoder().encode(data), options)
      : file.apply(this, args);
  };
  Object.defineProperty(target, "file", { configurable: true, writable: true, value: replacement });
  return () => {
    if (own) Object.defineProperty(target, "file", own);
    else Reflect.deleteProperty(target, "file");
  };
}

/** Call before ExcelJS writes the workbook. The content types are the first part it adds. */
export function keepExcelText(xlsx: object): void {
  const writer = xlsx as ExcelWriter;
  const addContentTypes = writer.addContentTypes;
  if (!addContentTypes) return;
  writer.addContentTypes = function (archive, model) {
    storeTextAsUtf8(archive.zip);
    return addContentTypes.call(this, archive, model);
  };
}

/** Call before PptxGenJS writes the deck. */
export function keepPptxText(pptx: object): void {
  const writer = pptx as PptxWriter;
  const createChartMediaRels = writer.createChartMediaRels;
  if (!createChartMediaRels) return;
  const seen = new WeakSet<TextArchive>();
  writer.createChartMediaRels = function (slide, archive, pending) {
    if (!seen.has(archive)) {
      seen.add(archive);
      storeTextAsUtf8(archive);
      pending.push(rewriteText(archive));
    }
    // A chart's workbook is filled in its own archive during this call, so
    // only the prototype they share reaches it.
    const restore = storeTextAsUtf8(Object.getPrototypeOf(archive) as object);
    try {
      createChartMediaRels.call(this, slide, archive, pending);
    } finally {
      restore();
    }
  };
}

/** Stores the parts already in the archive, which are still whole text, as bytes. */
async function rewriteText(archive: TextArchive): Promise<void> {
  const parts = Object.values(archive.files).filter(
    (entry) => !entry.dir && /\.(?:xml|rels)$/u.test(entry.name),
  );
  for (const entry of parts) archive.file(entry.name, await entry.async("string"));
}
