/**
 * How the secret leak guard matched before it was made fast: one modular hash
 * per length and position, looked up by a string. Slow, and simple enough to
 * trust, so secret-leak-guard-scan.test.ts compares the real scan with it.
 */
import { timingSafeEqual } from "node:crypto";
import {
  parseSecretLedger,
  type SecretLeak,
  type SecretLedgerEntry,
  type SecretLedgerKey,
} from "../src/sandbox/secret-leak-guard";

const P = 67_108_859;
const HASH_MASK = 0xffff;
const REPO_MARKER = "OPENGENI-LEAK-REPO ";
const LEDGER_MARKER = "OPENGENI-LEAK-LEDGER";
const CONTENT_MARKER = "OPENGENI-LEAK-CONTENT";

/** Exact matching of ledger entries in text. */
export class ReferenceLedgerIndex {
  private readonly byLength = new Map<number, number>();
  private readonly byHash = new Map<string, SecretLedgerEntry[]>();

  constructor(
    private readonly key: SecretLedgerKey,
    entries: Iterable<SecretLedgerEntry>,
  ) {
    for (const entry of entries) {
      const hashKey = `${entry.length}:${entry.hash}`;
      const list = this.byHash.get(hashKey) ?? [];
      if (list.some((existing) => existing.mac === entry.mac)) continue;
      list.push(entry);
      this.byHash.set(hashKey, list);
      if (!this.byLength.has(entry.length)) {
        let pow = 1;
        for (let index = 1; index < entry.length; index += 1) {
          pow = (pow * key.base) % P;
        }
        this.byLength.set(entry.length, pow);
      }
    }
  }

  get size(): number {
    return this.byHash.size;
  }

  /** References whose tracked text occurs in `text` (each once). */
  match(text: string): string[] {
    const found = new Set<string>();
    for (const [length, pow] of this.byLength) {
      if (text.length < length) continue;
      let hash = 0;
      for (let index = 0; index < text.length; index += 1) {
        if (index >= length) {
          const out = text.charCodeAt(index - length);
          hash = (hash - ((out * pow) % P) + P) % P;
        }
        hash = (hash * this.key.base + text.charCodeAt(index)) % P;
        if (index + 1 < length) continue;
        const candidates = this.byHash.get(`${length}:${hash & HASH_MASK}`);
        if (!candidates) continue;
        const mac = Buffer.from(this.key.mac(text.slice(index + 1 - length, index + 1)), "hex");
        for (const candidate of candidates) {
          if (timingSafeEqual(mac, Buffer.from(candidate.mac, "hex"))) {
            found.add(candidate.reference);
          }
        }
      }
    }
    return [...found];
  }
}

function diffPath(raw: string): string | null {
  let path = raw.replace(/\t$/u, "");
  if (path === "/dev/null") return null;
  if (path.startsWith('"')) {
    try {
      path = JSON.parse(path) as string;
    } catch {
      path = path.slice(1, -1);
    }
  }
  return path.startsWith("b/") ? path.slice(2) : path;
}

/** The ledger lines and the leaks in the helper's output. */
export function referenceGitLeakScan(
  output: string,
  key: SecretLedgerKey,
  known: readonly SecretLedgerEntry[],
): SecretLeak[] {
  const ledgerStart = output.indexOf(`${LEDGER_MARKER}\n`);
  const contentStart = output.indexOf(`${CONTENT_MARKER}\n`);
  if (ledgerStart < 0) return [];
  const ledgerText =
    contentStart < 0
      ? output.slice(ledgerStart)
      : output.slice(ledgerStart, Math.max(ledgerStart, contentStart));
  const indexes = [
    new ReferenceLedgerIndex(key, [...known, ...parseSecretLedger(key, ledgerText)]),
    ...key.retired.map(
      (retired) => new ReferenceLedgerIndex(retired, parseSecretLedger(retired, ledgerText)),
    ),
  ].filter((index) => index.size > 0);
  if (indexes.length === 0 || contentStart < 0) return [];
  const leaks = new Map<string, SecretLeak>();
  let repository = "";
  let commit: string | null = null;
  let path: string | null = null;
  let newLine = 0;
  let remainingNew = 0;
  let remainingOld = 0;
  const lines = output.slice(contentStart + CONTENT_MARKER.length + 1).split("\n");
  for (const line of lines) {
    if (remainingNew > 0 || remainingOld > 0) {
      const marker = line[0];
      if (marker === "+" && remainingNew > 0) {
        if (path !== null) {
          for (const index of indexes) {
            for (const reference of index.match(line.slice(1))) {
              const leak = { repository, commit, path, line: newLine, reference };
              leaks.set(JSON.stringify(leak), leak);
            }
          }
        }
        newLine += 1;
        remainingNew -= 1;
        continue;
      }
      if (marker === "-" && remainingOld > 0) {
        remainingOld -= 1;
        continue;
      }
      if (marker === " ") {
        newLine += 1;
        remainingNew = Math.max(0, remainingNew - 1);
        remainingOld = Math.max(0, remainingOld - 1);
        continue;
      }
      if (marker === "\\") continue;
      remainingNew = 0;
      remainingOld = 0;
    }
    if (line.startsWith(REPO_MARKER)) {
      repository = line.slice(REPO_MARKER.length);
      commit = null;
      path = null;
    } else if (/^commit [0-9a-f]{40,64}$/u.test(line)) {
      commit = line.slice(7);
      path = null;
    } else if (line.startsWith("diff --git ")) {
      path = null;
    } else if (line.startsWith("+++ ")) {
      path = diffPath(line.slice(4));
    } else if (line.startsWith("@@ ")) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
      if (!hunk) continue;
      remainingOld = hunk[1] === undefined ? 1 : Number(hunk[1]);
      newLine = Number(hunk[2]);
      remainingNew = hunk[3] === undefined ? 1 : Number(hunk[3]);
    } else if (line === "\\ No newline at end of file") {
      continue;
    }
  }
  return [...leaks.values()];
}
