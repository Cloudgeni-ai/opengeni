import { describe, expect, test } from "bun:test";
import { readableMailboxes } from "../src/connections/readable-email-names";

describe("encoded names in an address line", () => {
  test("names are decoded where they stand, and the rest of the line stays as written", () => {
    const ase = "=?UTF-8?B?w4VzZQ==?=";
    for (const [line, shown] of [
      [
        `"Berg, ${ase}" <ase@example.test>, Bo <bo@example.test>`,
        '"Berg, Åse" <ase@example.test>, Bo <bo@example.test>',
      ],
      [
        `"A \\"B\\" ${ase}" <ase@example.test>;Bo <bo@example.test>`,
        '"A \\"B\\" Åse" <ase@example.test>;Bo <bo@example.test>',
      ],
      [
        `Team: ${ase} <ase@example.test>, bo@example.test;`,
        "Team: Åse <ase@example.test>, bo@example.test;",
      ],
      ['"Berg, Bo" <bo@example.test>', '"Berg, Bo" <bo@example.test>'],
      // Nothing that could pass for another address or an unfinished name.
      [
        "=?UTF-8?Q?a_=3Cb=40c=2Ed=3E?= <x@example.test>",
        "=?UTF-8?Q?a_=3Cb=40c=2Ed=3E?= <x@example.test>",
      ],
      [`"${ase} <ase@example.test>`, `"${ase} <ase@example.test>`],
      [`${ase}, bo@example.test`, `${ase}, bo@example.test`],
    ] as const)
      expect(readableMailboxes(line)).toBe(shown);
  });

  test("a line made to be slow to read takes no time", () => {
    const started = performance.now();
    for (const piece of [
      "=?",
      "=?a?b?",
      "=?a?q??=",
      "=?a?b??= ",
      '"=?',
      "=?<",
      " ",
      '\\"=?',
      ",=?",
    ])
      for (const end of ["", "@example.test", " <a@example.test>"])
        readableMailboxes(`=?${piece.repeat(20_000)}${end}`);
    // The old pattern needed over a minute for 1,000 characters of "=?".
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
