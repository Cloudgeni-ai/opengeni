// Handles bursts of screenshots like a turn worker does, then reports how much
// of the memory they took is still private to this process.
import { readFileSync } from "node:fs";
import sharp from "sharp";

import { compactComputerImage } from "../../src/computer-image-encoding";
import { IMAGE_MEMORY_RELEASE_DELAY_MS } from "../../src/image-memory";
import { createModelImageSizer } from "../../src/model-image-sizing";

const privateMb = () =>
  Number(/RssAnon:\s+(\d+)/.exec(readFileSync("/proc/self/status", "utf8"))![1]) / 1024;

const screenshot = await sharp({
  create: {
    width: 1920,
    height: 1200,
    channels: 3,
    noise: { type: "gaussian", mean: 180, sigma: 4 },
  },
})
  .png()
  .toBuffer();
const start = privateMb();
let peak = start;
const sampling = setInterval(() => (peak = Math.max(peak, privateMb())), 5);
for (let burst = 0; burst < 4; burst += 1) {
  await Promise.all(
    Array.from({ length: 12 }, async (_, index) => {
      if (index % 2) return void (await compactComputerImage(screenshot, "image/png"));
      const sizer = createModelImageSizer(1_400 + burst * 12 + index);
      await sizer(screenshot.toString("base64"), "image/png");
    }),
  );
}
clearInterval(sampling);
Bun.gc(true);
await Bun.sleep(IMAGE_MEMORY_RELEASE_DELAY_MS + 500);
console.log(JSON.stringify({ peakMb: peak - start, heldMb: privateMb() - start }));
process.exit(0);
