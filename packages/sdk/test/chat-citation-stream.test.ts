import { expect, test } from "bun:test";
import {
  ProviderAnswerMarkupDeltaFilter,
  withoutProviderAnswerMarkupInEventPayload,
} from "@opengeni/contracts/provider-answer-text";
import { ChatTurnFold } from "../src/chat/fold";
import { makeEvent, SESSION_ID, WORKSPACE_ID } from "./helpers";

const open = "\uE200";
const sep = "\uE202";
const close = "\uE201";
const fixtures = [
  ["It ends in March.citeturn0search1turn0news2\nUse v3.", "It ends in March.\nUse v3."],
  ["A fileciteturn123file90turn3view1.", "A."],
  [`A. ${open}cite${sep}turn1search0${close}`, "A."],
  [`A. ${open}cite${sep}turn1search0${sep}turn3view1${close}\nB.`, "A.\nB."],
  [`A ${open}filecite${sep}turn3file0${close}.`, "A."],
  [`A. ${open}cite${sep}turn0sea`, "A."],
  [`A. ${open}cite${sep}${sep}\n\nNext.${close}`, "A.\n\nNext."],
  [`Before ${sep} after${close}.`, "Before  after."],
  ["We cite sources. An excited author can cite", "We cite sources. An excited author can cite"],
  [
    "See https://example.org/?id=7&utm_source=openai citeturn1view0.",
    "See https://example.org/?id=7.",
  ],
] as const;

test("every answer split produces the same append-only stream and SDK reply", () => {
  for (const [raw, expected] of fixtures) {
    const check = (pieces: string[]) => {
      const filter = new ProviderAnswerMarkupDeltaFilter();
      const fold = new ChatTurnFold(WORKSPACE_ID, SESSION_ID, null);
      let streamed = "";
      const feed = (sequence: number, type: string, text: string) => {
        for (const event of filter.filter([makeEvent(sequence, type, { text, messageId: "a" })])) {
          const payload = withoutProviderAnswerMarkupInEventPayload(event.type, event.payload);
          for (const chunk of fold.push({ ...event, payload }).chunks) {
            if (chunk.type === "text") streamed += chunk.text;
          }
          expect(streamed).toBe(expected.slice(0, streamed.length));
        }
      };
      pieces.forEach((piece, i) => feed(i + 1, "agent.message.delta", piece));
      feed(pieces.length + 1, "agent.message.completed", raw);
      feed(pieces.length + 2, "turn.completed", "");
      expect(streamed).toBe(expected);
      expect(fold.reply("completed").text).toBe(expected);
    };
    for (let i = 0; i <= raw.length; i++) check([raw.slice(0, i), raw.slice(i)]);
    check([...raw]);
  }
});
