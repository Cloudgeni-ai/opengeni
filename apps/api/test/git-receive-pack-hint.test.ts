import { describe, expect, test } from "bun:test";

import { withReceivePackHint } from "../src/integrations/git-receive-pack";

const REFUSAL = /without `?workflow`? scope/iu;
const HINT = "Opengeni: allow workflow changes";

const pkt = (payload: Buffer) =>
  Buffer.concat([Buffer.from((payload.length + 4).toString(16).padStart(4, "0")), payload]);
const band = (n: number, text: string) =>
  pkt(Buffer.concat([Buffer.from([n]), Buffer.from(text, "latin1")]));
const FLUSH = Buffer.from("0000");
const hintLine = band(2, `${HINT}\n`);

async function transform(body: Buffer, chunkSize = body.length): Promise<Buffer> {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let at = 0; at < body.length; at += chunkSize)
        controller.enqueue(body.subarray(at, at + chunkSize));
      controller.close();
    },
  });
  return Buffer.from(
    await new Response(withReceivePackHint(stream, REFUSAL, () => HINT)).arrayBuffer(),
  );
}

describe("receive-pack hint", () => {
  test("a refusal split across two side-band packets is still found, at any chunking", async () => {
    const body = Buffer.concat([
      band(1, "ng refs/heads/ci refusing to allow an OAuth App to update workflow without `work"),
      band(1, "flow` scope\n"),
      FLUSH,
    ]);
    const expected = Buffer.concat([body.subarray(0, -4), hintLine, FLUSH]);
    for (const size of [1, 3, 7, body.length])
      expect((await transform(body, size)).equals(expected)).toBe(true);
  });

  test("an empty keepalive packet first doesn't hide a side-band response", async () => {
    const body = Buffer.concat([Buffer.from("0004"), band(1, "without workflow scope\n"), FLUSH]);
    expect(
      (await transform(body)).equals(Buffer.concat([body.subarray(0, -4), hintLine, FLUSH])),
    ).toBe(true);
  });

  test("non-side-band, non-pkt-line and truncated bodies pass through unchanged", async () => {
    const plain = Buffer.concat([
      pkt(Buffer.from("ng refs/heads/ci without workflow scope\n")),
      FLUSH,
    ]);
    const text = Buffer.from("error: without `workflow` scope\n");
    const truncated = Buffer.concat([band(1, "without workflow scope\n"), Buffer.from("00ff12")]);
    for (const body of [plain, text, truncated])
      expect((await transform(body, 5)).equals(body)).toBe(true);
  });
});
