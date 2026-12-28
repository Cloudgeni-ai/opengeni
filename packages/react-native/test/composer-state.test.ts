import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createOpenGeniText } from "@opengeni/react/messages";
import {
  composerAlternateSend,
  composerTrailingMode,
  nativeLoadingPhrases,
  textFieldSelectionColors,
} from "../src/timeline/composer-state";
import { webColorsDark, webColorsLight } from "../src/ui/web-tokens.gen";

const t = createOpenGeniText();

const idle = {
  value: "",
  canSend: false,
  paused: false,
  running: false,
  canResume: true,
  canPause: true,
  canCall: true,
};

describe("composer trailing action", () => {
  test("an empty, idle composer offers the call when the host has one", () => {
    expect(composerTrailingMode(idle)).toBe("call");
    expect(composerTrailingMode({ ...idle, canCall: false })).toBe("idle");
  });

  test("anything to send wins over the call", () => {
    expect(composerTrailingMode({ ...idle, value: "hi" })).toBe("send");
    // Attachments alone make the message sendable.
    expect(composerTrailingMode({ ...idle, canSend: true })).toBe("send");
    // Whitespace is not a message.
    expect(composerTrailingMode({ ...idle, value: "  " })).toBe("call");
  });

  test("pause and resume keep their place while the agent runs or is paused", () => {
    expect(composerTrailingMode({ ...idle, running: true })).toBe("pause");
    expect(composerTrailingMode({ ...idle, paused: true })).toBe("resume");
    expect(composerTrailingMode({ ...idle, running: true, canPause: false })).toBe("call");
  });

  test("while it runs, the one trailing button is Stop until the person types, then Send", () => {
    const running = { ...idle, running: true, canStop: true };
    expect(composerTrailingMode(running)).toBe("stop");
    // Typing makes it Send (the message queues); clearing brings Stop back.
    expect(composerTrailingMode({ ...running, value: "also this" })).toBe("send");
    expect(composerTrailingMode({ ...running, value: "" })).toBe("stop");
    // Stop never pauses, and a pause applied elsewhere still offers Resume.
    expect(composerTrailingMode({ ...running, canPause: false })).toBe("stop");
    expect(composerTrailingMode({ ...running, paused: true })).toBe("resume");
  });

  test("while a call is live or reconnecting, Stop steps aside for the call", () => {
    const running = { ...idle, running: true, canStop: true };
    // A call starting while work runs: Stop until the call is on.
    expect(composerTrailingMode({ ...running, callLive: false })).toBe("stop");
    // On the call (live or reconnecting): the button returns to the call.
    expect(composerTrailingMode({ ...running, callLive: true })).toBe("call");
    expect(composerTrailingMode({ ...running, callLive: true, canStop: false })).toBe("call");
    // Typing still sends during a call.
    expect(composerTrailingMode({ ...running, callLive: true, value: "hi" })).toBe("send");
    // The call ends (or fails) while work runs: Stop is back.
    expect(composerTrailingMode({ ...running, callLive: false })).toBe("stop");
  });
});

describe("composer alternate send", () => {
  const working = { trailing: "send" as const, available: true };

  test("a phone can always queue or steer while the agent works", () => {
    expect(composerAlternateSend({ ...working, alternateSend: "queue" })).toBe("queue");
    expect(composerAlternateSend({ ...working, alternateSend: "steer" })).toBe("steer");
  });

  test("only beside Send, while Send takes its busy path, and when the host offers it", () => {
    expect(
      composerAlternateSend({ ...working, alternateSend: "steer", trailing: "pause" }),
    ).toBeNull();
    expect(composerAlternateSend({ ...working, alternateSend: null })).toBeNull();
    expect(composerAlternateSend({ ...working })).toBeNull();
    expect(
      composerAlternateSend({ ...working, alternateSend: "steer", available: false }),
    ).toBeNull();
  });
});

describe("native loading phrases", () => {
  test("one plain status survives both startup phases", () => {
    expect(nativeLoadingPhrases(t, [], "preparing")).toEqual(["Working"]);
    expect(nativeLoadingPhrases(t, [], "waiting")).toEqual(["Working"]);
  });

  test("a host's phrases replace both phases, as on web", () => {
    const own = ["Looking into it…", "One moment…"];
    expect(nativeLoadingPhrases(t, own, "preparing")).toBe(own);
    expect(nativeLoadingPhrases(t, own, "waiting")).toBe(own);
  });
});

describe("textFieldSelectionColors", () => {
  test("Android highlights with the translucent selection token, never the opaque accent", () => {
    for (const colors of [webColorsDark, webColorsLight]) {
      const props = textFieldSelectionColors(colors, "android");
      expect(props.selectionColor).toBe(colors["text-selection"]);
      expect(props.selectionColor).toMatch(/^rgba\(.*, 0\.\d+\)$/);
      expect(props.cursorColor).toBe(colors.accent);
      expect(props.selectionHandleColor).toBe(colors.accent);
    }
  });

  test("iOS tints the field with the selection token's hue, opaque, so the caret stays solid", () => {
    // UIKit draws the highlight as its own translucent wash of the tint.
    expect(textFieldSelectionColors(webColorsDark, "ios")).toEqual({
      selectionColor: "rgba(73, 139, 235, 1)",
    });
    expect(textFieldSelectionColors(webColorsLight, "ios")).toEqual({
      selectionColor: "rgba(56, 131, 255, 1)",
    });
  });

  test("a host's selection color reaches the iOS caret and highlight", () => {
    const branded = { ...webColorsLight, "text-selection": "#e0601a52" };
    expect(textFieldSelectionColors(branded, "ios").selectionColor).toBe("rgba(224, 96, 26, 1)");
    expect(textFieldSelectionColors(branded, "android").selectionColor).toBe("#e0601a52");
  });

  test("every themed text field takes the theme's caret and selection colors", () => {
    const root = join(import.meta.dir, "../src");
    const files = ["timeline", "meetings"].flatMap((dir) =>
      readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
        .filter((name) => name.endsWith(".tsx"))
        .map((name) => join(root, dir, name)),
    );
    const fields = files.flatMap((file) => {
      const source = readFileSync(file, "utf8");
      return [...source.matchAll(/<TextInput\b[^>]*?>/gs)].map((match) => ({
        file: file.slice(root.length + 1),
        themed: match[0].includes("{...textFieldColors}"),
      }));
    });
    expect(fields.length).toBeGreaterThan(10);
    expect(fields.filter((field) => !field.themed)).toEqual([]);
  });
});
