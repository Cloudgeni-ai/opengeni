import { afterEach, describe, expect, test } from "bun:test";
import { forgetRemoteLogos, loadRemoteLogo, passiveSvg } from "../src/passive-svg";

const svg = (inner: string, attributes = "") =>
  `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"${attributes}>${inner}</svg>`;

describe("passive SVG", () => {
  test("a logo that references only itself is drawn as checked", () => {
    // A stored catalog logo may be up to 512 KiB.
    const large = svg(`<path d="${"M0 0h1v1z".repeat(37 * 1024)}"/>`);
    expect(large.length).toBeGreaterThan(330 * 1024);
    expect(passiveSvg(large)).toBe(large);
    const logo = [
      '<?xml version="1.0" encoding="utf-8"?>',
      "<!-- Generator: Adobe Illustrator -->",
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">',
      svg(
        '<defs><linearGradient id="g"/><path id="p" d="M0 0h1"/></defs>' +
          "<style><![CDATA[.a{fill:url(#g)}]]></style>" +
          '<use xlink:href="#p"/><path class="a" fill="url( \'#g\' )" d="M0 0"/>' +
          '<image href="data:image/png;base64,iVBORw0KGgo="/><text>A &amp; B</text>',
      ),
    ].join("\n");
    const drawn = passiveSvg(logo);
    expect(drawn).not.toBeNull();
    expect(drawn).not.toContain("<!--");
    expect(drawn).not.toContain("DOCTYPE");
  });

  test("anything that could load from elsewhere is refused", () => {
    for (const active of [
      svg('<image href="https://tracker.example/p.png"/>'),
      svg('<image xlink:href="//tracker.example/p.png"/>'),
      svg("<image href=https://tracker.example/p.png />"),
      svg('<use href="https://tracker.example/s.svg#a"/>'),
      svg('<feImage href="http://tracker.example/x"/>'),
      svg('<path fill="url(https://tracker.example/g)"/>'),
      svg("<path style=\"filter:url('//tracker.example/f')\"/>"),
      svg("<style>@import 'https://tracker.example/a.css';</style>"),
      svg("<style>.a{background:image-set('x.png' 1x)}</style>"),
      svg("<style>.a{fill:url/**/(https://tracker.example/g)}</style>"),
      svg("<style>.a{fill:u\\72l(https://tracker.example/g)}</style>"),
      svg('<path style="fill:&#x75;rl(https://tracker.example/g)"/>'),
      `<!DOCTYPE svg [<!ENTITY t "https://tracker.example/p.png">]>${svg('<image href="&t;"/>')}`,
      `<?xml-stylesheet href="https://tracker.example/a.css"?>${svg("")}`,
      svg("<script>fetch('https://tracker.example')</script>"),
      svg("<foreignObject><img src='https://tracker.example/p.png'/></foreignObject>"),
      `<svg><image a='q' href="data:image/png;base64,AAAA href="http://e.x/a.png"/></svg>`,
      "<html><body>not a logo</body></html>",
      svg("x".repeat(600 * 1024)),
    ])
      expect(passiveSvg(active)).toBeNull();
  });
});

describe("remote logos", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    forgetRemoteLogos();
  });
  function serve(
    answers: Record<string, { type: string; body?: string | Uint8Array; ok?: boolean }>,
  ) {
    const asked: string[] = [];
    globalThis.fetch = (async (url: string) => {
      asked.push(url);
      const answer = answers[url];
      if (!answer) throw new Error("offline");
      return new Response((answer.body ?? new Uint8Array([137, 80, 78, 71])) as BodyInit, {
        status: answer.ok === false ? 404 : 200,
        headers: { "content-type": answer.type },
      });
    }) as unknown as typeof fetch;
    return asked;
  }

  test("the renderer follows the type found in the bytes, not the address", async () => {
    const asked = serve({
      "https://api.test/logo/a": { type: "image/svg+xml", body: svg('<path d="M0 0"/>') },
      "https://api.test/logo/b": { type: "image/png" },
      "https://api.test/logo/c": {
        type: "image/svg+xml; charset=utf-8",
        body: svg('<image href="https://tracker.example/p.png"/>'),
      },
      "https://api.test/logo/d": { type: "text/html", body: "<html></html>" },
      "https://api.test/logo/e": { type: "image/png", ok: false },
    });
    expect(await loadRemoteLogo("https://api.test/logo/a")).toEqual({
      svg: svg('<path d="M0 0"/>'),
    });
    expect(await loadRemoteLogo("https://api.test/logo/b")).toEqual({
      raster: "data:image/png;base64,iVBORw==",
    });
    expect(await loadRemoteLogo("https://api.test/logo/c")).toBeNull();
    expect(await loadRemoteLogo("https://api.test/logo/d")).toBeNull();
    expect(await loadRemoteLogo("https://api.test/logo/e")).toBeNull();
    expect(await loadRemoteLogo("https://api.test/logo/offline")).toBeNull();
    // Each address is fetched once.
    await loadRemoteLogo("https://api.test/logo/a");
    expect(asked.filter((url) => url.endsWith("/a"))).toHaveLength(1);
    // A failed one is tried again.
    await loadRemoteLogo("https://api.test/logo/offline");
    expect(asked.filter((url) => url.endsWith("/offline"))).toHaveLength(2);
    // A proxy error is not remembered either: once it recovers, the logo shows.
    await loadRemoteLogo("https://api.test/logo/e");
    expect(asked.filter((url) => url.endsWith("/e"))).toHaveLength(2);
  });

  test("a raster logo is drawn from the bytes of its one download", async () => {
    const bytes = new Uint8Array(1000).map((_, i) => (i * 37) % 256);
    serve({
      "https://api.test/logo/ico": { type: "image/x-icon", body: bytes },
      // A stored catalog logo may be up to 512 KiB.
      "https://api.test/logo/stored": {
        type: "image/png",
        body: new Uint8Array(440 * 1024).fill(7),
      },
      "https://api.test/logo/big": { type: "image/png", body: new Uint8Array(600 * 1024) },
      "https://api.test/logo/empty": { type: "image/png", body: new Uint8Array(0) },
      "https://api.test/logo/tiff": { type: "image/tiff" },
    });
    expect(await loadRemoteLogo("https://api.test/logo/ico")).toEqual({
      raster: `data:image/x-icon;base64,${Buffer.from(bytes).toString("base64")}`,
    });
    const stored = await loadRemoteLogo("https://api.test/logo/stored");
    expect(stored && "raster" in stored ? stored.raster.length : 0).toBeGreaterThan(440 * 1024);
    expect(await loadRemoteLogo("https://api.test/logo/big")).toBeNull();
    expect(await loadRemoteLogo("https://api.test/logo/empty")).toBeNull();
    expect(await loadRemoteLogo("https://api.test/logo/tiff")).toBeNull();
  });

  test("marks asking at once share one fetch", async () => {
    const asked = serve({ "https://api.test/logo/b": { type: "image/png" } });
    const [first, second] = await Promise.all([
      loadRemoteLogo("https://api.test/logo/b"),
      loadRemoteLogo("https://api.test/logo/b"),
    ]);
    expect(first).toEqual({ raster: "data:image/png;base64,iVBORw==" });
    expect(second).toEqual({ raster: "data:image/png;base64,iVBORw==" });
    expect(asked).toHaveLength(1);
  });
});
