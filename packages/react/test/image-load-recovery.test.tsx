import { afterAll, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { RetainedArtifactReference } from "@opengeni/sdk";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

{
  GlobalRegistrator.register({ url: "https://app.example.test/" });
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
}

// Storage that is down until a test brings it back. Every probe the recovery
// makes goes through this stand-in for the browser's Image.
const server = { up: false, probes: [] as string[] };
class ProbeImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  referrerPolicy = "";
  crossOrigin: string | null = null;
  set src(value: string) {
    server.probes.push(value);
    setTimeout(() => (server.up ? this.onload?.() : this.onerror?.()), 0);
  }
}
(globalThis as unknown as { Image: unknown }).Image = ProbeImage;

const { ConnectionLogo } = await import("../src/connection-logo");
const { useRetainedImageObjectUrl } = await import("../src/timeline/retained-image");
const { IMAGE_RECOVERY_DELAYS_MS, isTransientImageLoadError } =
  await import("../src/lib/image-load-recovery");
afterAll(() => GlobalRegistrator.unregister());

let root: Root | null = null;
let host: HTMLElement;
beforeEach(async () => {
  if (root) await act(async () => root!.unmount());
  host = document.createElement("div");
  document.body.replaceChildren(host);
  root = createRoot(host);
  server.up = false;
  server.probes = [];
});

const settle = (ms = 20) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

async function render(node: React.ReactNode) {
  await act(async () => root!.render(node));
}

/** What the browser does when an `<img>` gets a 5xx: fire its error event. */
async function failImages() {
  for (const image of host.querySelectorAll("img")) {
    await act(async () => {
      image.dispatchEvent(new Event("error"));
    });
  }
}

const ICON = "https://app.example.test/v1/workspaces/w/artifacts/icon/content";

test("an icon that failed while storage was down shows again when the connection returns, without a reload", async () => {
  await render(<ConnectionLogo src={ICON} name="Build Bot" />);
  expect(host.querySelector("img")?.getAttribute("src")).toBe(ICON);
  await failImages();
  // The fallback, never a broken image.
  expect(host.querySelector("img")).toBeNull();
  expect(host.textContent).toBe("BB");

  // Still down: a returning connection tries, and the fallback stays.
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  await settle();
  expect(server.probes).toEqual([ICON]);
  expect(host.querySelector("img")).toBeNull();

  server.up = true;
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  await settle();
  expect(host.querySelector("img")?.getAttribute("src")).toBe(ICON);
});

test("a failed icon tries again by itself after a short pause, and once per address", async () => {
  await render(
    <>
      <ConnectionLogo src={ICON} name="Build Bot" />
      <ConnectionLogo src={ICON} name="Build Bot" />
    </>,
  );
  await failImages();
  expect(host.querySelectorAll("img")).toHaveLength(0);
  server.up = true;
  await settle(IMAGE_RECOVERY_DELAYS_MS[0]! + 200);
  // One probe for both places showing the same icon, and both show it again.
  expect(server.probes).toEqual([ICON]);
  expect(host.querySelectorAll("img")).toHaveLength(2);
}, 10_000);

test("a page coming back into view tries a failed icon at once", async () => {
  await render(<ConnectionLogo src={ICON} name="Build Bot" />);
  await failImages();
  server.up = true;
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await settle();
  expect(host.querySelector("img")?.getAttribute("src")).toBe(ICON);
});

test("a page-local image that fails is broken, not unreachable: nothing is probed", async () => {
  const local = "data:image/png;base64,AAAA";
  await render(<ConnectionLogo src={local} name="Build Bot" />);
  await failImages();
  server.up = true;
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  await settle();
  expect(server.probes).toEqual([]);
  expect(host.querySelector("img")).toBeNull();
});

const artifact = {
  artifactId: "artifact-1",
  kind: "file",
  contentType: "image/png",
  originalBytes: 4,
  sha256: "0".repeat(64),
  retainedAt: "2026-01-01T00:00:00.000Z",
  retention: { policy: "session", expiresAt: null },
  retrieval: { method: "GET", path: "/x", acceptRanges: false, maxRangeBytes: 0 },
} as unknown as RetainedArtifactReference;

function RetainedImage(props: { load: (artifact: RetainedArtifactReference) => Promise<unknown> }) {
  const state = useRetainedImageObjectUrl(
    artifact,
    props.load as Parameters<typeof useRetainedImageObjectUrl>[1],
  );
  return <span data-state={state.kind}>{state.kind === "ready" ? state.url : null}</span>;
}

test("an attachment whose download failed with a server error loads by itself once the server answers", async () => {
  let answer: "down" | "up" = "down";
  let calls = 0;
  const load = async () => {
    calls += 1;
    if (answer === "down") throw Object.assign(new Error("Bad Gateway"), { status: 502 });
    return { url: "https://storage.example.test/signed/image.png" };
  };
  await render(<RetainedImage load={load} />);
  await settle();
  const state = () => host.querySelector("span")?.getAttribute("data-state");
  expect(state()).toBe("error");
  // A retry that fails again keeps the error showing; no flash of "loading".
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  await settle();
  expect(calls).toBe(2);
  expect(state()).toBe("error");

  answer = "up";
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  await settle();
  expect(calls).toBe(3);
  expect(state()).toBe("ready");
  expect(host.textContent).toBe("https://storage.example.test/signed/image.png");
});

test("a refused download is not retried by itself", async () => {
  let calls = 0;
  const load = async () => {
    calls += 1;
    throw Object.assign(new Error("Forbidden"), { status: 403 });
  };
  await render(<RetainedImage load={load} />);
  await settle();
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  await settle();
  expect(calls).toBe(1);
  expect(host.querySelector("span")?.getAttribute("data-state")).toBe("error");
});

test("only unreachable servers count as worth retrying", () => {
  expect(isTransientImageLoadError(new TypeError("Failed to fetch"))).toBe(true);
  for (const status of [0, 408, 429, 500, 502, 503, 504]) {
    expect(isTransientImageLoadError({ status })).toBe(true);
  }
  for (const status of [400, 401, 403, 404, 410]) {
    expect(isTransientImageLoadError({ status })).toBe(false);
  }
});
