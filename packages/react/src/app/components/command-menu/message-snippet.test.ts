import { expect, test } from "bun:test";
import { plainMessageSnippet } from "./message-snippet";

function shown(text: string, matchStart: number, matchEnd: number) {
  const snippet = plainMessageSnippet({ text, matchStart, matchEnd });
  return {
    text: snippet.text,
    match: snippet.text.slice(snippet.matchStart, snippet.matchEnd),
  };
}

test("a short message is shown whole", () => {
  expect(shown("we deploy today", 3, 9)).toEqual({ text: "we deploy today", match: "deploy" });
});

test("a long lead starts on a word, a word or two before the match", () => {
  const text = "the configuration does not say where to deploy the api";
  const start = text.indexOf("deploy");
  expect(shown(text, start, start + 6)).toEqual({
    text: "… say where to deploy the api",
    match: "deploy",
  });
});

test("text cut by the server ends on a whole word", () => {
  const after = ` ${"word ".repeat(30)}partial`;
  // The server's 120 characters after the match end inside a word.
  const text = `deploy${after.slice(0, 122)}`;
  const snippet = shown(text, 0, 6);
  expect(snippet.match).toBe("deploy");
  expect(snippet.text.endsWith(" word …")).toBe(true);
});

test("markdown, code fences and line breaks read as one plain sentence", () => {
  const text = "## Plan\n- run `bun test`\n```ts\n// deploy it\n```\n**done**";
  const start = text.indexOf("deploy");
  expect(shown(text, start, start + 6)).toEqual({
    text: "… run bun test deploy it done",
    match: "deploy",
  });
});

test("the match is kept as found, whitespace aside", () => {
  const text = "call `deploy\n now` please";
  const start = text.indexOf("deploy");
  expect(shown(text, start, start + 11)).toEqual({
    text: "call deploy now please",
    match: "deploy now",
  });
});
