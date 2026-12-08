import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { lstat, readlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import {
  catalogMcpUrlRejection,
  normalizeCatalogSnapshot,
  readSnapshotFile,
} from "./import-integrations-catalog";

type Finding = { file: string; line?: number; reason: string };

const GENERIC_HOME_NAMES = new Set([
  "app",
  "bun",
  "me",
  "node",
  "root",
  "runner",
  "u",
  "ubuntu",
  "user",
  "username",
]);
const RAW_EVIDENCE_EXTENSIONS = new Set([
  ".avi",
  ".bmp",
  ".gif",
  ".heic",
  ".jpeg",
  ".jpg",
  ".m4a",
  ".mkv",
  ".mov",
  ".mp3",
  ".mp4",
  ".pdf",
  ".png",
  ".tif",
  ".tiff",
  ".wav",
  ".webm",
  ".zip",
]);
const PERSONAL_MAIL =
  /\b[A-Z0-9._%+-]+@(?:fastmail|gmail|googlemail|hey|hotmail|icloud|live|mac|me|outlook|protonmail|proton|yahoo)\.(?:com|me|net|org|[A-Z]{2})\b/gi;
const HOME_PATH = /\/(?:home|Users)\/([A-Za-z0-9._-]+)(?=\/|[^A-Za-z0-9._-]|$)/g;
const PERSONAL_DEVICE = new RegExp(
  ["\\bjor", "gen?-(?:desktop|laptop|macbook|mbp|workstation)\\b"].join(""),
  "gi",
);
const PERSONAL_NAME = new RegExp(["\\bjor", "ge\\b", "|\\bJ", "\\u00f8", "rgen\\b"].join(""), "gi");
const PRIVATE_AGENT_DOC = /\.agent\/[A-Z0-9_./-]+\.md\b/gi;
const PRIVATE_WORKTREE_PATH = /\.claude\/worktrees\//gi;
const PRIVATE_ISSUE_REFERENCE = /\bcloudgeni\s+#\d+\b/gi;
const INTERNAL_ISSUE_REFERENCE = new RegExp(
  ["(?<![A-Za-z0-9])OPE", "(?:[-_ ]?\\d+)(?=[A-Z_a-z-]|\\b)"].join(""),
  "gi",
);
const INTERNAL_WORK_LABEL = /\b(?:SPIKE|BUG|FORK)[-_ ]?\d+(?=[A-Z_a-z-]|\b)/gi;
const RETIRED_MILESTONE_LABEL = new RegExp(
  ["\\b(?:P4", "a|M", "12|F", "18|I", "8)\\b"].join(""),
  "gi",
);
// Published upstream random digest inputs must retain their expected hashes.
// These exact bytes contain coincidental labels, not internal work references.
// Only this rule is suppressed; every other public-text check still runs.
const REVIEWED_UPSTREAM_LABEL_MATCHES: Record<
  string,
  { bytes: number; sha256: string; offsets: "all" | readonly number[] }
> = {
  // Upstream affine matrix field names in the generated desktop schema.
  "packages/contracts/src/cua-desktop-tools.gen.json": {
    bytes: 245_748,
    sha256: "ac594a810383d3f5b83f7f4357881c2a72309aaf6e66458ee9c99de98fe70460",
    offsets: "all",
  },
  "packages/contracts/src/cua-desktop-tools.linux.gen.json": {
    bytes: 246_549,
    sha256: "64bb9016da22befeabde45d1df84c6347076165072f8c2773bd2a9e12a92bab0",
    offsets: "all",
  },
  "packages/contracts/src/cua-desktop-tools.windows.gen.json": {
    bytes: 256_161,
    sha256: "26bc43ab835ae0385791ac538c00e4e19ead1ec84ed0dbfa8cd04dc7215c299d",
    offsets: "all",
  },
  // Lucide's SVG path data for the bot avatar icons; its move-to commands look like labels.
  "apps/api/src/integrations/session-avatar-icons.ts": {
    bytes: 5_842,
    sha256: "59a94eb77fd96ef62a6624e8eb2dfddf812c43ad4eaae12dcdac65f8cd9ecc43",
    offsets: "all",
  },
  // The pinned Lucide 1.17.0 build inlined into visualizations, after its license notice (its SVG path data, as above).
  "packages/react/src/components/artifacts/visualization-icons.gen.ts": {
    bytes: 439_652,
    sha256: "3674ab9448865362fd575a18eded54a83ef337c521b57ef5819995b6481f8808",
    offsets: "all",
  },
  "packages/runtime/src/bundled_default_skills/visualize/assets/lucide.html": {
    bytes: 405_645,
    sha256: "02cfb0f6f344cf2d37c049ba504644ed7e351d8e9adb62c0c78c4e17d89aaa7f",
    offsets: "all",
  },
  "agent/vendor/async-nats/tests/configs/digests/digester_test_bytes_010000.txt": {
    bytes: 10_000,
    sha256: "460689f95489b6336f81772e8c2288bda85e897ffa19109c7dd4589c0715cb7f",
    offsets: "all",
  },
  "agent/vendor/async-nats/tests/configs/digests/digester_test_bytes_100000.txt": {
    bytes: 100_000,
    sha256: "c9a9fba700559c2d72391aaa8017ddeb8fea030eaaf5f340eb4fca46230ca281",
    offsets: "all",
  },
  "agent/vendor/async-nats/src/lib.rs": {
    bytes: 61_891,
    sha256: "f453d8de7e2dfc7bf479e63c24485a45e489472ed4520e5ff5d52b2f00943572",
    // Only the signed-byte field primitive, not a string or comment.
    offsets: [9_379],
  },
};
// Preserve the five published copyright contacts from agentkeepalive, fastq,
// follow-redirects, isomorphic-ws and yaml. Only these personal-mail matches are
// suppressed, at this exact notices path, UTF-8 size, hash and string offsets.
// Every other rule still runs; changed license bytes require renewed review.
const REVIEWED_UPSTREAM_LICENSE_CONTACT_MATCHES: Record<
  string,
  { bytes: number; sha256: string; offsets: readonly number[] }
> = {
  "packages/runtime/THIRD_PARTY_NOTICES": {
    bytes: 158_973,
    sha256: "b76bf8f4144069bbd53da256f910720441ac8c57078c29420f60c81001dc20c5",
    offsets: [89_475, 106_321, 107_207, 129_103, 158_251],
  },
};
const RUST_SIGNED_BYTE_TYPE = ["i", "8"].join("");
const PRIVATE_PROJECT_CODENAME = new RegExp(["\\bpelo", "ton\\b"].join(""), "gi");
const RETIRED_DESIGN_RECORD_TERM = new RegExp(["\\bdos", "sier\\b"].join(""), "gi");
const RETIRED_DESIGN_RECORD_PATH = new RegExp(
  [
    "docs/design/sandbox",
    "-surfacing(?:/[a-z0-9._/-]+)?",
    "|modules/(?:0[1-9]|10)-[a-z0-9-]+\\.md",
    "|05-addendum-shared-",
    "sandboxes\\.md",
    "|design/desktop-",
    "hibernation\\.md",
    "|(?:packages/react/)?scripts/m\\d+(?:-[a-z0-9-]+)?\\.mjs",
  ].join(""),
  "gi",
);
const MACHINE_NIX_STORE_PATH = /\/nix\/store\/[a-z0-9]{20,}-/gi;
const CATALOG_SNAPSHOT = "data/catalog/integrations-snapshot.json";
const PUBLIC_FITNESS_DOMAIN = ["one", "pelo", "ton", ".com"].join("");
const PUBLIC_FITNESS_NAME = ["Pelo", "ton"].join("");

export function auditPublicText(file: string, source: string): Finding[] {
  const findings: Finding[] = [];
  const reviewedContacts = reviewedUpstreamLicenseContactOffsets(file, source);
  collectMatches(
    file,
    source,
    PERSONAL_MAIL,
    "personal email address",
    findings,
    (match) => reviewedContacts?.includes(match.index ?? -1) === true,
  );
  collectMatches(file, source, PRIVATE_WORKTREE_PATH, "private worktree path", findings);
  collectMatches(file, source, PRIVATE_ISSUE_REFERENCE, "private issue reference", findings);
  collectMatches(file, source, INTERNAL_WORK_LABEL, "internal work label", findings);
  const reviewedLabels = reviewedUpstreamLabelOffsets(file, source);
  const pathData = svgPathDataRanges(file, source);
  collectMatches(
    file,
    source,
    RETIRED_MILESTONE_LABEL,
    "retired milestone label",
    findings,
    (match) =>
      reviewedLabels === "all" ||
      insideRanges(pathData, match.index ?? -1) ||
      (match[0] === RUST_SIGNED_BYTE_TYPE && reviewedLabels?.includes(match.index ?? -1) === true),
  );
  collectMatches(file, source, MACHINE_NIX_STORE_PATH, "machine-specific Nix store path", findings);
  collectMatches(file, source, PERSONAL_NAME, "personal name", findings);
  collectMatches(
    file,
    source,
    RETIRED_DESIGN_RECORD_PATH,
    "retired internal design-record path",
    findings,
  );
  collectMatches(file, source, INTERNAL_ISSUE_REFERENCE, "internal issue reference", findings);
  collectMatches(file, source, PRIVATE_AGENT_DOC, "private .agent document reference", findings);
  collectMatches(
    file,
    source,
    RETIRED_DESIGN_RECORD_TERM,
    "retired internal design-record terminology",
    findings,
  );

  PRIVATE_PROJECT_CODENAME.lastIndex = 0;
  for (const match of source.matchAll(PRIVATE_PROJECT_CODENAME)) {
    if (file === CATALOG_SNAPSHOT && isAllowedPublicCatalogReference(source, match.index ?? 0)) {
      continue;
    }
    findings.push({
      file,
      line: lineAt(source, match.index ?? 0),
      reason: "private project codename",
    });
  }

  HOME_PATH.lastIndex = 0;
  for (const match of source.matchAll(HOME_PATH)) {
    const account = match[1]?.toLowerCase();
    // Dot segments such as /Users/.. name no account.
    if (!account || GENERIC_HOME_NAMES.has(account) || /^\.+$/.test(account)) continue;
    // A nested HTTP resource path containing a home directory segment is not
    // a machine filesystem root. Keep root paths, file URLs, and query values
    // subject to the normal check; do not exempt the surrounding line.
    const nestedHttpPath = [...source.matchAll(/https?:\/\/[^\s"'<>`]+/g)].some((urlMatch) => {
      try {
        const parsed = new URL(urlMatch[0]);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
        const raw = /^https?:\/\/[^/?#]+(\/[^?#]*)?/.exec(urlMatch[0]);
        const pathname = raw?.[1];
        if (!raw || !pathname) return false;
        const pathStart = urlMatch.index! + raw[0].length - pathname.length;
        return match.index! > pathStart && match.index! < pathStart + pathname.length;
      } catch {
        return false;
      }
    });
    if (nestedHttpPath) continue;
    findings.push({
      file,
      line: lineAt(source, match.index ?? 0),
      reason: "non-generic home path",
    });
  }
  PERSONAL_DEVICE.lastIndex = 0;
  for (const match of source.matchAll(PERSONAL_DEVICE)) {
    findings.push({
      file,
      line: lineAt(source, match.index ?? 0),
      reason: "personal device label",
    });
  }
  return findings;
}

export function auditSymlinkTarget(file: string, target: string): Finding[] {
  const findings = auditPublicText(file, target);
  if (isAbsolute(target)) {
    findings.push({ file, reason: "absolute symlink target" });
  } else {
    const repositoryRoot = resolve(".");
    const resolvedTarget = resolve(dirname(resolve(repositoryRoot, file)), target);
    const repositoryRelativeTarget = relative(repositoryRoot, resolvedTarget);
    if (
      repositoryRelativeTarget === ".." ||
      repositoryRelativeTarget.startsWith(`..${sep}`) ||
      isAbsolute(repositoryRelativeTarget)
    ) {
      findings.push({ file, reason: "symlink target escapes repository" });
    }
  }
  return findings;
}

export function auditCatalogSnapshot(snapshot: unknown): Finding[] {
  const file = CATALOG_SNAPSHOT;
  const findings: Finding[] = [];
  const root = recordValue(snapshot);
  const skipped = Array.isArray(root?.skipped) ? root.skipped : [];

  for (const entry of skipped) {
    const diagnostic = recordValue(entry);
    if (diagnostic?.mcpUrl !== null) {
      findings.push({ file, reason: "rejected catalog diagnostic retains an MCP URL" });
    }
  }

  visit(snapshot, (key, value) => {
    if (key !== "mcpUrl" || typeof value !== "string") return;
    const rejection = catalogMcpUrlRejection(value);
    if (rejection) {
      findings.push({ file, reason: `persisted catalog MCP URL rejected for ${rejection}` });
    }
  });

  const normalized = normalizeCatalogSnapshot({ importRows: root?.importRows ?? [] });
  for (const rejected of normalized.skipped) {
    findings.push({ file, reason: `catalog import row rejected for ${rejected.reason}` });
  }
  for (const quarantined of normalized.quarantined) {
    findings.push({
      file,
      reason: `catalog import row requires quarantine for ${quarantined.row.domain}`,
    });
  }
  return findings;
}

export async function auditPublicRepository(): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const file of await gitFiles(["ls-files", "-ci", "--exclude-standard", "-z"])) {
    findings.push({ file, reason: "tracked file is ignored by .gitignore" });
  }

  const indexModes = await gitIndexModes();
  for (const file of await gitFiles(["diff", "--cached", "--name-only", "-z"])) {
    const mode = indexModes.get(file);
    if (!mode) continue;
    findings.push(...auditPublicText(file, file));
    const bytes = await gitIndexBlob(file);
    const source = new TextDecoder().decode(bytes);
    if (mode === "120000") {
      findings.push(...auditSymlinkTarget(file, source));
      continue;
    }
    if (bytes.includes(0)) continue;
    findings.push(...auditPublicText(file, source));
    if (file === CATALOG_SNAPSHOT) {
      try {
        findings.push(...auditCatalogSnapshot(JSON.parse(source)));
      } catch {
        findings.push({ file, reason: "staged catalog snapshot is not valid JSON" });
      }
    }
  }

  const files = await gitFiles(["ls-files", "-co", "--exclude-standard", "-z"]);
  for (const file of files) {
    findings.push(...auditPublicText(file, file));
    const stats = await lstat(file).catch(() => null);
    const extension = extname(file).toLowerCase();
    if (file.startsWith("docs/design/") && RAW_EVIDENCE_EXTENSIONS.has(extension)) {
      findings.push({ file, reason: "raw evidence media belongs in private artifact storage" });
      continue;
    }
    if (!stats) continue;
    if (stats.isSymbolicLink()) {
      findings.push(...auditSymlinkTarget(file, await readlink(file)));
      continue;
    }
    const bytes = new Uint8Array(await Bun.file(file).arrayBuffer());
    if (bytes.includes(0)) continue;
    findings.push(...auditPublicText(file, new TextDecoder().decode(bytes)));
  }

  const snapshotPath = "data/catalog/integrations-snapshot.json";
  findings.push(...auditCatalogSnapshot(await readSnapshotFile(snapshotPath)));
  return findings;
}

function isAllowedPublicCatalogReference(source: string, index: number): boolean {
  const objectSource = enclosingJsonObject(source, index);
  if (!objectSource) return false;
  let row: Record<string, unknown>;
  try {
    row = JSON.parse(objectSource) as Record<string, unknown>;
  } catch {
    return false;
  }
  if (row.domain !== PUBLIC_FITNESS_DOMAIN) return false;

  const start = source.lastIndexOf("\n", index) + 1;
  const end = source.indexOf("\n", index);
  const line = source.slice(start, end < 0 ? source.length : end);
  const field = /^\s*"([^"]+)"\s*:\s*("(?:\\.|[^"])*")\s*,?\s*$/.exec(line);
  if (!field) return false;
  const key = field[1];
  const value = JSON.parse(field[2]!) as string;
  if (key === "domain") return value === PUBLIC_FITNESS_DOMAIN;
  if (key === "name") return value === PUBLIC_FITNESS_NAME;
  if (key === "mcpUrl") return value === `https://${PUBLIC_FITNESS_DOMAIN}/mcp`;
  if (key !== "logoSourceUrl") return false;
  try {
    const logo = new URL(value);
    return logo.protocol === "https:" && logo.pathname.split("/").includes(PUBLIC_FITNESS_DOMAIN);
  } catch {
    return false;
  }
}

function enclosingJsonObject(source: string, index: number): string | null {
  const stack: number[] = [];
  let inString = false;
  let escaped = false;
  for (let cursor = 0; cursor <= index; cursor += 1) {
    const character = source[cursor];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "{") stack.push(cursor);
    else if (character === "}") stack.pop();
  }
  const start = stack.at(-1);
  if (start === undefined) return null;

  let depth = 0;
  inString = false;
  escaped = false;
  for (let cursor = start; cursor < source.length; cursor += 1) {
    const character = source[cursor];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, cursor + 1);
    }
  }
  return null;
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function visit(value: unknown, inspect: (key: string, value: unknown) => void): void {
  if (Array.isArray(value)) {
    for (const entry of value) visit(entry, inspect);
    return;
  }
  const record = recordValue(value);
  if (!record) return;
  for (const [key, entry] of Object.entries(record)) {
    inspect(key, entry);
    visit(entry, inspect);
  }
}

async function gitFiles(args: string[]): Promise<string[]> {
  const process = Bun.spawn(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr.trim()}`);
  return stdout.split("\0").filter(Boolean);
}

async function gitIndexModes(): Promise<Map<string, string>> {
  const process = Bun.spawn(["git", "ls-files", "-s", "-z"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  if (exitCode !== 0) throw new Error(`git ls-files -s failed: ${stderr.trim()}`);
  const modes = new Map<string, string>();
  for (const entry of stdout.split("\0")) {
    if (!entry) continue;
    const match = /^(\d+) [0-9a-f]+ \d+\t([\s\S]+)$/.exec(entry);
    if (!match) throw new Error(`unexpected git ls-files entry for public hygiene`);
    modes.set(match[2]!, match[1]!);
  }
  return modes;
}

async function gitIndexBlob(file: string): Promise<Uint8Array> {
  const process = Bun.spawn(["git", "show", `:${file}`], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).arrayBuffer(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  if (exitCode !== 0) throw new Error(`git show :${file} failed: ${stderr.trim()}`);
  return new Uint8Array(stdout);
}

function collectMatches(
  file: string,
  source: string,
  pattern: RegExp,
  reason: string,
  findings: Finding[],
  ignore?: (match: RegExpMatchArray) => boolean,
): void {
  pattern.lastIndex = 0;
  for (const match of source.matchAll(pattern)) {
    if (ignore?.(match)) continue;
    findings.push({ file, line: lineAt(source, match.index ?? 0), reason });
  }
}

// SVG path data is drawing commands: a move-to command followed by its
// coordinate can read like a retired label (vendored brand marks are full of them).
// Only the values of a `.svg` file's `d` and `points` attributes are skipped,
// and only for that rule; text, titles and every other attribute still run.
const SVG_PATH_DATA_ATTRIBUTE = /\s(?:d|points)\s*=\s*("[^"]*"|'[^']*')/g;
// Android vector drawables draw with the same path syntax.
const ANDROID_PATH_DATA_ATTRIBUTE = /\sandroid:pathData\s*=\s*("[^"]*"|'[^']*')/g;

/** Where an SVG or an Android vector drawable keeps its path coordinates. */
function svgPathDataRanges(file: string, source: string): Array<[number, number]> {
  const extension = extname(file).toLowerCase();
  const attribute =
    extension === ".svg"
      ? SVG_PATH_DATA_ATTRIBUTE
      : extension === ".xml" && /(?:^|\/)res\/drawable[^/]*\//u.test(file)
        ? ANDROID_PATH_DATA_ATTRIBUTE
        : null;
  if (!attribute) return [];
  const ranges: Array<[number, number]> = [];
  for (const match of source.matchAll(attribute)) {
    const value = match[1]!;
    const start = (match.index ?? 0) + match[0].length - value.length;
    ranges.push([start, start + value.length]);
  }
  return ranges;
}

function insideRanges(ranges: Array<[number, number]>, index: number): boolean {
  return ranges.some(([start, end]) => index > start && index < end);
}

function reviewedUpstreamLabelOffsets(
  file: string,
  source: string,
): "all" | readonly number[] | undefined {
  const reviewed = REVIEWED_UPSTREAM_LABEL_MATCHES[file];
  if (!reviewed || Buffer.byteLength(source, "utf8") !== reviewed.bytes) return undefined;
  if (createHash("sha256").update(source, "utf8").digest("hex") !== reviewed.sha256) {
    return undefined;
  }
  return reviewed.offsets;
}

function reviewedUpstreamLicenseContactOffsets(
  file: string,
  source: string,
): readonly number[] | undefined {
  const reviewed = REVIEWED_UPSTREAM_LICENSE_CONTACT_MATCHES[file];
  if (!reviewed || Buffer.byteLength(source, "utf8") !== reviewed.bytes) return undefined;
  if (createHash("sha256").update(source, "utf8").digest("hex") !== reviewed.sha256) {
    return undefined;
  }
  return reviewed.offsets;
}

function lineAt(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

if (import.meta.main) {
  const findings = await auditPublicRepository();
  if (findings.length > 0) {
    for (const finding of findings) {
      console.error(`${finding.file}${finding.line ? `:${finding.line}` : ""} — ${finding.reason}`);
    }
    process.exit(1);
  }
  console.log("Public repository hygiene guard passed.");
}
