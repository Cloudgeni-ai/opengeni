import { expect, test } from "bun:test";
import AxeBuilder from "@axe-core/playwright";
import { createHash } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { chromium, type Browser, type Page, type Request } from "playwright";
import {
  cancelledWithReplacedDocument,
  DocumentRequestLedger,
  isBrowserCancellation,
  observeChromiumNeutralSessionSetRequestAuthority,
} from "./browser-account-request-observation";
import { withAccountMenuAxeDiagnostics } from "./browser-account-axe-diagnostics";

const engine = process.env.OPENGENI_ACCOUNT_BROWSER_ENGINE ?? "chromium";
if (engine !== "chromium") {
  throw new Error("Chromium request-authority regression must run in the Chromium accounts lane");
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

test("the document ledger attributes requests to the document that issued them", () => {
  const ledger = new DocumentRequestLedger();
  const first = {};
  const firstRead = {};
  ledger.request(first, "http://127.0.0.1/a");
  ledger.response(first);
  expect(ledger.mainFrameNavigated("http://127.0.0.1/a#top")).toBe(true);
  ledger.request(firstRead, null);
  // A history-API navigation keeps the document.
  expect(ledger.mainFrameNavigated("http://127.0.0.1/b")).toBe(false);
  expect(ledger.replaced(firstRead)).toBe(false);
  expect(ledger.replacing(firstRead)).toBe(false);

  // A reload in flight is replacing the document; its own request is not.
  const reload = {};
  ledger.request(reload, "http://127.0.0.1/b");
  expect(ledger.replacing(firstRead)).toBe(true);
  expect(ledger.replacing(reload)).toBe(false);
  // No commit before the document response, nor for another URL.
  expect(ledger.mainFrameNavigated("http://127.0.0.1/b")).toBe(false);
  ledger.response(reload);
  expect(ledger.mainFrameNavigated("http://127.0.0.1/c")).toBe(false);
  expect(ledger.replaced(firstRead)).toBe(false);

  // A later document request supersedes the earlier one, which then commits nothing.
  const navigation = {};
  ledger.request(navigation, "http://127.0.0.1/c");
  expect(ledger.replaced(reload)).toBe(true);
  expect(ledger.replaced(navigation)).toBe(false);
  ledger.response(navigation);
  expect(ledger.mainFrameNavigated("http://127.0.0.1/c")).toBe(true);
  expect(ledger.replaced(firstRead)).toBe(true);
  const secondRead = {};
  ledger.request(secondRead, null);
  expect(ledger.replaced(secondRead)).toBe(false);
  expect(ledger.replacing(secondRead)).toBe(false);

  // A failed document request leaves the current document in place.
  const failed = {};
  ledger.request(failed, "http://127.0.0.1/d");
  expect(ledger.replacing(secondRead)).toBe(true);
  expect(ledger.replacingDocument()).toBe(true);
  ledger.failed(failed);
  expect(ledger.replacing(secondRead)).toBe(false);
  expect(ledger.replacingDocument()).toBe(false);
  expect(ledger.replaced(secondRead)).toBe(false);
  // Unknown requests are never claimed.
  expect(ledger.replaced({})).toBe(false);
  expect(ledger.replacing({})).toBe(false);
});

test("a cancellation reported before its replacing navigation is attributed once the navigation arrives", async () => {
  const ledger = new DocumentRequestLedger();
  const document = {};
  ledger.request(document, "http://127.0.0.1/a");
  ledger.response(document);
  expect(ledger.mainFrameNavigated("http://127.0.0.1/a")).toBe(true);
  let roundTrips = 0;

  // Evidence present at failure needs no round trip.
  const replacedRead = {};
  ledger.request(replacedRead, null);
  const firstReload = {};
  ledger.request(firstReload, "http://127.0.0.1/a");
  expect(
    await cancelledWithReplacedDocument(ledger, replacedRead, true, async () => {
      roundTrips += 1;
    }),
  ).toBe(true);
  ledger.response(firstReload);
  expect(ledger.mainFrameNavigated("http://127.0.0.1/a")).toBe(true);
  expect(roundTrips).toBe(0);

  // The engine reports the read's cancellation first; the round trip delivers
  // the reload's document request that took it down.
  const read = {};
  ledger.request(read, null);
  expect(ledger.replaced(read) || ledger.replacing(read)).toBe(false);
  const reload = {};
  expect(
    await cancelledWithReplacedDocument(ledger, read, false, async () => {
      roundTrips += 1;
      ledger.request(reload, "http://127.0.0.1/a");
    }),
  ).toBe(true);
  expect(roundTrips).toBe(1);
  ledger.response(reload);
  expect(ledger.mainFrameNavigated("http://127.0.0.1/a")).toBe(true);

  // The same holds when the round trip already delivers the commit.
  const committedRead = {};
  ledger.request(committedRead, null);
  const navigation = {};
  expect(
    await cancelledWithReplacedDocument(ledger, committedRead, false, async () => {
      ledger.request(navigation, "http://127.0.0.1/b");
      ledger.response(navigation);
      expect(ledger.mainFrameNavigated("http://127.0.0.1/b")).toBe(true);
    }),
  ).toBe(true);

  // Firefox delivers the navigation from its parent process, which a round
  // trip to the page does not order: it can take several round trips.
  const lateRead = {};
  ledger.request(lateRead, null);
  const lateNavigation = {};
  let lateRoundTrips = 0;
  expect(
    await cancelledWithReplacedDocument(ledger, lateRead, false, async () => {
      lateRoundTrips += 1;
      if (lateRoundTrips === 3) ledger.request(lateNavigation, "http://127.0.0.1/d");
    }),
  ).toBe(true);
  expect(lateRoundTrips).toBe(3);
  ledger.response(lateNavigation);
  expect(ledger.mainFrameNavigated("http://127.0.0.1/d")).toBe(true);

  // A cancellation no navigation explains stays unexplained, including when
  // the round trip fails or delivers a navigation that never replaces it.
  const aborted = {};
  ledger.request(aborted, null);
  expect(await cancelledWithReplacedDocument(ledger, aborted, false, async () => {}, 50)).toBe(
    false,
  );
  expect(
    await cancelledWithReplacedDocument(
      ledger,
      aborted,
      false,
      async () => {
        throw new Error("execution context was destroyed");
      },
      50,
    ),
  ).toBe(false);
  const failedNavigation = {};
  expect(
    await cancelledWithReplacedDocument(
      ledger,
      aborted,
      false,
      async () => {
        ledger.request(failedNavigation, "http://127.0.0.1/c");
        ledger.failed(failedNavigation);
      },
      50,
    ),
  ).toBe(false);
  // An unknown request is never claimed, even while a navigation is pending.
  expect(
    await cancelledWithReplacedDocument(
      ledger,
      {},
      false,
      async () => {
        ledger.request({}, "http://127.0.0.1/e");
      },
      50,
    ),
  ).toBe(false);
});

test.each([
  ["net::ERR_ABORTED", true],
  ["NS_BINDING_ABORTED", true],
  ["Load request cancelled", true],
  ["cancelled", true],
  ["net::ERR_CONNECTION_RESET", false],
  ["net::ERR_CONNECTION_REFUSED", false],
  ["net::ERR_ABORTED after timeout", false],
])("%s is a browser cancellation: %p", (failure, expected) => {
  expect(isBrowserCancellation(failure)).toBe(expected);
});

test("Chromium reports no terminal for a read its reloaded document took down", async () => {
  const heldResponses: ServerResponse[] = [];
  const server = createServer((request, response) => {
    const pathname = new URL(request.url!, "http://127.0.0.1").pathname;
    if (pathname === "/v1/held") {
      heldResponses.push(response);
      return;
    }
    if (pathname === "/v1/fast") {
      response.end("ok");
      return;
    }
    response.setHeader("Content-Type", "text/html");
    response.end("<!doctype html><title>Document ledger fixture</title>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Loopback fixture unavailable");
  const origin = `http://127.0.0.1:${address.port}`;
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch(
      process.env.OPENGENI_BROWSER_BIN ? { executablePath: process.env.OPENGENI_BROWSER_BIN } : {},
    );
    const page = await browser.newPage();
    const ledger = new DocumentRequestLedger();
    const terminals = new Map<Request, string>();
    const commits: boolean[] = [];
    let held: Request | undefined;
    let fast: Request | undefined;
    page.on("request", (request) => {
      ledger.request(
        request,
        request.isNavigationRequest() && request.frame() === page.mainFrame()
          ? request.url()
          : null,
      );
      const pathname = new URL(request.url()).pathname;
      if (pathname === "/v1/held") held = request;
      if (pathname === "/v1/fast") fast = request;
    });
    page.on("response", (response) => ledger.response(response.request()));
    page.on("requestfinished", (request) => terminals.set(request, "finished"));
    page.on("requestfailed", (request) => {
      ledger.failed(request);
      terminals.set(request, "failed");
    });
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) commits.push(ledger.mainFrameNavigated(frame.url()));
    });
    await page.goto(`${origin}/workspace`);
    await page.evaluate(() => history.pushState(null, "", "/workspace/sessions"));
    await page.evaluate(() => {
      void fetch("/v1/held").catch(() => undefined);
    });
    while (heldResponses.length === 0) await Bun.sleep(10);
    expect(ledger.replaced(held!)).toBe(false);
    await page.reload({ waitUntil: "domcontentloaded" });
    expect(commits).toEqual([true, false, true]);
    await page.evaluate(() => fetch("/v1/fast").then((response) => response.text()));
    expect(terminals.get(fast!)).toBe("finished");
    // The held read can no longer reach any document, and Chromium never says so.
    heldResponses[0]!.end("late fixture response");
    await page.evaluate(() => fetch("/v1/fast").then((response) => response.text()));
    expect(terminals.has(held!)).toBe(false);
    expect(ledger.replaced(held!)).toBe(true);
    expect(ledger.replaced(fast!)).toBe(false);
  } finally {
    for (const response of heldResponses) if (!response.writableEnded) response.end();
    try {
      await browser?.close();
    } finally {
      const closed = new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      server.closeAllConnections();
      await closed;
    }
  }
}, 30_000);

test("account axe scope diagnostics preserve failures and bound content-free evidence", async () => {
  const browser = await chromium.launch(
    process.env.OPENGENI_BROWSER_BIN ? { executablePath: process.env.OPENGENI_BROWSER_BIN } : {},
  );
  try {
    const page = await browser.newPage({
      viewport: { width: 320, height: 780 },
      hasTouch: true,
      isMobile: true,
    });
    await page.setContent(
      '<div data-slot="dropdown-menu-content" data-state="open"><button>synthetic-sensitive-account</button></div>',
    );
    const result = await withAccountMenuAxeDiagnostics(page, async () => "unchanged result");
    expect(result).toBe("unchanged result");

    let failure: unknown;
    try {
      await withAccountMenuAxeDiagnostics(page, async () => {
        await page.evaluate(() => {
          for (let index = 0; index < 40; index += 1) window.dispatchEvent(new Event("blur"));
          document.querySelector('[data-slot="dropdown-menu-content"]')!.remove();
        });
        return await new AxeBuilder({ page })
          .include('[data-slot="dropdown-menu-content"]')
          .analyze();
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    const error = failure as Error;
    expect(String(error.cause)).toContain("No elements found for include in page Context");
    expect(error.message).not.toContain("synthetic-sensitive-account");
    const evidence = JSON.parse(error.message.replace("account menu axe scope evidence: ", ""));
    expect(evidence.samples).toHaveLength(24);
    expect(evidence.droppedSamples).toBeGreaterThan(0);
    expect(evidence.samples[0].menuCount).toBe(1);
    expect(evidence.samples.at(-1).event).toBe("stop");
    expect(evidence.samples.at(-1).menuCount).toBe(0);
    expect(
      evidence.samples.every((sample: Record<string, unknown>) =>
        Object.keys(sample).every((key) =>
          [
            "event",
            "elapsedMs",
            "menuCount",
            "openMenuCount",
            "openDrawerCount",
            "documentFocused",
            "focusInsideMenu",
            "pathnameChanged",
          ].includes(key),
        ),
      ),
    ).toBe(true);

    const original = new Error("original scan failure");
    try {
      await withAccountMenuAxeDiagnostics(page, async () => {
        await page.goto("about:blank");
        throw original;
      });
      throw new Error("diagnostics swallowed a failure");
    } catch (navigationFailure) {
      expect((navigationFailure as Error).cause).toBe(original);
      expect((navigationFailure as Error).message).toContain('"observationUnavailable":true');
    }
  } finally {
    await browser.close();
  }
}, 30_000);

test.each(["firefox", "webkit"])(
  "the Chromium observer leaves %s routing untouched",
  async (name) => {
    let routingTouched = false;
    const page = {
      context: () => ({ browser: () => ({ browserType: () => ({ name: () => name }) }) }),
      route: async () => {
        routingTouched = true;
      },
      unroute: async () => {
        routingTouched = true;
      },
    } as unknown as Page;
    const stop = await observeChromiumNeutralSessionSetRequestAuthority(page, "http://127.0.0.1");
    await stop();
    expect(routingTouched).toBe(false);
  },
);

test("Chromium request authority survives missing response metadata and document replacement", async () => {
  const original = "a".repeat(43);
  const successor = "b".repeat(43);
  let heldResponse: ServerResponse | undefined;
  let resolveRequest!: (request: Request) => void;
  const observedRequest = new Promise<Request>((resolve) => {
    resolveRequest = resolve;
  });
  let resolveServerHash!: (value: string) => void;
  const serverHash = new Promise<string>((resolve) => {
    resolveServerHash = resolve;
  });
  const server = createServer((request, response) => {
    const pathname = new URL(request.url!, "http://127.0.0.1").pathname;
    if (pathname === "/seed" || pathname === "/replace") {
      response.setHeader(
        "Set-Cookie",
        `acceptance_authority=${pathname === "/seed" ? original : successor}; HttpOnly; Path=/; SameSite=Lax`,
      );
      response.end("ready");
    } else if (pathname === "/v1/auth/session-set") {
      heldResponse = response;
      resolveServerHash(hash(request.headers.cookie ?? ""));
      // Deliberately withhold all response headers until the old document is gone.
    } else {
      response.setHeader("Content-Type", "text/html");
      response.end("<!doctype html><title>Request authority fixture</title>");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Loopback fixture unavailable");
  const origin = `http://127.0.0.1:${address.port}`;
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch(
      process.env.OPENGENI_BROWSER_BIN ? { executablePath: process.env.OPENGENI_BROWSER_BIN } : {},
    );
    const context = await browser.newContext();
    const page = await context.newPage();
    const sibling = await context.newPage();
    let responseSeen = false;
    let capturedHash: Promise<string> | undefined;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname !== "/v1/auth/session-set") return;
      capturedHash = request.headerValue("cookie").then((cookie) => hash(cookie ?? ""));
      resolveRequest(request);
    });
    page.on("response", (response) => {
      if (new URL(response.url()).pathname === "/v1/auth/session-set") responseSeen = true;
    });
    const stop = await observeChromiumNeutralSessionSetRequestAuthority(page, origin);
    await page.goto(`${origin}/seed`);
    await page.goto(origin);
    await sibling.goto(origin);
    expect(await page.evaluate(() => document.cookie)).toBe("");
    await page.evaluate(() => {
      void fetch("/v1/auth/session-set", { credentials: "include" }).catch(() => undefined);
    });
    const request = await observedRequest;
    expect(request.method()).toBe("GET");
    expect(request.headers()["x-opengeni-actor-epoch"]).toBeUndefined();
    const expectedHash = hash(`acceptance_authority=${original}`);
    expect(hash(request.headers()["cookie"] ?? "")).toBe(expectedHash);
    expect(await serverHash).toBe(expectedHash);
    // Before response metadata exists, the same API used by observeBrowser must
    // already expose the exact request hash. No current-cookie fallback is valid.
    expect(await capturedHash).toBe(expectedHash);
    expect(responseSeen).toBe(false);
    await sibling.evaluate(() => fetch("/replace").then((response) => response.text()));
    expect(
      (await context.cookies(origin)).find(({ name }) => name === "acceptance_authority")?.value,
    ).toBe(successor);
    await page.reload({ waitUntil: "domcontentloaded" });
    expect(await capturedHash).toBe(expectedHash);
    expect(hash((await request.headerValue("cookie")) ?? "")).toBe(expectedHash);
    expect(responseSeen).toBe(false);
    await stop();
    await context.close();
  } finally {
    heldResponse?.end("late fixture response");
    try {
      await browser?.close();
    } finally {
      const closed = new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      server.closeAllConnections();
      await closed;
    }
  }
}, 30_000);
