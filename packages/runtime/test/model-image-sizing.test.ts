import { expect, test } from "bun:test";
import { randomInt } from "node:crypto";
import sharp from "sharp";
import { createModelImageSizer, createRequestImageSizer } from "../src/model-image-sizing";
import { AnthropicMessagesModel } from "../src/anthropic-messages";
import {
  ANTHROPIC_IMAGE_MAX_ENCODED_BYTES,
  AnthropicRequestSizeError,
} from "../src/anthropic-request-size";
import type { ModelRequest } from "@openai/agents";
import type { ResolvedModelProvider } from "@opengeni/config";

const raster = (width: number, height: number) =>
  sharp({
    create: { width, height, channels: 4, background: { r: 32, g: 64, b: 96, alpha: 0.5 } },
  });

test.each(["png", "jpeg", "webp", "gif"] as const)(
  "%s small images preserve exact bytes and large images have a stable raster projection",
  async (format) => {
    const type = `image/${format}`;
    const small = (await raster(32, 16)[format]().toBuffer()).toString("base64");
    const large = (await raster(3072, 1536)[format]().toBuffer()).toString("base64");
    const size = createModelImageSizer(2000);
    expect((await size(small, type)).data).toBe(small);
    const first = await size(large, type);
    expect(first).toMatchObject({
      originalWidth: 3072,
      originalHeight: 1536,
      width: 2000,
      height: 1000,
    });
    expect(["image/png", "image/webp"]).toContain(first.mediaType);
    expect(first.data.length).toBeLessThanOrEqual(large.length);
    const metadata = await sharp(Buffer.from(first.data, "base64")).metadata();
    expect(metadata.width).toBe(2000);
    expect(metadata.height).toBe(1000);
    expect(await size(large, type)).toEqual(first);
    expect(await createModelImageSizer(2000)(large, type)).toEqual(first);
  },
);

test("portrait sizing preserves aspect ratio and transparent pixels", async () => {
  const image = await createModelImageSizer(2000)(
    (await raster(1536, 3072).png().toBuffer()).toString("base64"),
    "image/png",
  );
  expect(image.width).toBe(1000);
  expect(image.height).toBe(2000);
  expect((await sharp(Buffer.from(image.data, "base64")).metadata()).hasAlpha).toBe(true);
});

test("resizing applies EXIF orientation before stripping metadata", async () => {
  const bytes = await raster(3072, 1536).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const sized = await createModelImageSizer(2000)(bytes.toString("base64"), "image/jpeg");
  expect(sized).toMatchObject({
    originalWidth: 1536,
    originalHeight: 3072,
    width: 1000,
    height: 2000,
  });
  expect((await sharp(Buffer.from(sized.data, "base64")).metadata()).orientation).toBeUndefined();
});

test("high-entropy JPEG projections never grow individual or multi-image payloads", async () => {
  const pixels = Buffer.alloc(2100 * 2100 * 3);
  let seed = 17;
  for (let i = 0; i < pixels.length; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    pixels[i] = seed & 255;
  }
  const bytes = await sharp(pixels, { raw: { width: 2100, height: 2100, channels: 3 } })
    .jpeg({ quality: 50 })
    .toBuffer();
  const encoded = bytes.toString("base64");
  expect(encoded.length).toBeLessThan(10 * 1024 * 1024);
  // RED witness for the prior dimension-only policy: individually admissible
  // images can collectively exceed the provider's entire HTTP request limit.
  const prior = await createModelImageSizer(2000)(encoded, "image/jpeg");
  expect(prior.data.length * 55).toBeGreaterThan(32_000_000);
  const sized = await createModelImageSizer(2000, ANTHROPIC_IMAGE_MAX_ENCODED_BYTES)(
    encoded,
    "image/jpeg",
  );
  expect(sized.mediaType).toBe("image/webp");
  expect(sized.data.length).toBeLessThanOrEqual(ANTHROPIC_IMAGE_MAX_ENCODED_BYTES);
  expect(sized.data.length).toBeLessThanOrEqual(encoded.length);
  expect(
    await createModelImageSizer(2000, ANTHROPIC_IMAGE_MAX_ENCODED_BYTES)(encoded, "image/jpeg"),
  ).toEqual(sized);
  let calls = 0;
  const model = new AnthropicMessagesModel(provider, "claude-opus-5-5", (async (_url, init) => {
    calls++;
    expect(String(init?.body).length).toBeLessThan(32_000_000);
    const sent = JSON.parse(String(init?.body));
    const images = sent.messages[0].content.filter((block: any) => block.type === "image");
    expect(images).toHaveLength(10);
    for (const image of images) expect(image.source.data).toBe(sized.data);
    return response();
  }) as typeof fetch);
  await model.getResponse(
    request([
      {
        role: "user",
        content: Array.from({ length: 10 }, () => ({
          type: "input_image",
          image: `data:image/jpeg;base64,${encoded}`,
        })),
      },
    ]),
  );
  const failure = await model
    .getResponse(
      request([
        {
          role: "user",
          content: Array.from({ length: 100 }, () => ({
            type: "input_image",
            image: `data:image/jpeg;base64,${encoded}`,
          })),
        },
      ]),
    )
    .catch((caught: unknown) => caught);
  expect(failure).toBeInstanceOf(AnthropicRequestSizeError);
  expect((failure as AnthropicRequestSizeError).requestSize.imageCount).toBe(100);
  expect(calls).toBe(1);
}, 60_000);

test("invalid and active formats fail before entering other image decoders", async () => {
  const size = createModelImageSizer(2000);
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="4000"/>',
  ).toString("base64");
  await expect(size(svg, "image/svg+xml")).rejects.toThrow("Model image could not be decoded");
  await expect(size(svg, "image/png")).rejects.toThrow("Model image could not be decoded");
  await expect(size("aGVsbG8=", "image/png")).rejects.toThrow("Model image could not be decoded");
  expect(() => createModelImageSizer(0)).toThrow(RangeError);
});

/**
 * The renditions of a picture over the size limit, each encoded on its own from
 * the source, in the order they are considered. Chats keep sending the pictures
 * they have sent, so these exact bytes may never change.
 */
async function renditionsOneByOne(bytes: Buffer): Promise<{ step: string; data: string }[]> {
  const pipeline = sharp(bytes, { limitInputPixels: 64_000_000, failOn: "error" })
    .autoOrient()
    .resize({ width: 400, height: 400, fit: "inside", withoutEnlargement: true });
  const renditions = [
    { step: "png", data: (await pipeline.clone().png().toBuffer()).toString("base64") },
  ];
  for (const quality of [90, 65, 45]) {
    const data = (await pipeline.clone().webp({ quality }).toBuffer()).toString("base64");
    renditions.push({ step: `webp ${quality}`, data });
  }
  const smaller = await sharp(bytes, { limitInputPixels: 64_000_000, failOn: "error" })
    .autoOrient()
    .resize({ width: 300, height: 300, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 75 })
    .toBuffer();
  renditions.push({ step: "smaller", data: smaller.toString("base64") });
  return renditions;
}

test("every outcome of a resize has the bytes of encoding one rendition after another", async () => {
  const [width, height] = [900, 600];
  const pixels = Buffer.alloc(width * height * 3);
  let state = 23;
  for (let i = 0; i < pixels.length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    pixels[i] = ((Math.floor(i / 3) % width) >> 2) + (state & 31);
  }
  const picture = () => sharp(pixels, { raw: { width, height, channels: 3 } });
  const large = { compressionLevel: 0 } as const;
  const sources: Record<string, Buffer> = {
    png: await picture().png(large).toBuffer(),
    "transparent png": await picture().ensureAlpha(0.4).png(large).toBuffer(),
    "16-bit png": await picture().toColourspace("rgb16").png(large).toBuffer(),
    "gray png": await picture().grayscale().png(large).toBuffer(),
    jpeg: await picture().jpeg({ quality: 100 }).toBuffer(),
    "gray jpeg": await picture().grayscale().jpeg({ quality: 100 }).toBuffer(),
    "turned jpeg": await picture()
      .jpeg({ quality: 100 })
      .withMetadata({ orientation: 6, density: 300 })
      .toBuffer(),
    "wide-gamut jpeg": await picture().jpeg({ quality: 100 }).withIccProfile("p3").toBuffer(),
    "cmyk jpeg": await picture().toColourspace("cmyk").jpeg({ quality: 100 }).toBuffer(),
  };
  // Smooth pictures take far less room as WebP than as PNG, so there the first
  // quality fits although the PNG was many times over the limit.
  sources["smooth jpeg"] = await picture().blur(8).jpeg({ quality: 100 }).toBuffer();
  sources["smooth transparent png"] = await picture()
    .blur(8)
    .ensureAlpha(0.4)
    .png(large)
    .toBuffer();
  // Hard edges at full size, like sharp text, take little less room as WebP.
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state & 0xffff;
  };
  const cells = Array.from({ length: 134 * 84 }, () => (next() % 2 ? 20 : 240));
  const edges = Buffer.alloc(400 * 250);
  for (let i = 0; i < edges.length; i++) {
    const cell = Math.floor(i / 400 / 3) * 134 + Math.floor((i % 400) / 3);
    edges[i] = cells[cell]! + (next() & 7);
  }
  const edgesRaw = { raw: { width: 400, height: 250, channels: 1 } } as const;
  sources["hard-edged png"] = await sharp(edges, edgesRaw)
    .toColourspace("srgb")
    .png(large)
    .toBuffer();
  const seen = new Set<string>();
  for (const [name, bytes] of Object.entries(sources)) {
    const encoded = bytes.toString("base64");
    const renditions = await renditionsOneByOne(bytes);
    for (const { data } of renditions) {
      // With exactly this much room, the first rendition that fits is the answer.
      const limit = Math.min(data.length, encoded.length);
      const expected = renditions.find((rendition) => rendition.data.length <= limit);
      if (!expected) continue;
      const sized = await createModelImageSizer(400, limit)(encoded, "image/png");
      expect({ name, step: expected.step, same: sized.data === expected.data }).toEqual({
        name,
        step: expected.step,
        same: true,
      });
      expect(sized.mediaType).toBe(expected.step === "png" ? "image/png" : "image/webp");
      // The qualities are encoded together when the PNG is four times too large.
      const together = renditions[0]!.data.length >= 4 * limit;
      seen.add(`${expected.step}, ${together ? "together" : "in turn"}`);
    }
  }
  expect([...seen].sort()).toEqual([
    "png, in turn",
    "smaller, in turn",
    "smaller, together",
    "webp 45, in turn",
    "webp 45, together",
    "webp 65, in turn",
    "webp 65, together",
    "webp 90, in turn",
    "webp 90, together",
  ]);
}, 60_000);

test("a raster image under the wrong type label is labelled by its bytes", async () => {
  const size = createModelImageSizer(2000);
  const jpeg = (await raster(32, 16).jpeg().toBuffer()).toString("base64");
  const png = (await raster(32, 16).png().toBuffer()).toString("base64");
  expect(await size(jpeg, "image/png")).toMatchObject({ data: jpeg, mediaType: "image/jpeg" });
  expect(await size(png, "image/jpeg")).toMatchObject({ data: png, mediaType: "image/png" });
  expect(await size(jpeg, "application/octet-stream")).toMatchObject({
    data: jpeg,
    mediaType: "image/jpeg",
  });
  // A mislabeled photo still takes the JPEG re-encode path when it is resized.
  const large = (await raster(3072, 1536).jpeg().toBuffer()).toString("base64");
  const sized = await createModelImageSizer(2000, 10 * 1024 * 1024, { jpegQuality: 85 })(
    large,
    "image/png",
  );
  expect(sized).toMatchObject({ mediaType: "image/jpeg", width: 2000, height: 1000 });
});

test("a JPEG sent as image/png reaches Claude as image/jpeg with no resize note", async () => {
  const jpeg = (await raster(32, 16).jpeg().toBuffer()).toString("base64");
  const bodies: any[] = [];
  const model = new AnthropicMessagesModel(provider, "claude-opus-5-5", (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return response();
  }) as typeof fetch);
  await model.getResponse(
    request([
      {
        role: "user",
        content: [
          { type: "input_text", text: "What is in this screenshot?" },
          { type: "input_image", image: `data:image/png;base64,${jpeg}` },
        ],
      },
    ]),
  );
  const content = bodies[0].messages[0].content;
  const images = content.filter((block: any) => block.type === "image");
  expect(images).toHaveLength(1);
  expect(images[0].source).toEqual({ type: "base64", media_type: "image/jpeg", data: jpeg });
  expect(JSON.stringify(content)).not.toContain("Image resized for transport");
});

const provider: ResolvedModelProvider = {
  id: "claude",
  label: "Claude",
  kind: "api-key",
  api: "anthropic-messages",
  wireProfile: "openai",
  builtin: false,
  baseUrl: "https://example.test/v1",
  apiKey: "synthetic-key",
  credentialSource: { kind: "deployment", mechanism: "api_key" },
  billing: { upstreamPayer: "deployment", metering: "external" },
};
const response = () =>
  Response.json({
    id: "msg_synthetic",
    content: [{ type: "text", text: "Done" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
  });
const request = (input: ModelRequest["input"]): ModelRequest => ({
  input,
  systemInstructions: "Synthetic instructions",
  modelSettings: { reasoning: { effort: "high" } },
  tools: [],
  handoffs: [],
  outputType: "text",
  tracing: false,
});
const unmarked = (blocks: any[]) => blocks.map(({ cache_control: _cache, ...block }) => block);

test("20 to 21 images never changes the previous projected prefix, even in a new model instance", async () => {
  const large = (await raster(3072, 1536).png().toBuffer()).toString("base64");
  const small = (await raster(32, 16).png().toBuffer()).toString("base64");
  const bodies: any[] = [];
  const transport = (async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const images = body.messages[0].content.filter((block: any) => block.type === "image");
    for (const image of images) {
      const metadata = await sharp(Buffer.from(image.source.data, "base64")).metadata();
      expect(metadata.width).toBeLessThanOrEqual(2000);
      expect(metadata.height).toBeLessThanOrEqual(2000);
    }
    bodies.push(body);
    return response();
  }) as typeof fetch;
  const input = (count: number) => [
    {
      type: "message" as const,
      role: "user" as const,
      content: Array.from({ length: count }, (_, index) => ({
        type: "input_image" as const,
        image: `data:image/png;base64,${index === 0 ? large : small}`,
      })),
    },
  ];
  const first = request(input(20));
  const next = request(input(21));
  const canonical = JSON.stringify([first, next]);
  const model = new AnthropicMessagesModel(provider, "claude-opus-5-5", transport);
  await model.getResponse(first);
  await model.getResponse(next);
  await new AnthropicMessagesModel(provider, "claude-opus-5-5", transport).getResponse(next);
  const prefix = unmarked(bodies[0].messages[0].content);
  expect(unmarked(bodies[1].messages[0].content).slice(0, prefix.length)).toEqual(prefix);
  expect(bodies[2].messages).toEqual(bodies[1].messages);
  expect(bodies[1].system).toEqual(bodies[0].system);
  expect(bodies[1].thinking).toEqual(bodies[0].thinking);
  expect(bodies[1].output_config).toEqual(bodies[0].output_config);
  expect(JSON.stringify([first, next])).toBe(canonical);
});

test("nested tool images preserve pairing, signed thinking, coordinate mapping and cache boundaries", async () => {
  const image = (await raster(3072, 1536).png().toBuffer()).toString("base64");
  let sent: any;
  const model = new AnthropicMessagesModel(provider, "claude-opus-5-5", (async (_url, init) => {
    sent = JSON.parse(String(init?.body));
    return response();
  }) as typeof fetch);
  const signed = {
    type: "thinking",
    thinking: "Synthetic signed content",
    signature: "synthetic-signature",
  };
  const req = request([
    { role: "user", content: [{ type: "input_image", image: `data:image/png;base64,${image}` }] },
    { type: "reasoning", providerData: { anthropic: { block: signed } } },
    { type: "function_call", name: "inspect", callId: "call_synthetic", arguments: "{}" },
    {
      type: "function_call_result",
      callId: "call_synthetic",
      output: [{ type: "input_image", image: `data:image/png;base64,${image}` }],
    },
  ] as any);
  const before = JSON.stringify(req);
  await model.getResponse(req);
  const toolResult = sent.messages.at(-1).content[0];
  expect(toolResult.tool_use_id).toBe("call_synthetic");
  expect(toolResult.content[0].source.media_type).toBe("image/png");
  expect(toolResult.content[1].text).toContain("original 3072x1536; encoded image 2000x1000");
  expect(toolResult.content[1].text).toContain("any further provider resizing");
  expect(toolResult.cache_control).toEqual({ type: "ephemeral", ttl: "5m" });
  expect(sent.messages[1].content[0]).toEqual(signed);
  expect(sent.messages[0].content[0].cache_control).toBeUndefined();
  expect(sent.messages[0].content[1].cache_control).toEqual({ type: "ephemeral", ttl: "5m" });
  expect(JSON.stringify(req)).toBe(before);
});

test("URL sources remain unchanged without application-side fetching", async () => {
  let sent: any;
  const model = new AnthropicMessagesModel(provider, "claude-opus-5-5", (async (_url, init) => {
    sent = JSON.parse(String(init?.body));
    return response();
  }) as typeof fetch);
  await model.getResponse(
    request([
      { role: "user", content: [{ type: "input_image", image: "https://example.test/image.png" }] },
    ]),
  );
  expect(sent.messages[0].content[0].source).toEqual({
    type: "url",
    url: "https://example.test/image.png",
  });
});

/** A phone-sized JPEG with real detail, so sizing it costs real decode and encode time. */
async function photo(width = 4032, height = 3024): Promise<string> {
  const pixels = Buffer.alloc(width * height * 3);
  let state = randomInt(1, 2 ** 31);
  for (let i = 0; i < pixels.length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    pixels[i] = ((Math.floor(i / 3) % width) >> 4) + (state & 15);
  }
  const jpeg = await sharp(pixels, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 90 })
    .toBuffer();
  return jpeg.toString("base64");
}

test("every sizer shares one projection of an image, computed once", async () => {
  const image = await photo(3072, 2304);
  const sizer = () => createModelImageSizer(2000, ANTHROPIC_IMAGE_MAX_ENCODED_BYTES);
  const [first, concurrent] = await Promise.all([
    sizer()(image, "image/jpeg"),
    sizer()(image, "image/jpeg"),
  ]);
  expect(concurrent).toBe(first);
  expect(await sizer()(image, "image/jpeg")).toBe(first);
  expect(first).toMatchObject({ width: 2000, height: 1500 });
  // Other settings are another projection, never a cache hit of this one.
  const smaller = await createModelImageSizer(1000, ANTHROPIC_IMAGE_MAX_ENCODED_BYTES)(
    image,
    "image/jpeg",
  );
  expect(smaller).toMatchObject({ width: 1000, height: 750 });
});

test("images that fit are remembered without a copy of their data", async () => {
  const size = createModelImageSizer(2000);
  const megabyte = 1024 * 1024;
  // Bytes after the end marker keep the picture valid and make each one 1 MB.
  const small = await raster(32, 16).jpeg().toBuffer();
  const image = (index: number) =>
    Buffer.concat([small, Buffer.alloc(megabyte - small.length, index)]).toString("base64");
  await size(image(0), "image/jpeg");
  Bun.gc(true);
  const before = process.memoryUsage().heapUsed;
  for (let index = 1; index <= 40; index++) {
    const data = image(index);
    expect((await size(data, "image/jpeg")).data === data).toBe(true);
  }
  Bun.gc(true);
  expect((process.memoryUsage().heapUsed - before) / megabyte).toBeLessThan(10);
  // A hit gives the same answer as the first time, with the caller's own text.
  const again = image(1);
  const sized = await size(again, "image/jpeg");
  expect(sized.data === again).toBe(true);
  expect({ ...sized, data: "" }).toEqual({
    data: "",
    mediaType: "image/jpeg",
    originalWidth: 32,
    originalHeight: 16,
    width: 32,
    height: 16,
  });
});

test("a new model object sends a long photo chat's request byte-identically without re-encoding the photos", async () => {
  const photos = await Promise.all([photo(), photo(), photo()]);
  const text = "lorem ipsum dolor sit amet consectetur adipiscing elit ".repeat(100);
  // About 270k tokens: the photos, then a long tool loop with signed thinking.
  const input: any[] = [
    {
      role: "user",
      content: [
        { type: "input_text", text: "Here are the photos." },
        ...photos.map((data) => ({ type: "input_image", image: `data:image/jpeg;base64,${data}` })),
      ],
    },
  ];
  for (let round = 0; round < 200; round++) {
    input.push(
      {
        type: "reasoning",
        providerData: {
          anthropic: {
            block: { type: "thinking", thinking: text.slice(0, 600), signature: `sig-${round}` },
          },
        },
      },
      {
        type: "function_call",
        name: "inspect",
        callId: `call_${round}`,
        arguments: JSON.stringify({ round }),
      },
      { type: "function_call_result", callId: `call_${round}`, output: `${round} ${text}` },
    );
  }
  input.push({ role: "user", content: [{ type: "input_text", text: "Go on." }] });
  const sent: Array<{ body: string; buildMs: number }> = [];
  let started = 0;
  const transport = (async (_url, init) => {
    sent.push({ body: String(init?.body), buildMs: performance.now() - started });
    return response();
  }) as typeof fetch;
  // Every turn attempt builds a new model object for the same history.
  for (let attempt = 0; attempt < 3; attempt++) {
    started = performance.now();
    await new AnthropicMessagesModel(provider, "claude-opus-5-5", transport).getResponse(
      request(input),
    );
  }
  const [cold, ...later] = sent;
  expect(
    JSON.parse(cold!.body).messages[0].content.filter((b: any) => b.type === "image"),
  ).toHaveLength(3);
  for (const attempt of later) {
    expect(attempt.body).toBe(cold!.body);
    // Only the first attempt decodes and re-encodes the photos; later attempts
    // pay for the history alone, not again for every image in it.
    expect(attempt.buildMs * 4).toBeLessThan(cold!.buildMs);
  }
}, 60_000);

/** Other chats' images: enough of them to push everything else out of the shared cache. */
async function fillSharedImageCache() {
  const small = await raster(8, 8).jpeg().toBuffer();
  const size = createModelImageSizer(2000);
  for (let index = 0; index < 600; index++) {
    const salt = Buffer.from(`${index}:${randomInt(2 ** 40)}`);
    await size(Buffer.concat([small, salt]).toString("base64"), "image/jpeg");
  }
}

test("a run keeps the images of its latest request when other chats fill the shared cache", async () => {
  const [kept, dropped] = await Promise.all([photo(), photo()]);
  const jpeg = (data: string) => ({ data, mediaType: "image/jpeg" });
  const size = createRequestImageSizer(2000, ANTHROPIC_IMAGE_MAX_ENCODED_BYTES);
  const [first, other] = await size([jpeg(kept!), jpeg(dropped!)]);
  await fillSharedImageCache();
  // The very same result object: encoding again would make a new one.
  const [again] = await size([jpeg(kept!)]);
  expect(again).toBe(first);
  // An image the latest request no longer sent is let go. Encoding it again
  // gives the same bytes.
  await fillSharedImageCache();
  const [keptAgain, back] = await size([jpeg(kept!), jpeg(dropped!)]);
  expect(keptAgain).toBe(first);
  expect(back).not.toBe(other);
  expect(back).toEqual(other);
}, 60_000);

test("images sized at the same time go out in order, with the bytes each has on its own", async () => {
  const large = await Promise.all([photo(), photo(), photo(), photo(), photo()]);
  const fits = (await raster(32, 16).jpeg().toBuffer()).toString("base64");
  const image = (data: string, type = "image/jpeg") => ({
    type: "input_image",
    image: `data:${type};base64,${data}`,
  });
  const opened = (callId: string, output: unknown[]) => [
    { type: "function_call", name: "open", callId, arguments: "{}" },
    { type: "function_call_result", name: "open", callId, output },
  ];
  const input: any[] = [
    {
      role: "user",
      content: [{ type: "input_text", text: "Read these pages." }, image(large[0]!)],
    },
    // A picture that fits, one under a wrong type label, and one sent twice.
    ...opened("a", [image(fits), image(large[1]!), image(fits, "image/png")]),
    ...opened("b", [image(large[2]!), image(large[0]!)]),
    ...opened("c", [image(large[3]!)]),
    ...opened("d", [image(large[4]!)]),
  ];
  const bodies: string[] = [];
  const model = new AnthropicMessagesModel(provider, "claude-opus-5-5", (async (_url, init) => {
    bodies.push(String(init?.body));
    return response();
  }) as typeof fetch);
  await model.getResponse(request(input));
  await fillSharedImageCache();
  await model.getResponse(request(input));
  expect(bodies[1]).toBe(bodies[0]!);

  await fillSharedImageCache();
  const alone = createModelImageSizer(2000, ANTHROPIC_IMAGE_MAX_ENCODED_BYTES);
  const expected: unknown[] = [];
  for (const data of [large[0]!, fits, large[1]!, fits, large[2]!, large[0]!, large[3]!, large[4]!])
    expected.push((await alone(data, "image/jpeg")).data);
  const sent: unknown[] = [];
  const visit = (blocks: any[]) => {
    for (const block of blocks) {
      if (block.type === "image") sent.push(block.source.data);
      else if (Array.isArray(block.content)) visit(block.content);
    }
  };
  for (const message of JSON.parse(bodies[0]!).messages) visit(message.content);
  expect(sent).toEqual(expected);
}, 60_000);

test("a request with an image that can't be sized fails, and the run goes on", async () => {
  const size = createRequestImageSizer(2000);
  const small = (await raster(32, 16).jpeg().toBuffer()).toString("base64");
  const good = { data: small, mediaType: "image/jpeg" };
  const bad = { data: Buffer.from("not a picture").toString("base64"), mediaType: "image/jpeg" };
  await expect(size([good, bad, good])).rejects.toThrow("could not be decoded");
  expect((await size([good]))[0]!.data).toBe(small);
  await expect(size([good], AbortSignal.abort(new Error("stopped")))).rejects.toThrow("stopped");
});
