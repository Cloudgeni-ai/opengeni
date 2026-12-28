/**
 * The secret leak guard's scan: it finds exactly what the plain reference
 * implementation finds, in the same order, and a large diff against a
 * long-lived ledger never holds the event loop.
 */
import { describe, expect, test } from "bun:test";
import {
  SecretLeakGuard,
  SecretLedgerIndex,
  SecretLedgerKey,
  readGitLeakScan,
  secretLeakMessage,
  serializeSecretLedgerEntry,
  type SecretLedgerEntry,
} from "../src/sandbox/secret-leak-guard";
import { ReferenceLedgerIndex, referenceGitLeakScan } from "./secret-leak-reference";

type Next = (below: number) => number;

/** A small seeded generator, so a failure can be repeated. */
function random(seed: number): Next {
  let state = seed >>> 0;
  return (below) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

const PLAIN = "abcdefghijklmnopqrstuvwxyz0123456789+/=";
/** Few letters (many near matches), ordinary text, and text outside ASCII. */
const ALPHABETS = ["ab", PLAIN, "aé漢😀z\u0000\uffff\ud800 "];

function textOf(next: Next, length: number, alphabet: string): string {
  let text = "";
  while (text.length < length) text += alphabet[next(alphabet.length)]!;
  return text;
}

function entryOf(key: SecretLedgerKey, text: string, reference: string): SecretLedgerEntry {
  return { length: text.length, hash: key.rolling(text) & 0xffff, mac: key.mac(text), reference };
}

/** Entries for made-up texts, some inside or overlapping others, some twice. */
function ledgerOf(next: Next, key: SecretLedgerKey, alphabet: string) {
  const texts: string[] = [];
  for (let count = next(12); count > 0; count -= 1) {
    const kind = next(4);
    const from = texts[next(Math.max(1, texts.length))];
    if (kind === 0 && from) texts.push(from.slice(next(Math.max(1, from.length - 8))));
    else if (kind === 1 && from) texts.push(from + textOf(next, 1 + next(9), alphabet));
    else if (kind === 2 && from) texts.push(from.slice(4) + textOf(next, 8, alphabet));
    else texts.push(textOf(next, 8 + next(40), alphabet));
  }
  const entries = texts.map((text, at) => entryOf(key, text, `item ${at}`));
  // The same text under another reference, and the right hash with another text's MAC.
  if (texts[0]) {
    entries.push(entryOf(key, texts[0], "copy"));
    entries.push({ ...entries[0]!, mac: "0".repeat(32), reference: "collision" });
  }
  return { texts, entries };
}

function lineOf(next: Next, texts: readonly string[], alphabet: string): string {
  let line = "";
  for (let parts = next(5); parts > 0; parts -= 1) {
    line += next(2) && texts.length ? texts[next(texts.length)]! : textOf(next, next(30), alphabet);
  }
  return line;
}

function diffOf(lines: readonly string[], ledger = ""): string {
  return [
    `OPENGENI-LEAK-LEDGER\n${ledger}OPENGENI-LEAK-CONTENT`,
    "OPENGENI-LEAK-REPO /work/repo",
    "diff --git a/file.txt b/file.txt",
    "+++ b/file.txt",
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
    "",
  ].join("\n");
}

/** Runs `work` and returns its result with the longest time the loop was held meanwhile. */
async function longestHold<T>(work: () => Promise<T>): Promise<{ result: T; heldMs: number }> {
  let last = performance.now();
  let heldMs = 0;
  const beat = () => {
    const now = performance.now();
    heldMs = Math.max(heldMs, now - last);
    last = now;
  };
  const timer = setInterval(beat, 1);
  try {
    await Bun.sleep(5);
    const result = await work();
    await Bun.sleep(5);
    beat();
    return { result, heldMs };
  } finally {
    clearInterval(timer);
  }
}

describe("secret leak scan", () => {
  test("finds what the reference finds, in the same order", async () => {
    let found = 0;
    for (let seed = 1; seed <= 1_500; seed += 1) {
      const next = random(seed);
      const alphabet = ALPHABETS[seed % ALPHABETS.length]!;
      const retired = new SecretLedgerKey(`retired ${seed}`);
      const key = new SecretLedgerKey(`key ${seed}`, seed % 4 === 0 ? [retired] : []);
      const { texts, entries } = ledgerOf(next, key, alphabet);
      const old = ledgerOf(next, retired, alphabet);
      const lines = Array.from({ length: next(8) }, () =>
        lineOf(next, [...texts, ...old.texts], alphabet),
      );
      const real = new SecretLedgerIndex(key, entries);
      const reference = new ReferenceLedgerIndex(key, entries);
      for (const line of lines) expect(real.match(line)).toEqual(reference.match(line));

      const known = entries.slice(0, next(entries.length + 1));
      const stored = entries.slice(next(entries.length + 1));
      const ledger = [
        ...[...stored, ...stored].map((entry) => serializeSecretLedgerEntry(key, entry)),
        ...old.entries.map((entry) => serializeSecretLedgerEntry(retired, entry)),
        "ogl2 not a ledger line",
      ];
      const output = diffOf(lines, `${ledger.join("\n")}\n`);
      const expected = referenceGitLeakScan(output, key, known);
      const leaks = await readGitLeakScan(output, key, known);
      expect(leaks).toEqual(expected);
      expect(secretLeakMessage(leaks!)).toBe(secretLeakMessage(expected));
      found += expected.length;
    }
    // The random cases are worth something only when many of them match.
    expect(found).toBeGreaterThan(1_000);
  }, 60_000);

  test("finds texts across the borders of its pieces and at both ends of a line", async () => {
    const key = new SecretLedgerKey("pieces");
    const piece = 64 * 1024;
    const long = textOf(random(8), piece + 100, PLAIN);
    const texts = [..."ABCDEF"].map((letter, at) => letter.repeat(8 + at * 3));
    const entries = [...texts, long].map((text, at) => entryOf(key, text, `item ${at}`));
    let line = textOf(random(7), piece * 3 + 5, PLAIN);
    const put = (at: number, text: string) => {
      line = line.slice(0, at) + text + line.slice(at + text.length);
    };
    put(0, texts[0]!);
    put(piece - 1, texts[1]!);
    put(piece - texts[2]!.length - 1, texts[2]!);
    put(2 * piece - 5, texts[3]!);
    put(2 * piece + 100, texts[4]!);
    put(line.length - texts[5]!.length, texts[5]!);
    const output = diffOf([line, `x${long}`, long, ""]);
    const expected = referenceGitLeakScan(output, key, entries);
    expect(expected.map((leak) => `${leak.line} ${leak.reference}`)).toEqual([
      ...texts.map((_, at) => `1 item ${at}`),
      "2 item 6",
      "3 item 6",
    ]);
    expect(await readGitLeakScan(output, key, entries)).toEqual(expected);
  });

  test("an empty ledger, no content and no output find nothing", async () => {
    const key = new SecretLedgerKey("empty");
    const entries = [entryOf(key, "some tracked text", "item")];
    expect(await readGitLeakScan(diffOf(["some tracked text"]), key, [])).toEqual([]);
    expect(await readGitLeakScan("OPENGENI-LEAK-LEDGER\n", key, entries)).toEqual([]);
    expect(await readGitLeakScan("", key, entries)).toEqual([]);
  });

  test("a large diff against many lengths leaves the event loop free", async () => {
    const key = new SecretLedgerKey("large");
    const next = random(3);
    const texts = Array.from({ length: 240 }, (_, at) => textOf(next, 8 + (at % 48), PLAIN));
    const ledger = texts
      .map((text, at) => `${serializeSecretLedgerEntry(key, entryOf(key, text, `item ${at}`))}\n`)
      .join("");
    const lines = Array.from({ length: 20_000 }, () => textOf(next, 100, PLAIN));
    lines[19_000] = `value=${texts[40]}`;
    const output = diffOf(lines, ledger.repeat(18));
    const { result, heldMs } = await longestHold(
      async () => await readGitLeakScan(output, key, []),
    );
    expect(result?.map((leak) => `${leak.line} ${leak.reference}`)).toEqual(["19001 item 40"]);
    // About 10 ms in practice; one uninterrupted scan held it for many seconds.
    expect(heldMs).toBeLessThan(500);
  }, 60_000);

  test("a ledger line with an absurd length costs nothing", async () => {
    const key = new SecretLedgerKey("absurd");
    const line = `ogl2 ${key.id} ${Number.MAX_SAFE_INTEGER} 1 ${"0".repeat(32)} eA\n`;
    expect(await readGitLeakScan(diffOf(["text"], line), key, [])).toEqual([]);
  });

  test("a stopped turn does not wait for the scan", async () => {
    const key = new SecretLedgerKey("stop");
    const entries = Array.from({ length: 60 }, (_, at) =>
      entryOf(key, textOf(random(at), 8 + at, PLAIN), "item"),
    );
    const output = diffOf([textOf(random(1), 64, PLAIN).repeat(60_000)]);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 20);
    expect(await readGitLeakScan(output, key, entries, stop.signal)).toBeNull();
    const guard = new SecretLeakGuard(key);
    const run = async () => ({ stdout: output, exitCode: 0 });
    expect(await guard.check("git push", run, undefined, stop.signal)).toBeNull();
  });
});
