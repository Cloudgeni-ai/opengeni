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

test("markers are only dropped at the start of a line, never next to the match", () => {
  for (const rest of [" - then check", " > staging first", " // risky", " 2. verify", " * then"])
    expect(shown(`we should deploy${rest}`, 10, 16)).toEqual({
      text: `we should deploy${rest}`,
      match: "deploy",
    });
});

test("list items read as separate items", () => {
  const text = "Short note:\n- deploy on Tuesday\n- tell support";
  const start = text.indexOf("deploy");
  expect(shown(text, start, start + 6)).toEqual({
    text: "Short note: deploy on Tuesday · tell support",
    match: "deploy",
  });
});

test("code and arithmetic keep their underscores and stars", () => {
  const text = "deploy: edit __init__.py and 2 ** 8, **then** ship";
  expect(shown(text, 0, 6)).toEqual({
    text: "deploy: edit __init__.py and 2 ** 8, then ship",
    match: "deploy",
  });
});

test("a lead without spaces keeps its last characters", () => {
  const text = "see https://example.com/releases/2026/deploy";
  const start = text.indexOf("deploy");
  expect(shown(text, start, start + 6)).toEqual({
    text: "… m/releases/2026/deploy",
    match: "deploy",
  });
});

test("a match inside a code fence's language tag is kept", () => {
  const text = "Plan:\n```typescript\nconst a = 1;\n```";
  const start = text.indexOf("type");
  expect(shown(text, start, start + 4)).toEqual({
    text: "Plan: typescript const a = 1;",
    match: "type",
  });
  const end = text.indexOf("script");
  expect(shown(text, end, end + 6)).toEqual({
    text: "Plan: typescript const a = 1;",
    match: "script",
  });
  // A tag without the match still goes.
  const code = text.indexOf("const");
  expect(shown(text, code, code + 5).text).toBe("Plan: const a = 1;");
});

test("wide characters count double in a lead without spaces, and emoji stay whole", () => {
  const text = "我们明天部署到生产环境然后检查日志再deploy";
  const start = text.indexOf("deploy");
  expect(shown(text, start, start + 6)).toEqual({
    text: "… 境然后检查日志再deploy",
    match: "deploy",
  });
  const emoji = `${"😀".repeat(12)}deploy`;
  expect(shown(emoji, 24, 30)).toEqual({
    text: `… ${"😀".repeat(8)}deploy`,
    match: "deploy",
  });
});
