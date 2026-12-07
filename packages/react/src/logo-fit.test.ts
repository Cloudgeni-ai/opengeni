import { describe, expect, test } from "bun:test";

import {
  cachedLogoFit,
  cachedLogoInk,
  logoFitFromPixels,
  logoInkFromPixels,
  measureLogo,
} from "./logo-fit";

const SIZE = 32;

/** RGBA pixels where `opaque(x, y)` decides each pixel's alpha. */
function pixels(opaque: (x: number, y: number) => boolean) {
  const data = new Uint8ClampedArray(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y += 1)
    for (let x = 0; x < SIZE; x += 1) data[(y * SIZE + x) * 4 + 3] = opaque(x, y) ? 255 : 0;
  return { width: SIZE, height: SIZE, data };
}

describe("logoFitFromPixels", () => {
  test("a square image with opaque edges is an app icon", () => {
    expect(
      logoFitFromPixels(
        256,
        256,
        pixels(() => true),
      ),
    ).toBe("cover");
  });

  test("an app icon with transparent rounded corners still fills the tile", () => {
    const rounded = pixels((x, y) => {
      const corner = (x < 3 || x > SIZE - 4) && (y < 3 || y > SIZE - 4);
      return !corner;
    });
    expect(logoFitFromPixels(180, 180, rounded)).toBe("cover");
  });

  test("a transparent mark with padding is padded", () => {
    const mark = pixels((x, y) => x > 6 && x < SIZE - 7 && y > 6 && y < SIZE - 7);
    expect(logoFitFromPixels(64, 64, mark)).toBe("contain");
  });

  test("a wide wordmark is never cropped, however opaque", () => {
    expect(
      logoFitFromPixels(
        300,
        80,
        pixels(() => true),
      ),
    ).toBe("contain");
    expect(
      logoFitFromPixels(
        0,
        0,
        pixels(() => true),
      ),
    ).toBe("contain");
  });
});

describe("measureLogo", () => {
  test("an image the canvas cannot read is a mark, and the answer is cached", () => {
    const tainted = {
      naturalWidth: 64,
      naturalHeight: 64,
      ownerDocument: {
        createElement: () => ({
          getContext: () => ({
            drawImage: () => undefined,
            getImageData: () => {
              throw new Error("SecurityError");
            },
          }),
        }),
      },
    } as unknown as HTMLImageElement;
    expect(measureLogo("https://cdn.example.test/logo.png", tainted).fit).toBe("contain");
    expect(cachedLogoFit("https://cdn.example.test/logo.png")).toBe("contain");
  });

  test("reads the drawn pixels of a loaded image", () => {
    const opaque = pixels(() => true);
    const image = {
      naturalWidth: 128,
      naturalHeight: 128,
      ownerDocument: {
        createElement: () => ({
          getContext: () => ({
            drawImage: () => undefined,
            getImageData: () => opaque,
          }),
        }),
      },
    } as unknown as HTMLImageElement;
    expect(measureLogo("/v1/catalog-assets/icon.png", image).fit).toBe("cover");
    expect(cachedLogoFit("/v1/catalog-assets/icon.png")).toBe("cover");
  });
});

/** A centred transparent mark drawn in one RGB colour. */
function glyph(rgb: readonly [number, number, number]) {
  const data = pixels((x, y) => x > 8 && x < SIZE - 9 && y > 8 && y < SIZE - 9);
  for (let index = 0; index < data.data.length; index += 4) {
    data.data[index] = rgb[0];
    data.data[index + 1] = rgb[1];
    data.data[index + 2] = rgb[2];
  }
  return data;
}

describe("logoInkFromPixels", () => {
  test("a black or near-black mark is dark ink, a white one light", () => {
    expect(logoInkFromPixels(glyph([17, 17, 17]))).toBe("dark");
    expect(logoInkFromPixels(glyph([36, 41, 47]))).toBe("dark");
    expect(logoInkFromPixels(glyph([250, 250, 250]))).toBe("light");
  });

  test("a coloured or mid-grey mark keeps its own colours", () => {
    expect(logoInkFromPixels(glyph([66, 133, 244]))).toBeNull();
    // Slate is a colour, not black ink.
    expect(logoInkFromPixels(glyph([31, 41, 55]))).toBeNull();
    expect(logoInkFromPixels(glyph([128, 128, 128]))).toBeNull();
  });

  test("a two-tone mark has no single ink", () => {
    const twoTone = glyph([0, 0, 0]);
    twoTone.data[(16 * SIZE + 16) * 4] = 255;
    twoTone.data[(16 * SIZE + 16) * 4 + 1] = 255;
    twoTone.data[(16 * SIZE + 16) * 4 + 2] = 255;
    expect(logoInkFromPixels(twoTone)).toBeNull();
  });

  test("nothing drawn is nothing to judge", () => {
    expect(logoInkFromPixels(pixels(() => false))).toBeNull();
  });

  test("a solid image is not a mark, however dark or light", () => {
    const solid = (value: number) => {
      const data = pixels(() => true);
      for (let index = 0; index < data.data.length; index += 4)
        data.data[index] = data.data[index + 1] = data.data[index + 2] = value;
      return data;
    };
    expect(logoInkFromPixels(solid(250))).toBeNull();
    expect(logoInkFromPixels(solid(10))).toBeNull();
  });

  test("only a transparent mark gets an ink; an app icon brings its own background", () => {
    const image = (data: ReturnType<typeof pixels>) =>
      ({
        naturalWidth: 64,
        naturalHeight: 64,
        ownerDocument: {
          createElement: () => ({
            getContext: () => ({ drawImage: () => undefined, getImageData: () => data }),
          }),
        },
      }) as unknown as HTMLImageElement;
    expect(measureLogo("/favicon.ico", image(glyph([17, 17, 17])))).toEqual({
      fit: "contain",
      ink: "dark",
    });
    expect(cachedLogoInk("/favicon.ico")).toBe("dark");
    const blackIcon = pixels(() => true);
    expect(measureLogo("/black-app-icon.png", image(blackIcon))).toEqual({
      fit: "cover",
      ink: null,
    });
    expect(cachedLogoInk("/never-measured.png")).toBeUndefined();
  });
});
