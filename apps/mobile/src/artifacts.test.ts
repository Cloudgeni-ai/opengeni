import { expect, test } from "bun:test";
import { createOpenGeniText } from "@opengeni/react/messages";
import type { AccessContext, ArtifactCatalogItem } from "@opengeni/sdk";
import {
  ARTIFACT_KIND_FILTERS,
  artifactMenu,
  artifactWebUrl,
  deleteConfirmation,
  downloadFilename,
  downloadFormat,
  editedLabel,
  emptyListWords,
  fileOpensInline,
  isNativeFileViewReady,
  nativeViewPath,
  sitePreviewFileName,
  sitePreviewFilePrefix,
  viewerKeepsNavigation,
  viewerMode,
  viewerLinkDestination,
  viewerParamsForLink,
  viewerPath,
} from "./artifacts";

const t = createOpenGeniText();
const access = (permissions: string[]) =>
  ({
    workspaceGrants: [{ workspaceId: "work", permissions }],
  }) as unknown as AccessContext;

function item(overrides: Partial<ArtifactCatalogItem> = {}): ArtifactCatalogItem {
  return {
    id: "a1",
    kind: "presentation",
    title: "Demo-presentasjon",
    createdAt: "2026-11-01T08:00:00.000Z",
    updatedAt: "2026-11-17T06:00:00.000Z",
    status: "active",
    pinned: false,
    sourceSessionId: "s1",
    ...overrides,
  };
}

const ids = (menu: { id: string }[]) => menu.map((entry) => entry.id);

test("the type chips match the web library", () => {
  expect(ARTIFACT_KIND_FILTERS.map((each) => each.label)).toEqual([
    "All",
    "Apps",
    "Documents",
    "Presentations",
    "Spreadsheets",
    "Images",
  ]);
});

test("a presentation's menu: Open chat, Pin, Copy link, then Delete… for a publisher", () => {
  const menu = artifactMenu(item(), {
    accessContext: access(["artifacts:read", "artifacts:publish"]),
    workspaceId: "work",
    pinKnown: true,
  });
  // The server can't make a PPTX yet, so there is no Download that would fail.
  expect(ids(menu)).toEqual(["open-chat", "pin", "copy-link", "delete"]);
  expect(menu.at(-1)).toMatchObject({ title: "Delete…", destructive: true, section: "danger" });
});

test("a reader gets no Pin or Delete, and no Open chat back into the chat it came from", () => {
  const menu = artifactMenu(item({ pinned: true }), {
    accessContext: access(["artifacts:read"]),
    workspaceId: "work",
    fromSessionId: "s1",
    pinKnown: true,
  });
  expect(ids(menu)).toEqual(["copy-link"]);
});

test("a spreadsheet downloads only where the server exports; documents and presentations wait for an exporter", () => {
  const reader = { accessContext: access(["artifacts:read"]), workspaceId: "work", pinKnown: true };
  const sheet = item({ kind: "spreadsheet" });
  expect(ids(artifactMenu(sheet, reader))).toContain("download");
  expect(ids(artifactMenu(sheet, { ...reader, canExport: true }))).toContain("download");
  expect(ids(artifactMenu(sheet, { ...reader, canExport: false }))).not.toContain("download");
  for (const kind of ["document", "presentation"] as const)
    expect(ids(artifactMenu(item({ kind }), { ...reader, canExport: true }))).not.toContain(
      "download",
    );
  // A file is itself: no exporter is involved.
  expect(ids(artifactMenu(item({ kind: "file" }), { ...reader, canExport: false }))).toContain(
    "download",
  );
});

test("only passive files are drawn in place; markup opens outside", () => {
  expect(fileOpensInline("application/pdf")).toBe(true);
  expect(fileOpensInline("text/plain; charset=utf-8")).toBe(true);
  expect(fileOpensInline("image/png")).toBe(true);
  expect(fileOpensInline("video/mp4")).toBe(true);
  expect(fileOpensInline("text/html")).toBe(false);
  expect(fileOpensInline("image/svg+xml")).toBe(false);
  expect(fileOpensInline("application/xhtml+xml")).toBe(false);
  expect(fileOpensInline("application/zip")).toBe(false);
  expect(fileOpensInline(undefined)).toBe(false);
});

test("a Site can be duplicated and downloaded; Sites, images and files have no Delete", () => {
  const publisher = {
    accessContext: access(["artifacts:read", "artifacts:publish"]),
    workspaceId: "work",
    pinKnown: true,
  };
  expect(ids(artifactMenu(item({ kind: "site", versionId: "v1" }), publisher))).toEqual([
    "open-chat",
    "pin",
    "duplicate",
    "copy-link",
    "download",
  ]);
  expect(ids(artifactMenu(item({ kind: "image" }), publisher))).not.toContain("delete");
  // Pin state unknown (opened from a link the list never held): no Pin.
  expect(ids(artifactMenu(item({ kind: "file" }), { ...publisher, pinKnown: false }))).toEqual([
    "open-chat",
    "copy-link",
    "download",
  ]);
});

test("an archived artifact can't be pinned, duplicated or deleted again", () => {
  const menu = artifactMenu(item({ status: "archived" }), {
    accessContext: access(["workspace:admin"]),
    workspaceId: "work",
    pinKnown: true,
  });
  expect(ids(menu)).toEqual(["open-chat", "copy-link"]);
});

test("download is offered only in a format the server can make", () => {
  expect(downloadFormat({ kind: "site", versionId: "v1" })).toBe("html");
  expect(downloadFormat({ kind: "site" })).toBeNull();
  expect(downloadFormat({ kind: "image" })).toBe("original");
  expect(downloadFormat({ kind: "file" })).toBe("original");
  expect(downloadFormat({ kind: "document" })).toBeNull();
  expect(downloadFormat({ kind: "spreadsheet" })).toBe("xlsx");
  expect(downloadFormat({ kind: "presentation" })).toBeNull();
  expect(downloadFormat({ kind: "spreadsheet" }, false)).toBeNull();
  expect(downloadFormat({ kind: "image" }, false)).toBe("original");
});

test("Office download follows the formats the server reports", () => {
  expect(downloadFormat({ kind: "document", exportFormats: ["docx"] })).toBe("docx");
  expect(downloadFormat({ kind: "presentation", exportFormats: ["pptx"] })).toBe("pptx");
  expect(downloadFormat({ kind: "spreadsheet", exportFormats: ["xlsx"] })).toBe("xlsx");
  expect(downloadFormat({ kind: "spreadsheet", exportFormats: [] })).toBeNull();
  expect(downloadFormat({ kind: "document", exportFormats: [] })).toBeNull();
  expect(downloadFormat({ kind: "document", exportFormats: ["xlsx"] })).toBeNull();
  expect(downloadFormat({ kind: "document", exportFormats: ["docx"] }, false)).toBeNull();
});

test("a download's file name is the title, safe to save, with its extension once", () => {
  expect(downloadFilename("Q3 report", "docx")).toBe("Q3 report.docx");
  expect(downloadFilename("Q3 report.PPTX", "pptx")).toBe("Q3 report.PPTX");
  expect(downloadFilename("a/b:c*d", ".xlsx")).toBe("a b c d.xlsx");
  expect(downloadFilename(". name", "docx")).toBe("name.docx");
  expect(downloadFilename(". . foo", "html")).toBe("foo.html");
  expect(downloadFilename("/.hidden", "txt")).toBe("hidden.txt");
  expect(downloadFilename("...", "")).toBe("download");
  expect(downloadFilename("", "pptx")).toBe("download.pptx");
  expect(downloadFilename("x".repeat(200), "docx")).toBe(`${"x".repeat(80)}.docx`);
});

test("Delete asks with the web library's words", () => {
  expect(deleteConfirmation({ kind: "document", title: "Sales reporting" })).toEqual({
    title: "Delete Sales reporting?",
    message: "It's removed from Artifacts and can't be opened again.",
    confirm: "Delete document",
  });
});

test("each card says when it was last edited", () => {
  const now = new Date("2026-11-17T08:00:00.000Z");
  expect(editedLabel(t, "2026-11-17T07:59:50.000Z", now)).toBe("Edited just now");
  expect(editedLabel(t, "2026-11-17T06:00:00.000Z", now)).toBe("Edited 2h ago");
  expect(editedLabel(t, "2026-11-03T06:00:00.000Z", now)).toBe("Edited 3\u00a0Nov");
});

test("the empty list speaks to the filter and search", () => {
  expect(emptyListWords("all", "").title).toBe("No artifacts yet");
  expect(emptyListWords("presentation", "").title).toBe("No presentations yet");
  expect(emptyListWords("site", " metronor ").title).toBe("No apps match “metronor”");
});

test("chat links open the viewer; chats and sandbox files don't", () => {
  expect(
    viewerParamsForLink({ kind: "editable-artifact", artifactId: "e1", workspaceId: null }, "work"),
  ).toEqual({ id: "e1", kind: "document", workspaceId: "work" });
  expect(
    viewerParamsForLink({ kind: "site", artifactId: "s1", workspaceId: "other" }, "work"),
  ).toEqual({ id: "s1", kind: "site", workspaceId: "other" });
  expect(viewerParamsForLink({ kind: "file", fileId: "f1", workspaceId: null }, "work")).toEqual({
    id: "f1",
    kind: "file",
    workspaceId: "work",
  });
  expect(viewerParamsForLink({ kind: "session", sessionId: "x", workspaceId: null }, "w")).toBe(
    null,
  );
  expect(viewerParamsForLink({ kind: "sandbox-file", path: "/a", line: null }, "w")).toBeNull();
});

test("viewer addresses carry the kind, workspace, title and source chat", () => {
  expect(
    viewerPath({ id: "a 1", kind: "site", workspaceId: "work", title: "Sales", from: "s1" }),
  ).toBe("/artifact/a%201?kind=site&workspaceId=work&title=Sales&from=s1");
  expect(viewerPath({ id: "a", kind: "site", workspaceId: "work", page: "/releases" })).toBe(
    "/artifact/a?kind=site&workspaceId=work&page=%2Freleases",
  );
});

test("Sites and editors show in the web app's chromeless pages; images and files natively", () => {
  expect(nativeViewPath("work", { kind: "site", id: "s1" })).toBe(
    "/native-view/workspaces/work/sites/s1",
  );
  // A sidebar link opens an app at one of its pages.
  expect(nativeViewPath("work", { kind: "site", id: "s1" }, "/releases?tab=open")).toBe(
    "/native-view/workspaces/work/sites/s1?page=%2Freleases%3Ftab%3Dopen",
  );
  expect(nativeViewPath("work", { kind: "site", id: "s1" }, "/")).toBe(
    "/native-view/workspaces/work/sites/s1",
  );
  expect(nativeViewPath("work", { kind: "spreadsheet", id: "e1" })).toBe(
    "/native-view/workspaces/work/artifacts/editable/e1",
  );
  expect(nativeViewPath("work", { kind: "image", id: "i1" })).toBeNull();
  // An HTML file shows as its page, in the web app's sandboxed frame.
  expect(nativeViewPath("work", { kind: "file", id: "f1", contentType: "text/html" })).toBe(
    "/native-view/workspaces/work/artifacts/files/f1",
  );
  expect(
    nativeViewPath("work", {
      kind: "file",
      id: "f1",
      contentType: "application/octet-stream",
      filename: "deck.HTM",
    }),
  ).toBe("/native-view/workspaces/work/artifacts/files/f1");
  expect(nativeViewPath("work", { kind: "file", id: "f1", contentType: "application/pdf" })).toBe(
    null,
  );
  expect(
    nativeViewPath("work", {
      kind: "file",
      id: "f1",
      contentType: "text/plain",
      filename: "a.html",
    }),
  ).toBeNull();
  // Untyped means application/octet-stream, as on the web; parameters are allowed.
  expect(
    nativeViewPath("work", {
      kind: "file",
      id: "f1",
      contentType: "application/octet-stream; charset=binary",
      filename: "deck.html",
    }),
  ).toBe("/native-view/workspaces/work/artifacts/files/f1");
  expect(
    nativeViewPath("work", { kind: "file", id: "f1", contentType: "", filename: "a.html" }),
  ).toBeNull();
  expect(viewerMode("presentation")).toBe("editable");
  expect(viewerMode("image")).toBe("image");
});

test("the web file view's readiness message is recognised, nothing else is", () => {
  const base = "https://app.example";
  const page = "https://app.example/native-view/workspaces/w/artifacts/files/f";
  const ready = JSON.stringify({ type: "opengeni.native-file-view.ready" });
  expect(isNativeFileViewReady(base, { url: page, data: ready })).toBe(true);
  // A sandboxed page can reach the bridge on Android; it is another origin.
  expect(isNativeFileViewReady(base, { url: "null", data: ready })).toBe(false);
  expect(isNativeFileViewReady(base, { url: "https://frames.example/x", data: ready })).toBe(false);
  expect(
    isNativeFileViewReady(base, {
      url: page,
      data: JSON.stringify({ type: "opengeni.site.ready" }),
    }),
  ).toBe(false);
  expect(isNativeFileViewReady(base, { url: page, data: "null" })).toBe(false);
  expect(isNativeFileViewReady(base, { url: page, data: "not json" })).toBe(false);
});

test("the viewer's page stays on the deployment; other addresses open outside", () => {
  const base = "https://app.opengeni.ai";
  expect(viewerKeepsNavigation(base, { url: `${base}/native-view/x`, isTopFrame: true })).toBe(
    true,
  );
  expect(viewerKeepsNavigation(base, { url: "https://example.com", isTopFrame: true })).toBe(false);
  // A Site's own frame loads from its own origin.
  expect(viewerKeepsNavigation(base, { url: "https://site.example", isTopFrame: false })).toBe(
    true,
  );
});

test("a workspace page never loads inside the viewer", () => {
  const base = "https://app.opengeni.ai";
  const chat = `${base}/workspaces/w1/sessions/s1`;
  const top = (url: string) => viewerLinkDestination(base, { url, isTopFrame: true });
  // Chats and workspaces open on the app's own screens.
  expect(top(chat)).toEqual({ kind: "app" });
  expect(top(`${base}/workspaces/w1`)).toEqual({ kind: "app" });
  // Another Site or a file opens in a viewer, keeping the chat it came from.
  const site = "0b6c2f0e-6a4f-4f53-9d3e-2a9b1c7d8e10";
  expect(
    viewerLinkDestination(
      base,
      { url: `${base}/workspaces/w1/artifacts/${site}`, isTopFrame: true },
      "s0",
    ),
  ).toEqual({
    kind: "viewer",
    path: `/artifact/${site}?kind=site&workspaceId=w1&from=s0`,
  });
  expect(top(`${base}/workspaces/w1/artifacts/files/${site}`)).toEqual({
    kind: "viewer",
    path: `/artifact/${site}?kind=file&workspaceId=w1`,
  });
  // Any other workspace page opens on the web, never inside the viewer.
  expect(top(`${base}/workspaces/w1/settings`)).toEqual({ kind: "web" });
  // The viewer's own page, other app pages, other servers and the Site's frame stay as they were.
  for (const request of [
    { url: `${base}/native-view/workspaces/w1/sites/a1`, isTopFrame: true },
    { url: `${base}/device?user_code=x`, isTopFrame: true },
    { url: `${base}//evil.example/workspaces/w1/sessions/s1`, isTopFrame: true },
    { url: "https://other.example/workspaces/w1/sessions/s1", isTopFrame: true },
    { url: chat, isTopFrame: false },
    { url: "about:blank", isTopFrame: true },
  ])
    expect(viewerLinkDestination(base, request)).toBeNull();
});

test("Share and Copy link use the web address", () => {
  expect(artifactWebUrl("https://app.opengeni.ai/", "work", { kind: "site", id: "s1" })).toMatch(
    /^https:\/\/app\.opengeni\.ai\/workspaces\/work\/artifacts\/s1/u,
  );
});

test("a Site's cached preview is keyed by version and scheme, with a safe file name", () => {
  expect(sitePreviewFileName("work-1", "site", "ver_2", "dark")).toBe(
    "v2~work-1~site~ver_2~dark.jpg",
  );
  expect(sitePreviewFileName("../etc", "s/..", "a/b\\c.d", "light")).toBe(
    "v2~etc~s~abcd~light.jpg",
  );
  expect(sitePreviewFileName("w", "s", "v1", "light")).not.toBe(
    sitePreviewFileName("w", "s", "v2", "light"),
  );
  // Every version of one Site shares a start, so a new one replaces the old;
  // ids that contain the old separator can't make two Sites share one.
  expect(sitePreviewFilePrefix("a-b", "c")).not.toBe(sitePreviewFilePrefix("a", "b-c"));
  expect(sitePreviewFileName("w", "s", "v2", "dark")).toStartWith(sitePreviewFilePrefix("w", "s"));
});
