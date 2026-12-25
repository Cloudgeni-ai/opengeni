import { configurePageAppHost } from "../../lib/app-host";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type AnchorHTMLAttributes, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { OpenGeniApiError, type RetainedArtifactReference } from "@opengeni/sdk";
import { Markdown } from "../../../components/markdown";
import { ArtifactLinkBoundary } from "../session/artifact-link-boundary";

GlobalRegistrator.register({ url: "https://console.example" });
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
const id = "33333333-3333-4333-8333-333333333333";
const workspaceId = "11111111-1111-4111-8111-111111111111";
let artifact: RetainedArtifactReference;
let accessKeyVersion = 1;
const client = {
  getFile: mock(async () => ({ id, workspaceId, filename: "recording.mp4" })),
  getRetainedArtifact: mock(async () => artifact),
  createRetainedArtifactDownloadUrl: mock(
    async (_workspaceId: string, _artifact: RetainedArtifactReference) => ({
      url: "https://media.example/video.mp4",
      expiresAt: "2099-01-01T00:00:00Z",
    }),
  ),
  createVideoArtifactPlaybackSource: mock(async () => ({
    url: "https://media.example/generated.mp4",
  })),
  downloadRetainedArtifact: mock(
    async (
      _workspace: string,
      _artifact: RetainedArtifactReference,
      _options?: { signal?: AbortSignal },
    ): Promise<{ bytes: Uint8Array; artifact: RetainedArtifactReference }> => ({
      bytes: new Uint8Array([37, 80, 68, 70]),
      artifact,
    }),
  ),
};
let activeClient = client;
mock.module("../../app-context", () => ({
  useAppContext: () => ({ client: activeClient, accessKeyVersion }),
}));
configurePageAppHost({
  surfaces: {
    pdfPreview: ({ title }: { title: string }) => {
      if (title === "Broken PDF") throw new Error("PDF renderer failed");
      return <span>{title} rendered PDF</span>;
    },
  },
});
// Render router links as marked anchors so the fixture can tell them from raw
// `<a href>` full page loads.
mock.module("../../lib/navigation", () => ({
  Link: ({
    to,
    params,
    search: _search,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string> | undefined;
    search?: unknown | undefined;
    children?: ReactNode | undefined;
  } & AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a
      {...rest}
      data-router-link=""
      href={to.replace(/\$(\w+)/g, (_, key: string) => params?.[key] ?? "")}
    >
      {children}
    </a>
  ),
}));
const { InlineChatArtifact, RetainedFilePreview, retainedPreviewKind } =
  await import("./retained-file-preview");
// Keep syntax-highlighting infrastructure out of these lifecycle tests.
mock.module("../../../components/pierre-file", () => ({
  PierreFile: ({ contents }: { contents: string }) => <pre>{contents}</pre>,
}));
let root: Root;
let container: HTMLDivElement;

async function waitForPreview(assertion: () => void): Promise<void> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
    }
    // Commit the render before waiting: React.lazy module evaluation and the
    // authenticated byte read can settle after the original act scope exits.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}
beforeEach(() => {
  artifact = {
    available: true,
    artifactId: id,
    kind: "file",
    contentType: "video/mp4",
    originalBytes: 4,
    sha256: "a".repeat(64),
    retainedAt: "2026-09-01T00:00:00Z",
    retention: { policy: "workspace_file", expiresAt: null },
    retrieval: {
      method: "GET",
      path: `/v1/workspaces/${workspaceId}/artifacts/${id}/content`,
      acceptRanges: "bytes",
      maxRangeBytes: 1048576,
    },
  };
  accessKeyVersion = 1;
  activeClient = client;
  for (const fn of Object.values(client)) fn.mockClear();
  // Unconsumed one-shot reads from a failed lazy-render test must not leak into
  // later previews (especially the PDF Blob lifecycle assertion).
  client.downloadRetainedArtifact.mockReset().mockImplementation(async () => ({
    bytes: new Uint8Array([37, 80, 68, 70]),
    artifact,
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

test("text stays download-only outside the explicit workbench opt-in", async () => {
  artifact = { ...artifact, contentType: "text/x-patch" };
  await act(async () =>
    root.render(
      <RetainedFilePreview
        workspaceId={workspaceId}
        artifact={artifact}
        title="Patch"
        filename="fix.patch"
      />,
    ),
  );
  expect(container.textContent).toContain("Preview is not available");
  expect(client.downloadRetainedArtifact).not.toHaveBeenCalled();
  await act(async () =>
    root.render(<InlineChatArtifact workspaceId={workspaceId} artifactId={id} alt="Patch" />),
  );
  expect(container.textContent).not.toContain("Read-only source");
  expect(client.downloadRetainedArtifact).not.toHaveBeenCalled();
});

test("workbench text uses authenticated SDK bytes and keeps markup inert", async () => {
  artifact = { ...artifact, contentType: "application/xml" };
  client.downloadRetainedArtifact.mockResolvedValueOnce({
    artifact,
    bytes: new TextEncoder().encode("<script>alert(1)</script>"),
  });
  await act(async () => {
    root.render(
      <RetainedFilePreview
        workspaceId={workspaceId}
        artifact={artifact}
        title="XML"
        filename="file.xml"
        workbenchTextPreview
      />,
    );
  });
  await waitForPreview(() => expect(container.textContent).toContain("<script>alert(1)</script>"));
  expect(client.downloadRetainedArtifact).toHaveBeenCalledWith(workspaceId, artifact, {
    signal: expect.any(AbortSignal),
  });
  expect(container.querySelector("script")).toBeNull();
});

const DECK = "<!doctype html><h1>Entra SSO</h1><script>document.title='deck'</script>";

function expectSandboxedPage(frame: HTMLIFrameElement | null): HTMLIFrameElement {
  expect(frame).not.toBeNull();
  const flags = (frame!.getAttribute("sandbox") ?? "").split(/\s+/);
  // Scripts run, as in an app, but in an opaque origin that cannot navigate
  // the console: the same flags as every app frame.
  expect(flags).toContain("allow-scripts");
  expect(flags).not.toContain("allow-same-origin");
  expect(flags.some((flag) => flag.startsWith("allow-top-navigation"))).toBe(false);
  expect(frame!.getAttribute("referrerpolicy")).toBe("no-referrer");
  return frame!;
}

test("an HTML file opens as its page in the apps' sandboxed frame, its source one click away", async () => {
  artifact = { ...artifact, contentType: "text/html; charset=utf-8", originalBytes: DECK.length };
  client.downloadRetainedArtifact.mockImplementation(async () => ({
    artifact,
    bytes: new TextEncoder().encode(DECK),
  }));
  await act(async () => {
    root.render(
      <RetainedFilePreview
        workspaceId={workspaceId}
        artifact={artifact}
        title="entra-sso.html"
        filename="entra-sso.html"
        workbenchTextPreview
        fullSize
      />,
    );
  });
  await waitForPreview(() => expect(container.querySelector("iframe")).not.toBeNull());
  const frame = expectSandboxedPage(container.querySelector("iframe"));
  expect(frame.getAttribute("srcdoc")).toContain("<h1>Entra SSO</h1>");
  expect(frame.getAttribute("title")).toBe("entra-sso.html");
  // The page's markup never enters the console's own document.
  expect(container.querySelector("script,h1")).toBeNull();
  expect(container.textContent).not.toContain("Read-only source");
  expect(client.downloadRetainedArtifact).toHaveBeenCalledWith(workspaceId, artifact, {
    signal: expect.any(AbortSignal),
  });
  const button = (label: string) =>
    Array.from(container.querySelectorAll("button")).find((each) =>
      each.textContent?.includes(label),
    );
  await act(async () => button("View source")!.click());
  await waitForPreview(() => expect(container.textContent).toContain("<h1>Entra SSO</h1>"));
  expect(container.querySelector("script,h1")).toBeNull();
  // The page stays loaded under the source, so a deck keeps its slide.
  expect(container.querySelector("iframe")).toBe(frame);
  expect(frame.closest("[hidden]")).not.toBeNull();
  await act(async () => button("View page")!.click());
  expect(container.querySelector("iframe")).toBe(frame);
  expect(frame.closest("[hidden]")).toBeNull();
  expect(container.textContent).not.toContain("<h1>Entra SSO</h1>");
  // One read: switching views reuses the bytes.
  expect(client.downloadRetainedArtifact).toHaveBeenCalledTimes(1);
});

test("a page shows its name in full screen and its source even past the highlighting limits", async () => {
  // Over the highlighted view's 5,000 lines: the source still shows, plainly.
  const long = `${DECK}${"\n<p>line</p>".repeat(6000)}`;
  artifact = { ...artifact, contentType: "text/html", originalBytes: long.length };
  client.downloadRetainedArtifact.mockImplementation(async () => ({
    artifact,
    bytes: new TextEncoder().encode(long),
  }));
  await act(async () =>
    root.render(
      <RetainedFilePreview
        workspaceId={workspaceId}
        artifact={artifact}
        title="long-deck.html"
        filename="long-deck.html"
        fullSize
      />,
    ),
  );
  await waitForPreview(() => expect(container.querySelector("iframe")).not.toBeNull());
  const toolbar = () => container.querySelector("[data-artifact-toolbar]")!;
  // Inline, the toolbar does not repeat the page header's name.
  expect(toolbar().textContent).not.toContain("long-deck.html");
  const fullScreen = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Open page full screen"]',
  );
  expect(fullScreen).not.toBeNull();
  expect(container.querySelector('button[aria-label="Reload page"]')).not.toBeNull();
  await act(async () => fullScreen!.click());
  // Full screen names the file, so a page can't pass for the console.
  expect(toolbar().textContent).toContain("long-deck.html");
  const back = Array.from(container.querySelectorAll("button")).find((each) =>
    each.textContent?.includes("Back"),
  );
  await act(async () => back!.click());
  const source = Array.from(container.querySelectorAll("button")).find((each) =>
    each.textContent?.includes("View source"),
  );
  await act(async () => source!.click());
  await waitForPreview(() =>
    expect(container.querySelector('pre[aria-label="File contents"]')?.textContent).toContain(
      "<h1>Entra SSO</h1>",
    ),
  );
  expect(container.textContent).not.toContain("too large");
});

test("a page decodes with its declared charset", async () => {
  // "Ærlig" in ISO-8859-1: Æ is one byte, 0xC6, not valid UTF-8 on its own.
  const latin1 = new Uint8Array([0x3c, 0x68, 0x31, 0x3e, 0xc6, 0x72, 0x6c, 0x69, 0x67]);
  const { decodeHtmlPage } = await import("./retained-html-preview");
  expect(decodeHtmlPage(latin1, "text/html; charset=ISO-8859-1")).toBe("<h1>Ærlig");
  expect(decodeHtmlPage(latin1, 'text/html; charset="nonsense"')).toBe("<h1>\ufffdrlig");
  expect(decodeHtmlPage(new TextEncoder().encode("<p>å</p>"), "text/html")).toBe("<p>å</p>");
  const utf16 = new Uint8Array([0xff, 0xfe, 0x3c, 0x00, 0x70, 0x00, 0x3e, 0x00]);
  expect(decodeHtmlPage(utf16, "text/html; charset=utf-8")).toBe("<p>");
});

test("a page over the size limit is offered as a download without being read", async () => {
  artifact = { ...artifact, contentType: "text/html", originalBytes: 16 * 1024 * 1024 + 1 };
  await act(async () =>
    root.render(
      <RetainedFilePreview workspaceId={workspaceId} artifact={artifact} title="Huge" fullSize />,
    ),
  );
  await waitForPreview(() => expect(container.textContent).toContain("too large"));
  expect(container.querySelector("iframe")).toBeNull();
  expect(client.downloadRetainedArtifact).not.toHaveBeenCalled();
});

test("a failed page read retries, and leaving aborts the read", async () => {
  artifact = { ...artifact, contentType: "text/html", originalBytes: DECK.length };
  client.downloadRetainedArtifact.mockRejectedValueOnce(new Error("network"));
  client.downloadRetainedArtifact.mockImplementation(async () => ({
    artifact,
    bytes: new TextEncoder().encode(DECK),
  }));
  await act(async () =>
    root.render(
      <RetainedFilePreview workspaceId={workspaceId} artifact={artifact} title="Deck" fullSize />,
    ),
  );
  await waitForPreview(() => expect(container.textContent).toContain("Retry preview"));
  const retry = Array.from(container.querySelectorAll("button")).find((each) =>
    each.textContent?.includes("Retry preview"),
  );
  await act(async () => retry!.click());
  await waitForPreview(() => expect(container.querySelector("iframe")).not.toBeNull());
  expect(client.downloadRetainedArtifact).toHaveBeenCalledTimes(2);
  let signal: AbortSignal | undefined;
  client.downloadRetainedArtifact.mockImplementation(
    (
      _workspace: string,
      _artifact: RetainedArtifactReference,
      options?: { signal?: AbortSignal },
    ) => {
      signal = options?.signal;
      return new Promise(() => undefined);
    },
  );
  artifact = { ...artifact, sha256: "b".repeat(64) };
  await act(async () =>
    root.render(
      <RetainedFilePreview workspaceId={workspaceId} artifact={artifact} title="Deck" fullSize />,
    ),
  );
  await waitForPreview(() => expect(signal).toBeDefined());
  await act(async () => root.render(<></>));
  expect(signal!.aborted).toBe(true);
});

test("an HTML file embedded in chat renders its page inline", async () => {
  artifact = { ...artifact, contentType: "text/html", originalBytes: DECK.length };
  client.downloadRetainedArtifact.mockImplementation(async () => ({
    artifact,
    bytes: new TextEncoder().encode(DECK),
  }));
  await act(async () =>
    root.render(<InlineChatArtifact workspaceId={workspaceId} artifactId={id} alt="Deck" />),
  );
  const load = container.querySelector<HTMLButtonElement>("button");
  if (load && !container.querySelector("iframe")) await act(async () => load.click());
  await waitForPreview(() => expect(container.querySelector("iframe")).not.toBeNull());
  expectSandboxedPage(container.querySelector("iframe"));
  expect(container.querySelector("iframe")!.getAttribute("style")).toContain("height: 300px");
  expect(container.querySelector("a[data-router-link]")?.textContent).toContain("Open Deck");
  // Full screen names the saved file, not the chat's alt text.
  client.getFile.mockResolvedValueOnce({ id, workspaceId, filename: "entra-sso.html" });
  await act(async () => root.render(<></>));
  await act(async () =>
    root.render(<InlineChatArtifact workspaceId={workspaceId} artifactId={id} alt="Deck" />),
  );
  const reload = container.querySelector<HTMLButtonElement>("button");
  if (reload && !container.querySelector("iframe")) await act(async () => reload.click());
  await waitForPreview(() =>
    expect(container.querySelector('button[aria-label="Open page full screen"]')).not.toBeNull(),
  );
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('button[aria-label="Open page full screen"]')!
      .click(),
  );
  const toolbar = container.querySelector("[data-artifact-toolbar]")!;
  expect(toolbar.textContent).toContain("entra-sso.html");
  expect(toolbar.textContent).not.toContain("Deck");
});

test("on a console with a frame host, the page renders there, never in a srcdoc", async () => {
  const { configureContentHosting } = await import("../../../lib/content-hosting");
  configureContentHosting({ htmlFrameHost: "https://og.sites.example" });
  try {
    artifact = { ...artifact, contentType: "text/html", originalBytes: DECK.length };
    client.downloadRetainedArtifact.mockImplementation(async () => ({
      artifact,
      bytes: new TextEncoder().encode(DECK),
    }));
    await act(async () =>
      root.render(
        <RetainedFilePreview
          workspaceId={workspaceId}
          artifact={artifact}
          title="Deck"
          filename="deck.html"
          fullSize
        />,
      ),
    );
    await waitForPreview(() => expect(container.querySelector("iframe")).not.toBeNull());
    const frame = expectSandboxedPage(container.querySelector("iframe"));
    expect(frame.getAttribute("srcdoc")).toBeNull();
    expect(frame.getAttribute("src")).toBe(
      "https://og.sites.example/_og/html-frame?parent=https%3A%2F%2Fconsole.example",
    );
  } finally {
    configureContentHosting({});
  }
});

test("only saved files render as pages; other HTML results stay download-only", async () => {
  artifact = { ...artifact, kind: "tool_result", contentType: "text/html" };
  await act(async () =>
    root.render(
      <RetainedFilePreview workspaceId={workspaceId} artifact={artifact} title="Result" />,
    ),
  );
  expect(container.querySelector("iframe")).toBeNull();
  expect(container.textContent).toContain("Download it");
  expect(client.downloadRetainedArtifact).not.toHaveBeenCalled();
});

test("oversized workbench text is rejected before downloading", async () => {
  artifact = { ...artifact, contentType: "text/plain", originalBytes: 262145 };
  await act(async () =>
    root.render(
      <RetainedFilePreview
        workspaceId={workspaceId}
        artifact={artifact}
        title="Large"
        workbenchTextPreview
      />,
    ),
  );
  await waitForPreview(() => expect(container.textContent).toContain("256 KiB"));
  expect(client.downloadRetainedArtifact).not.toHaveBeenCalled();
});

test("workbench retry recovers and receipt changes abort stale text", async () => {
  artifact = { ...artifact, contentType: "text/plain" };
  client.downloadRetainedArtifact.mockRejectedValueOnce(new Error("checksum mismatch"));
  const render = () => (
    <RetainedFilePreview
      workspaceId={workspaceId}
      artifact={artifact}
      title="Text"
      workbenchTextPreview
    />
  );
  await act(async () => root.render(render()));
  await waitForPreview(() =>
    expect(container.textContent).toContain("Preview could not be loaded"),
  );
  client.downloadRetainedArtifact.mockResolvedValueOnce({
    artifact,
    bytes: new TextEncoder().encode("Verified retry"),
  });
  await act(async () => (container.querySelector("button") as HTMLButtonElement).click());
  await waitForPreview(() => expect(container.textContent).toContain("Verified retry"));
  let resolveOld!: (value: {
    artifact: RetainedArtifactReference;
    bytes: Uint8Array<ArrayBuffer>;
  }) => void;
  client.downloadRetainedArtifact.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveOld = resolve;
      }),
  );
  artifact = { ...artifact, sha256: "b".repeat(64) };
  await act(async () => root.render(render()));
  const oldSignal = (
    client.downloadRetainedArtifact.mock.calls.at(-1) as unknown as [
      string,
      RetainedArtifactReference,
      { signal: AbortSignal },
    ]
  )[2].signal;
  client.downloadRetainedArtifact.mockResolvedValueOnce({
    artifact,
    bytes: new TextEncoder().encode("New identity"),
  });
  accessKeyVersion++;
  await act(async () => root.render(render()));
  expect(oldSignal.aborted).toBe(true);
  await act(async () => resolveOld({ artifact, bytes: new TextEncoder().encode("STALE SECRET") }));
  await waitForPreview(() => expect(container.textContent).toContain("New identity"));
  expect(container.textContent).not.toContain("STALE SECRET");
});

test("workbench hides stale content on client and workspace replacement", async () => {
  artifact = { ...artifact, contentType: "text/plain" };
  client.downloadRetainedArtifact.mockResolvedValueOnce({
    artifact,
    bytes: new TextEncoder().encode("Old client source"),
  });
  const render = (scope = workspaceId) => (
    <RetainedFilePreview
      workspaceId={scope}
      artifact={artifact}
      title="Text"
      workbenchTextPreview
    />
  );
  await act(async () => root.render(render()));
  await waitForPreview(() => expect(container.textContent).toContain("Old client source"));
  let resolveNew!: (value: {
    artifact: RetainedArtifactReference;
    bytes: Uint8Array<ArrayBuffer>;
  }) => void;
  activeClient = {
    ...client,
    downloadRetainedArtifact: mock(
      () =>
        new Promise((resolve) => {
          resolveNew = resolve;
        }),
    ),
  };
  await act(async () => root.render(render()));
  expect(container.textContent).toContain("Loading preview");
  expect(container.textContent).not.toContain("Old client source");
  await act(async () =>
    resolveNew({ artifact, bytes: new TextEncoder().encode("New client source") }),
  );
  await waitForPreview(() => expect(container.textContent).toContain("New client source"));
  await act(async () => root.render(render("44444444-4444-4444-8444-444444444444")));
  expect(container.textContent).not.toContain("New client source");
  expect(container.textContent).toContain("Loading preview");
  const signal = (
    activeClient.downloadRetainedArtifact.mock.calls.at(-1) as unknown as [
      string,
      RetainedArtifactReference,
      { signal: AbortSignal },
    ]
  )[2].signal;
  await act(async () => root.unmount());
  expect(signal.aborted).toBe(true);
});
afterAll(() => GlobalRegistrator.unregister());

test("legacy media uses the saved filename without changing the download receipt", async () => {
  artifact = { ...artifact, contentType: "application/octet-stream" };
  await act(async () =>
    root.render(
      <RetainedFilePreview
        workspaceId={workspaceId}
        artifact={artifact}
        title="Finished video"
        filename="opengeni-embedded-agent.MP4"
      />,
    ),
  );
  expect(container.querySelector("video")?.getAttribute("src")).toBe(
    "https://media.example/video.mp4",
  );
  expect(client.createRetainedArtifactDownloadUrl.mock.calls[0]?.[1]).toBe(artifact);
  expect(artifact.contentType).toBe("application/octet-stream");
  expect(client.downloadRetainedArtifact).not.toHaveBeenCalled();
});

test("filename fallback stays limited to generic media and pages, never explicit types", () => {
  expect(retainedPreviewKind("application/octet-stream", "full-recording.mp4")).toBe("video");
  expect(retainedPreviewKind("application/octet-stream", "recording.wav")).toBe("audio");
  expect(retainedPreviewKind("application/octet-stream", "page.HTML")).toBe("html");
  expect(retainedPreviewKind("application/octet-stream; x=1", "page.htm")).toBe("html");
  for (const filename of ["source.zip", "drawing.svg", "movie.mp4.exe", "page.html.exe"]) {
    expect(retainedPreviewKind("application/octet-stream", filename)).toBeNull();
  }
  expect(retainedPreviewKind("application/octet-stream")).toBeNull();
  expect(retainedPreviewKind("text/html", "movie.mp4")).toBe("html");
  expect(retainedPreviewKind("Text/HTML; charset=utf-8")).toBe("html");
  expect(retainedPreviewKind("image/svg+xml")).not.toBe("html");
  expect(retainedPreviewKind("text/plain", "page.html")).toBeNull();
});

test("equivalent receipts preserve playback while authorization changes refresh the source", async () => {
  await act(async () =>
    root.render(
      <RetainedFilePreview workspaceId={workspaceId} artifact={artifact} title="Video" />,
    ),
  );
  const video = container.querySelector("video");
  await act(async () =>
    root.render(
      <RetainedFilePreview workspaceId={workspaceId} artifact={{ ...artifact }} title="Renamed" />,
    ),
  );
  expect(container.querySelector("video")).toBe(video);
  expect(client.createRetainedArtifactDownloadUrl).toHaveBeenCalledTimes(1);
  accessKeyVersion++;
  await act(async () =>
    root.render(
      <RetainedFilePreview workspaceId={workspaceId} artifact={{ ...artifact }} title="Video" />,
    ),
  );
  expect(client.createRetainedArtifactDownloadUrl).toHaveBeenCalledTimes(2);
  expect(container.querySelector("video")).not.toBe(video);
  artifact = { ...artifact, sha256: "b".repeat(64) };
  await act(async () =>
    root.render(
      <RetainedFilePreview workspaceId={workspaceId} artifact={artifact} title="Video" />,
    ),
  );
  expect(client.createRetainedArtifactDownloadUrl).toHaveBeenCalledTimes(3);
});

test("PDF renderer failures stay inside the preview", async () => {
  artifact = { ...artifact, contentType: "application/pdf" };
  await act(async () =>
    root.render(
      <div>
        <span>Conversation remains</span>
        <RetainedFilePreview workspaceId={workspaceId} artifact={artifact} title="Broken PDF" />
      </div>,
    ),
  );
  expect(container.textContent).toContain("Conversation remains");
  await waitForPreview(() => expect(container.textContent).toContain("PDF preview unavailable"));
});

test("published link opens sidebar and embed renders playable video with stable chat space", async () => {
  const open = mock(() => true);
  await act(async () =>
    root.render(
      <ArtifactLinkBoundary workspaceId={workspaceId} onOpen={open}>
        <Markdown
          artifactHref={(value) => `/workspaces/${workspaceId}/artifacts/files/${value}`}
          renderImage={() => (
            <InlineChatArtifact workspaceId={workspaceId} artifactId={id} alt="Review cut" />
          )}
        >{`[Watch](artifact:${id})\n\n![Review cut](artifact:${id})`}</Markdown>
      </ArtifactLinkBoundary>,
    ),
  );
  await act(async () => container.querySelector("button")?.click());
  await act(async () =>
    container
      .querySelector("a")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })),
  );
  expect(client.getFile).not.toHaveBeenCalled();
  expect(open).toHaveBeenCalledWith({ id, editable: false, kind: "file" });
  expect(container.querySelector("video")?.getAttribute("src")).toBe(
    "https://media.example/video.mp4",
  );
  expect(container.querySelector("video")?.hasAttribute("controls")).toBe(true);
  expect(container.querySelector("video")?.hasAttribute("autoplay")).toBe(false);
  expect(container.querySelector(".h-\\[400px\\]")).not.toBeNull();
  expect(client.downloadRetainedArtifact).not.toHaveBeenCalled();
});

test("audio and generated video use authorized sources; unknown formats never fetch bytes", async () => {
  artifact = { ...artifact, contentType: "audio/mpeg" };
  await act(async () =>
    root.render(
      <RetainedFilePreview workspaceId={workspaceId} artifact={artifact} title="Audio" />,
    ),
  );
  expect(container.querySelector("audio")).not.toBeNull();
  artifact = { ...artifact, kind: "generated_video", contentType: "video/mp4" };
  await act(async () =>
    root.render(
      <RetainedFilePreview workspaceId={workspaceId} artifact={artifact} title="Video" />,
    ),
  );
  expect(client.createVideoArtifactPlaybackSource).toHaveBeenCalled();
  artifact = { ...artifact, kind: "file", contentType: "application/zip" };
  await act(async () =>
    root.render(<RetainedFilePreview workspaceId={workspaceId} artifact={artifact} title="Zip" />),
  );
  expect(container.querySelector("iframe,object,video,audio")).toBeNull();
  expect(container.textContent).toContain("Download it");
});

test("media failure offers retry and refreshes authorization", async () => {
  await act(async () =>
    root.render(
      <RetainedFilePreview workspaceId={workspaceId} artifact={artifact} title="Video" />,
    ),
  );
  await act(async () => container.querySelector("video")!.dispatchEvent(new Event("error")));
  expect(container.textContent).toContain("Retry preview");
  await act(async () => container.querySelector("button")!.click());
  expect(client.createRetainedArtifactDownloadUrl).toHaveBeenCalledTimes(2);
  accessKeyVersion++;
  await act(async () =>
    root.render(
      <RetainedFilePreview workspaceId={workspaceId} artifact={artifact} title="Video" />,
    ),
  );
  expect(client.createRetainedArtifactDownloadUrl).toHaveBeenCalledTimes(3);
});

test("PDF bytes use a typed disposable Blob and revoke it when the preview closes", async () => {
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const create = mock((_blob: Blob) => "blob:test-pdf");
  const revoke = mock((_url: string) => {});
  URL.createObjectURL = create;
  URL.revokeObjectURL = revoke;
  try {
    artifact = { ...artifact, contentType: "application/pdf" };
    await act(async () =>
      root.render(
        <RetainedFilePreview workspaceId={workspaceId} artifact={artifact} title="Report" />,
      ),
    );
    expect(client.downloadRetainedArtifact).toHaveBeenCalledTimes(1);
    await waitForPreview(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]![0].type).toBe("application/pdf");
    await act(async () => root.render(null));
    expect(revoke).toHaveBeenCalledWith("blob:test-pdf");
  } finally {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

test("unavailable artifact retains an actionable link without requesting media", async () => {
  client.getRetainedArtifact.mockRejectedValueOnce(new Error("Access denied"));
  await act(async () =>
    root.render(
      <InlineChatArtifact workspaceId={workspaceId} artifactId={id} alt="Missing file" />,
    ),
  );
  await act(async () => container.querySelector("button")?.click());
  expect(container.textContent).toContain("Artifact unavailable");
  const link = container.querySelector("a");
  expect(link?.getAttribute("href")).toBe(`/workspaces/${workspaceId}/artifacts/files/${id}`);
  // A router link, not a raw anchor that reloads the whole app.
  expect(link?.hasAttribute("data-router-link")).toBe(true);
  expect(client.createRetainedArtifactDownloadUrl).not.toHaveBeenCalled();
});

test("a chat that links to a deleted file says so, with no link or retry", async () => {
  client.getRetainedArtifact.mockRejectedValueOnce(
    new OpenGeniApiError(
      404,
      JSON.stringify({ artifactId: id, available: false, reason: "deleted" }),
      { mutation: false },
    ),
  );
  await act(async () =>
    root.render(<InlineChatArtifact workspaceId={workspaceId} artifactId={id} alt="Report" />),
  );
  await act(async () => container.querySelector("button")?.click());
  expect(container.querySelector("[role=status]")?.textContent).toBe(
    "This file was deleted. It can't be opened anymore.",
  );
  expect(container.textContent).not.toContain("Artifact unavailable");
  expect(container.querySelector("a,button")).toBeNull();
  // The preview's frame shrinks to this one line.
  expect(
    container.querySelector(".has-\\[\\[data-og-settled\\]\\]\\:h-auto [data-og-settled]"),
  ).not.toBeNull();
  expect(client.createRetainedArtifactDownloadUrl).not.toHaveBeenCalled();
});

for (const [filename, element] of [
  ["recording.mp4", "video"],
  ["recording.wav", "audio"],
]) {
  test(`inline legacy ${element} uses authorized filename and unchanged receipt`, async () => {
    artifact = { ...artifact, contentType: "application/octet-stream" };
    client.getFile.mockResolvedValueOnce({ id, workspaceId, filename: filename! });
    await act(async () =>
      root.render(<InlineChatArtifact workspaceId={workspaceId} artifactId={id} alt="Showcase" />),
    );
    await act(async () => container.querySelector("button")?.click());
    expect(client.getFile).toHaveBeenCalledWith(workspaceId, id);
    expect(container.querySelector(element!)).not.toBeNull();
    expect(client.createRetainedArtifactDownloadUrl.mock.calls[0]?.[1]).toBe(artifact);
    expect(artifact.contentType).toBe("application/octet-stream");
    expect(client.downloadRetainedArtifact).not.toHaveBeenCalled();
  });
}

for (const kind of ["wrong workspace", "wrong id", "unavailable", "non-media"]) {
  test(`inline filename fallback rejects ${kind} even with a video alt label`, async () => {
    artifact = { ...artifact, contentType: "application/octet-stream" };
    if (kind === "unavailable") client.getFile.mockRejectedValueOnce(new Error("Denied"));
    else
      client.getFile.mockResolvedValueOnce({
        id: kind === "wrong id" ? workspaceId : id,
        workspaceId: kind === "wrong workspace" ? id : workspaceId,
        filename: kind === "non-media" ? "source.zip" : "recording.mp4",
      });
    await act(async () =>
      root.render(
        <InlineChatArtifact workspaceId={workspaceId} artifactId={id} alt="recording.mp4" />,
      ),
    );
    await act(async () => container.querySelector("button")?.click());
    expect(container.querySelector("video,audio")).toBeNull();
    expect(container.textContent).toContain("Preview is not available");
    expect(client.createRetainedArtifactDownloadUrl).not.toHaveBeenCalled();
  });
}

test("chat images open by click without an Artifacts link; other files keep it", async () => {
  artifact = { ...artifact, contentType: "image/png" };
  await act(async () =>
    root.render(<InlineChatArtifact workspaceId={workspaceId} artifactId={id} alt="Screen" />),
  );
  await act(async () => container.querySelector("button")?.click());
  await waitForPreview(() => expect(client.getRetainedArtifact).toHaveBeenCalled());
  await waitForPreview(() => expect(container.textContent).not.toContain("Loading artifact"));
  expect(container.textContent).not.toContain("in Artifacts");

  artifact = { ...artifact, contentType: "video/mp4" };
  await act(async () => root.render(null));
  await act(async () =>
    root.render(<InlineChatArtifact workspaceId={workspaceId} artifactId={id} alt="Demo" />),
  );
  await act(async () => container.querySelector("button")?.click());
  await waitForPreview(() => expect(container.textContent).toContain("Open Demo in Artifacts"));
});

test("the phone's file view fills its window with the page, says it is there, and retries", async () => {
  const { RetainedFileView, NATIVE_FILE_VIEW_READY } =
    await import("../../routes/retained-artifact");
  const posted: string[] = [];
  (window as { ReactNativeWebView?: unknown }).ReactNativeWebView = {
    postMessage: (message: string) => posted.push(message),
  };
  try {
    artifact = { ...artifact, contentType: "text/html", originalBytes: DECK.length };
    client.downloadRetainedArtifact.mockImplementation(async () => ({
      artifact,
      bytes: new TextEncoder().encode(DECK),
    }));
    client.getRetainedArtifact.mockRejectedValueOnce(new Error("offline"));
    // Another workspace's file record never names this one.
    client.getFile.mockImplementation(async () => ({
      id,
      workspaceId: "99999999-9999-4999-8999-999999999999",
      filename: "spoofed.html",
    }));
    await act(async () =>
      root.render(<RetainedFileView workspaceId={workspaceId} artifactId={id} />),
    );
    expect(posted.map((message) => JSON.parse(message).type)).toEqual([NATIVE_FILE_VIEW_READY]);
    await waitForPreview(() => expect(container.textContent).toContain("couldn't load"));
    const retry = Array.from(container.querySelectorAll("button")).find((each) =>
      each.textContent?.includes("Retry"),
    );
    await act(async () => retry!.click());
    await waitForPreview(() => expect(container.querySelector("iframe")).not.toBeNull());
    const frame = expectSandboxedPage(container.querySelector("iframe"));
    expect(frame.getAttribute("title")).toBe("File");
    // It fills the window: no fixed height, and no Full screen inside a full window.
    expect(frame.getAttribute("style") ?? "").not.toContain("height");
    expect(container.querySelector('button[aria-label="Open page full screen"]')).toBeNull();
    expect(container.querySelector("dialog")?.className).toContain("h-full");
  } finally {
    delete (window as { ReactNativeWebView?: unknown }).ReactNativeWebView;
    client.getFile.mockImplementation(async () => ({
      id,
      workspaceId,
      filename: "recording.mp4",
    }));
  }
});
