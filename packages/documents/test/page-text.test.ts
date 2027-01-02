import { describe, expect, test } from "bun:test";
import { installedLanguages } from "../src/file-text";
import { pageText, repairUtf8 } from "../src/page-text";

/** UTF-8 read one byte at a time, as the parser sometimes passes it on. */
const broken = (text: string) => Buffer.from(text, "utf8").toString("latin1");

describe("letters the parser read with the wrong encoding", () => {
  test("are put back", () => {
    for (const text of [
      "Rådg. ingeniør for næringsvirksomhet, rampeløsning",
      "ÆØÅ Ærlig Østre Åsen",
      "Größe, hôtel, mañana, l’été – «slik» 20 €",
      "Łódź, Привет, 構造",
    ])
      expect(repairUtf8(broken(text))).toBe(text);
    expect(repairUtf8(`riktig blåbær og ${broken("blåbær")}`)).toBe("riktig blåbær og blåbær");
  });

  test("leave text that only looks like it alone", () => {
    for (const text of [
      "NÃO, a canção da MANHÃ»",
      "«le CAFÉ» et «DÉJÀ»",
      "20 °C ± 5 % · § 3 ½",
      "Ã, Â og Å",
      "sm\u00f8r, br\u00f8d \u00e5 \u00e6",
    ])
      expect(repairUtf8(text)).toBe(text);
  });
});

describe("the text of a page", () => {
  const stored = "PLANTEGNING\nYttervegg 198 mm bindingsverk\nTegningsnummer A-201";

  test("keeps stored text the parser set aside, and adds what only the picture shows", () => {
    const text = pageText({
      text: "PLANTEGNING\nYttervegg 198 mm bindingsverk\nRømningsvei mot nord",
      stored,
    });
    expect(text).toBe(`${stored}\n\nRømningsvei mot nord`);
  });

  test("leaves out stored codes that say nothing of what the page shows", () => {
    const read = "The fire door must stay closed during working hours";
    expect(pageText({ text: read, stored: "7KH ILUH GRRU PXVW VWD\\ FORVHG GXULQJ" })).toBe(read);
  });

  test("keeps stored text when the picture gave next to nothing to compare with", () => {
    expect(pageText({ text: "ley wets", stored })).toStartWith(stored);
    expect(pageText({ text: "", stored })).toBe(stored);
    expect(pageText({ text: "ley wets", stored: " . - " })).toBe("ley wets");
  });

  test("adds text from hidden pictures once", () => {
    const text = pageText({
      text: "Report on the north bridge",
      pictures: broken("Report on the north bridge\nBæreevne 12 tonn"),
    });
    expect(text).toBe("Report on the north bridge\n\nBæreevne 12 tonn");
  });
});

test("a language without data on this host is left out, never the whole reading", () => {
  const nowhere = "/nowhere/tessdata";
  expect(installedLanguages("nor+eng", nowhere)).toBe("eng");
  expect(installedLanguages("nor+eng", "")).toBe("nor+eng");
  expect(installedLanguages(undefined, "")).toBe("eng");
});
