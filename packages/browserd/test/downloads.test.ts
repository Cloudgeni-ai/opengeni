import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmod, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import * as fsPromises from "node:fs/promises";
import { join } from "node:path";
import { BrowserDownloadStore, type uploadBrowserDownload } from "../src";

const browserSessionId = "11111111-1111-4111-8111-111111111111";
const controllerGeneration = "controller-1";
const firstDownloadId = "22222222-2222-4222-8222-222222222222";
const secondDownloadId = "33333333-3333-4333-8333-333333333333";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => await rm(root, { recursive: true, force: true })),
  );
});

describe("BrowserDownloadStore", () => {
  test("a failed background export can be retried with renewed authority", async () => {
    const { store } = await fixture();
    await store.begin({ guid: "retry", targetId: null, suggestedFilename: "large.bin" });
    await writeFile(join(store.filesDirectory, "retry"), "bytes");
    await store.progress({ guid: "retry", state: "completed", receivedBytes: 5, totalBytes: 5 });
    const request = {
      operationId: "44444444-4444-4444-8444-444444444444",
      downloadId: firstDownloadId,
      upload: {
        url: "https://storage.test/file?signature=old",
        requiredHeaders: {},
        expiresAt: "2030-01-01T00:00:00.000Z",
      },
    };
    const failed = Promise.withResolvers<void>();
    const uploading = Promise.withResolvers<void>();
    const upload = async () => {
      uploading.resolve();
      await failed.promise;
    };
    try {
      expect(await store.upload(request, upload, 10)).toBeNull();
      await expect(
        store.upload({ ...request, downloadId: secondDownloadId }, upload, 10),
      ).rejects.toThrow();
      await expect(
        store.upload(
          { ...request, upload: { ...request.upload, url: "https://storage.test/other" } },
          upload,
          10,
        ),
      ).rejects.toThrow();
      const joined = store.export(request, upload);
      // Fail the transfer only once the export is in it: rejecting earlier
      // leaves the failure unhandled until the export reaches the upload,
      // which a loaded runner reports as an error of its own.
      await uploading.promise;
      failed.reject(new Error("synthetic upload failure"));
      await expect(joined).rejects.toThrow("synthetic upload failure");
      let retries = 0;
      request.upload.url = "https://storage.test/file?signature=new";
      const receipt = await store.upload(
        request,
        async (_path, authority) => {
          retries++;
          expect("url" in authority && authority.url).toBe(request.upload.url);
        },
        1_000,
      );
      expect(receipt).toMatchObject({
        operationId: request.operationId,
        downloadId: firstDownloadId,
        sizeBytes: 5,
      });
      expect(retries).toBe(1);
    } finally {
      failed.resolve();
      await store.close();
    }
  });

  test("settles one GUID-named file with exact integrity and no local path projection", async () => {
    const { store } = await fixture();
    const started = await store.begin({
      guid: "download-guid-1",
      targetId: "target-1",
      suggestedFilename: "report.txt",
    });
    expect(started).toMatchObject({
      id: firstDownloadId,
      status: "in_progress",
      filename: "report.txt",
      receivedBytes: 0,
    });
    await writeFile(join(store.filesDirectory, "download-guid-1"), "verified bytes");
    await expect(
      store.progress({
        guid: "download-guid-1",
        state: "completed",
        receivedBytes: 14,
        totalBytes: 14,
      }),
    ).resolves.toEqual({ cancelReason: null });

    const completed = (await store.list())[0]!;
    expect(completed).toMatchObject({
      status: "completed",
      receivedBytes: 14,
      totalBytes: 14,
      sha256: "186287b2d987891f027b4bc8baaf621a3e5a4a73ec78e04b0f65dc309b1ccc03",
    });
    expect(JSON.stringify(completed)).not.toContain(store.rootDirectory);
    expect(JSON.stringify(completed)).not.toContain("https://");
    expect(await readFile((await store.completedFile(completed.id)).path, "utf8")).toBe(
      "verified bytes",
    );
    await store.close();
  });

  test("follows the file Chromium names and keeps it across a restart", async () => {
    const rootDirectory = await newRoot();
    const open = async () =>
      await BrowserDownloadStore.open({
        rootDirectory,
        browserSessionId,
        controllerGeneration,
        createId: () => firstDownloadId,
      });
    const store = await open();
    await store.begin({ guid: "named-guid", targetId: null, suggestedFilename: "report.pdf" });
    // Chromium saved it under a name of its own choosing, beside an earlier
    // file with the same suggested name.
    const path = join(store.filesDirectory, "report (1).pdf");
    await writeFile(path, "%PDF bytes");
    await store.progress({
      guid: "named-guid",
      state: "completed",
      receivedBytes: 10,
      totalBytes: 10,
      filePath: path,
    });
    expect(await readFile((await store.completedFile(firstDownloadId)).path, "utf8")).toBe(
      "%PDF bytes",
    );
    expect((await store.get(firstDownloadId))?.filename).toBe("report.pdf");
    await store.close();
    // An orphan Chromium left behind is swept; the named file is retained.
    await writeFile(join(rootDirectory, "files", "stray.pdf.crdownload"), "partial");
    const reopened = await open();
    expect(await readFile((await reopened.completedFile(firstDownloadId)).path, "utf8")).toBe(
      "%PDF bytes",
    );
    await expect(readFile(join(reopened.filesDirectory, "stray.pdf.crdownload"))).rejects.toThrow();
    await reopened.close();
  });

  test("copies a file the person's own browser saved and never touches it", async () => {
    const { store } = await fixture();
    const personFolder = await newRoot();
    const personFile = join(personFolder, "report (2).pdf");
    await writeFile(personFile, "%PDF person");
    await chmod(personFile, 0o644);
    await store.begin({ guid: "person-guid", targetId: "7", suggestedFilename: "report.pdf" });
    await store.progress({
      guid: "person-guid",
      state: "completed",
      receivedBytes: 11,
      totalBytes: 11,
      personFilePath: personFile,
    });
    const completed = (await store.get(firstDownloadId))!;
    expect(completed).toMatchObject({ status: "completed", receivedBytes: 11, failureCode: null });
    expect(JSON.stringify(completed)).not.toContain(personFolder);
    expect(await readFile((await store.completedFile(firstDownloadId)).path, "utf8")).toBe(
      "%PDF person",
    );
    // Their file stays where Chrome saved it, unchanged.
    expect(await readFile(personFile, "utf8")).toBe("%PDF person");
    expect((await fsPromises.stat(personFile)).mode & 0o777).toBe(0o644);
    await store.close();
    expect(await readFile(personFile, "utf8")).toBe("%PDF person");
  });

  test("fails a person's download whose file is unknown or not its bytes", async () => {
    const { store } = await fixture();
    const personFolder = await newRoot();
    const personFile = join(personFolder, "other.txt");
    await writeFile(personFile, "not these bytes");
    await store.begin({ guid: "unknown-guid", targetId: "7", suggestedFilename: "a.txt" });
    await store.progress({
      guid: "unknown-guid",
      state: "completed",
      receivedBytes: 4,
      totalBytes: 4,
      personFilePath: null,
    });
    await store.begin({ guid: "mismatch-guid", targetId: "7", suggestedFilename: "b.txt" });
    await store.progress({
      guid: "mismatch-guid",
      state: "completed",
      receivedBytes: 4,
      totalBytes: 4,
      personFilePath: personFile,
    });
    expect(await store.get(firstDownloadId)).toMatchObject({
      status: "failed",
      failureCode: "download_location_unavailable",
    });
    expect(await store.get(secondDownloadId)).toMatchObject({
      status: "failed",
      failureCode: "download_integrity_failed",
    });
    expect(await readFile(personFile, "utf8")).toBe("not these bytes");
    await store.close();
  });

  test("keeps each download's bytes when a later one replaces its name", async () => {
    const rootDirectory = await newRoot();
    let next = 0;
    const ids = [firstDownloadId, secondDownloadId];
    const open = async () =>
      await BrowserDownloadStore.open({
        rootDirectory,
        browserSessionId,
        controllerGeneration,
        createId: () => ids[next++]!,
      });
    const store = await open();
    const path = join(store.filesDirectory, "report.pdf");
    const save = async (guid: string, bytes: string) => {
      await store.begin({ guid, targetId: null, suggestedFilename: "report.pdf" });
      // Chromium writes a partial file and renames it over the final name.
      await rename(await partial(store, guid, bytes), path);
      await store.progress({
        guid,
        state: "completed",
        receivedBytes: bytes.length,
        totalBytes: bytes.length,
        filePath: path,
      });
    };
    await save("first-guid", "first report");
    await save("second-guid", "second, longer report");
    const read = async (current: BrowserDownloadStore, id: string) =>
      await readFile((await current.completedFile(id)).path, "utf8");
    expect(await read(store, firstDownloadId)).toBe("first report");
    expect(await read(store, secondDownloadId)).toBe("second, longer report");
    expect(await readFile(path, "utf8")).toBe("second, longer report");
    await store.close();

    const reopened = await open();
    expect(await reopened.get(firstDownloadId)).toMatchObject({ status: "completed" });
    expect(await read(reopened, firstDownloadId)).toBe("first report");
    expect(await read(reopened, secondDownloadId)).toBe("second, longer report");
    expect(await readFile(path, "utf8")).toBe("second, longer report");
    await reopened.close();
  });

  test("refuses bytes that replaced a download before they were kept", async () => {
    const { store } = await fixture();
    const path = join(store.filesDirectory, "report.pdf");
    await store.begin({ guid: "early", targetId: null, suggestedFilename: "report.pdf" });
    // Another download with the same name finished first and replaced the file.
    await writeFile(path, "someone else's longer bytes");
    await store.progress({
      guid: "early",
      state: "completed",
      receivedBytes: 5,
      totalBytes: 5,
      filePath: path,
    });
    expect((await store.list())[0]).toMatchObject({
      status: "failed",
      failureCode: "download_integrity_failed",
    });
    // The other download's file is left in place.
    expect(await readFile(path, "utf8")).toBe("someone else's longer bytes");
    await store.close();
  });

  test("refuses both downloads when equal-sized bytes replaced one before it was kept", async () => {
    const { store } = await fixture();
    const path = join(store.filesDirectory, "report.txt");
    await store.begin({ guid: "first", targetId: null, suggestedFilename: "report.txt" });
    await store.begin({ guid: "second", targetId: null, suggestedFilename: "report.txt" });
    await allReceived(store, "second");
    // Chromium saved the first file, then the second replaced it before the
    // first completion was handled. Both are five bytes.
    await writeFile(path, "AAAAA");
    await rename(await partial(store, "second", "BBBBB"), path);
    const complete = async (guid: string) =>
      await store.progress({
        guid,
        state: "completed",
        receivedBytes: 5,
        totalBytes: 5,
        filePath: path,
      });
    await complete("first");
    // Not settled while the other download with its name is still running.
    expect((await store.get(firstDownloadId))?.status).toBe("in_progress");
    await expect(store.completedFile(firstDownloadId)).rejects.toThrow("in progress");
    await complete("second");
    for (const id of [firstDownloadId, secondDownloadId]) {
      expect(await store.get(id)).toMatchObject({
        status: "failed",
        failureCode: "download_integrity_failed",
      });
    }
    await store.close();
  });

  test("refuses an equal-sized replacement on a file system without hard links", async () => {
    const link = spyOn(fsPromises, "link").mockImplementation(async () => {
      throw Object.assign(new Error("hard links are not supported"), { code: "ENOTSUP" });
    });
    try {
      const { store } = await fixture();
      const path = join(store.filesDirectory, "report.txt");
      await store.begin({ guid: "first", targetId: null, suggestedFilename: "report.txt" });
      await store.begin({ guid: "second", targetId: null, suggestedFilename: "report.txt" });
      await allReceived(store, "second");
      await writeFile(path, "AAAAA");
      await rename(await partial(store, "second", "BBBBB"), path);
      for (const guid of ["first", "second"]) {
        await store.progress({
          guid,
          state: "completed",
          receivedBytes: 5,
          totalBytes: 5,
          filePath: path,
        });
      }
      expect(link).toHaveBeenCalled();
      for (const id of [firstDownloadId, secondDownloadId]) {
        expect(await store.get(id)).toMatchObject({
          status: "failed",
          failureCode: "download_integrity_failed",
        });
      }
      await store.close();
    } finally {
      link.mockRestore();
    }
  });

  test("sees a same-name download announced before the event barrier", async () => {
    const { store } = await fixture();
    const path = join(store.filesDirectory, "report.txt");
    await store.begin({ guid: "first", targetId: null, suggestedFilename: "report.txt" });
    // The second download replaced the first file before the first
    // completion was handled; its begin event was still on its way.
    await writeFile(path, "AAAAA");
    await rename(await partial(store, "second", "BBBBB"), path);
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    await store.progress({
      guid: "first",
      state: "completed",
      receivedBytes: 5,
      totalBytes: 5,
      filePath: path,
      eventBarrier: () => barrier,
    });
    void store.begin({ guid: "second", targetId: null, suggestedFilename: "report.txt" });
    void allReceived(store, "second");
    release();
    await Bun.sleep(0);
    expect((await store.get(firstDownloadId))?.status).toBe("in_progress");
    await store.progress({
      guid: "second",
      state: "completed",
      receivedBytes: 5,
      totalBytes: 5,
      filePath: path,
    });
    expect(await store.get(firstDownloadId)).toMatchObject({
      status: "failed",
      failureCode: "download_integrity_failed",
    });
    await store.close();
  });

  test("an unconfirmed cancellation keeps a held download waiting for its peer", async () => {
    const { store } = await fixture();
    const path = join(store.filesDirectory, "report.txt");
    await store.begin({ guid: "first", targetId: null, suggestedFilename: "report.txt" });
    await store.begin({ guid: "second", targetId: null, suggestedFilename: "report.txt" });
    await allReceived(store, "second");
    await writeFile(path, "AAAAA");
    await rename(await partial(store, "second", "BBBBB"), path);
    await store.progress({
      guid: "first",
      state: "completed",
      receivedBytes: 5,
      totalBytes: 5,
      filePath: path,
    });
    // Chromium refused the cancellation, so the second download may still
    // have saved a file.
    await store.reject("second", "download_disk_full", "uncertain");
    expect((await store.get(firstDownloadId))?.status).toBe("in_progress");
    await store.progress({
      guid: "second",
      state: "completed",
      receivedBytes: 5,
      totalBytes: 5,
      filePath: path,
    });
    expect(await store.get(firstDownloadId)).toMatchObject({
      status: "failed",
      failureCode: "download_integrity_failed",
    });
    await store.close();
  });

  test("names that may be one file on disk are treated as the same name", async () => {
    const { store } = await fixture();
    // On a case-insensitive file system both names are this one file.
    const path = join(store.filesDirectory, "report.txt");
    await store.begin({ guid: "first", targetId: null, suggestedFilename: "report.txt" });
    await store.begin({ guid: "second", targetId: null, suggestedFilename: "REPORT.TXT" });
    await allReceived(store, "second");
    await writeFile(path, "AAAAA");
    await rename(await partial(store, "second", "BBBBB"), path);
    await store.progress({
      guid: "first",
      state: "completed",
      receivedBytes: 5,
      totalBytes: 5,
      filePath: path,
    });
    expect((await store.get(firstDownloadId))?.status).toBe("in_progress");
    await store.progress({
      guid: "second",
      state: "completed",
      receivedBytes: 5,
      totalBytes: 5,
      filePath: path,
    });
    for (const id of [firstDownloadId, secondDownloadId]) {
      expect(await store.get(id)).toMatchObject({
        status: "failed",
        failureCode: "download_integrity_failed",
      });
    }
    await store.close();
  });

  test("names that differ can still be one file on disk", async () => {
    const { store } = await fixture();
    // NTFS treats both lowercase sigmas as one name.
    const path = join(store.filesDirectory, "σ.txt");
    await store.begin({ guid: "first", targetId: null, suggestedFilename: "σ.txt" });
    await store.begin({ guid: "second", targetId: null, suggestedFilename: "ς.txt" });
    await allReceived(store, "second");
    await writeFile(path, "AAAAA");
    await rename(await partial(store, "second", "BBBBB"), path);
    for (const guid of ["first", "second"]) {
      await store.progress({
        guid,
        state: "completed",
        receivedBytes: 5,
        totalBytes: 5,
        filePath: path,
      });
    }
    for (const id of [firstDownloadId, secondDownloadId]) {
      expect(await store.get(id)).toMatchObject({
        status: "failed",
        failureCode: "download_integrity_failed",
      });
    }
    await store.close();
  });

  // Chromium reports all of a download's bytes received before it renames the
  // file, so any other last report proves the file was not renamed yet, also
  // when nothing more is ever heard of that download.
  for (const [what, reports] of [
    ["that has received nothing", []],
    ["still receiving data", [[2, 100]]],
    ["of unknown size still receiving data", [[5, 0]]],
    [
      "that lost its connection and starts again",
      [
        [5, 5],
        [0, 5],
      ],
    ],
    ["of another size with all its bytes", [[6, 6]]],
  ] as [string, [number, number][]][]) {
    test(`a silent download ${what} does not hold a completion`, async () => {
      const { store } = await fixture();
      await store.begin({ guid: "small", targetId: null, suggestedFilename: "small.txt" });
      await store.begin({ guid: "other", targetId: null, suggestedFilename: "other.bin" });
      for (const [receivedBytes, totalBytes] of reports)
        await store.progress({ guid: "other", state: "inProgress", receivedBytes, totalBytes });
      await completeSmall(store);
      expect(await readFile((await store.completedFile(firstDownloadId)).path, "utf8")).toBe(
        "small",
      );
      expect((await store.get(secondDownloadId))?.status).toBe("in_progress");
      await store.close();
    });
  }

  test("a download whose connection never ends stops holding a completion", async () => {
    const { store } = await fixture();
    await store.begin({ guid: "small", targetId: null, suggestedFilename: "small.txt" });
    await store.begin({ guid: "other", targetId: null, suggestedFilename: "small.txt" });
    await allReceived(store, "other");
    await allReceived(store, "other");
    await completeSmall(store);
    // Chromium can report a download once more after renaming its file, so
    // one report since the bytes were kept proves nothing; two do.
    expect((await store.get(firstDownloadId))?.status).toBe("in_progress");
    await allReceived(store, "other");
    expect((await store.get(firstDownloadId))?.status).toBe("in_progress");
    await allReceived(store, "other");
    expect((await store.get(firstDownloadId))?.status).toBe("completed");
    expect((await store.get(secondDownloadId))?.status).toBe("in_progress");
    await store.close();
  });

  test("a held completion is released when its peer turns out to need more data", async () => {
    const { store } = await fixture();
    await store.begin({ guid: "small", targetId: null, suggestedFilename: "small.txt" });
    await store.begin({ guid: "other", targetId: null, suggestedFilename: "small.txt" });
    await allReceived(store, "other");
    await completeSmall(store);
    expect((await store.get(firstDownloadId))?.status).toBe("in_progress");
    await store.progress({ guid: "other", state: "inProgress", receivedBytes: 0, totalBytes: 5 });
    expect((await store.get(firstDownloadId))?.status).toBe("completed");
    await store.close();
  });

  test("a rejected download that goes on receiving data does not hold a completion", async () => {
    const { store } = await fixture();
    await store.begin({ guid: "small", targetId: null, suggestedFilename: "small.txt" });
    await store.begin({ guid: "other", targetId: null, suggestedFilename: "small.txt" });
    await allReceived(store, "other");
    await store.reject("other", "download_disk_full", "uncertain");
    await completeSmall(store);
    expect((await store.get(firstDownloadId))?.status).toBe("in_progress");
    await store.progress({ guid: "other", state: "inProgress", receivedBytes: 1, totalBytes: 5 });
    expect((await store.get(firstDownloadId))?.status).toBe("completed");
    await store.close();
  });

  test("a download that broke off settles and keeps how far it came", async () => {
    const { store } = await fixture();
    await store.begin({ guid: "cut", targetId: null, suggestedFilename: "cut.zip" });
    await store.progress({ guid: "cut", state: "inProgress", receivedBytes: 200, totalBytes: 0 });
    // Chromium has dropped the bytes by the time it reports the end.
    await store.progress({ guid: "cut", state: "canceled", receivedBytes: 0, totalBytes: 0 });
    expect(await store.get(firstDownloadId)).toMatchObject({
      status: "cancelled",
      receivedBytes: 200,
      totalBytes: 0,
    });
    await store.close();
  });

  test("a transfer that starts again can finish with fewer bytes", async () => {
    const { store } = await fixture();
    await store.begin({ guid: "small", targetId: null, suggestedFilename: "small.txt" });
    await store.progress({ guid: "small", state: "inProgress", receivedBytes: 9, totalBytes: 12 });
    await store.progress({ guid: "small", state: "inProgress", receivedBytes: 0, totalBytes: 12 });
    expect(await store.get(firstDownloadId)).toMatchObject({
      status: "in_progress",
      receivedBytes: 0,
    });
    await store.progress({ guid: "small", state: "inProgress", receivedBytes: 9, totalBytes: 12 });
    await completeSmall(store);
    expect(await store.get(firstDownloadId)).toMatchObject({
      status: "completed",
      receivedBytes: 5,
      totalBytes: 5,
    });
    await store.close();
  });

  test("a completion waits for a running download of another name to settle", async () => {
    const { store } = await fixture();
    await store.begin({ guid: "first", targetId: null, suggestedFilename: "first.txt" });
    await store.begin({ guid: "second", targetId: null, suggestedFilename: "second.txt" });
    await allReceived(store, "second");
    const firstPath = join(store.filesDirectory, "first.txt");
    const secondPath = join(store.filesDirectory, "second.txt");
    await rename(await partial(store, "first", "first"), firstPath);
    await store.progress({
      guid: "first",
      state: "completed",
      receivedBytes: 5,
      totalBytes: 5,
      filePath: firstPath,
    });
    expect((await store.get(firstDownloadId))?.status).toBe("in_progress");
    await rename(await partial(store, "second", "other"), secondPath);
    await store.progress({
      guid: "second",
      state: "completed",
      receivedBytes: 5,
      totalBytes: 5,
      filePath: secondPath,
    });
    const read = async (id: string) => await readFile((await store.completedFile(id)).path, "utf8");
    expect(await read(firstDownloadId)).toBe("first");
    expect(await read(secondDownloadId)).toBe("other");
    await store.close();
  });

  test("a held download settles when a same-name peer is cancelled", async () => {
    const { store } = await fixture();
    const path = join(store.filesDirectory, "report.txt");
    await store.begin({ guid: "first", targetId: null, suggestedFilename: "report.txt" });
    await store.begin({ guid: "second", targetId: null, suggestedFilename: "report.txt" });
    await allReceived(store, "second");
    await rename(await partial(store, "first", "AAAAA"), path);
    await store.progress({
      guid: "first",
      state: "completed",
      receivedBytes: 5,
      totalBytes: 5,
      filePath: path,
    });
    expect((await store.get(firstDownloadId))?.status).toBe("in_progress");
    await store.progress({ guid: "second", state: "canceled", receivedBytes: 2, totalBytes: 5 });
    expect(await readFile((await store.completedFile(firstDownloadId)).path, "utf8")).toBe("AAAAA");
    await store.close();
  });

  test("settles overlapping same-name downloads once both bytes are known", async () => {
    const { store } = await fixture();
    const path = join(store.filesDirectory, "report.txt");
    await store.begin({ guid: "first", targetId: null, suggestedFilename: "report.txt" });
    await store.begin({ guid: "second", targetId: null, suggestedFilename: "report.txt" });
    await allReceived(store, "second");
    await rename(await partial(store, "first", "AAAAA"), path);
    await store.progress({
      guid: "first",
      state: "completed",
      receivedBytes: 5,
      totalBytes: 5,
      filePath: path,
    });
    expect((await store.get(firstDownloadId))?.status).toBe("in_progress");
    await rename(await partial(store, "second", "BBBBB"), path);
    await store.progress({
      guid: "second",
      state: "completed",
      receivedBytes: 5,
      totalBytes: 5,
      filePath: path,
    });
    const read = async (id: string) => await readFile((await store.completedFile(id)).path, "utf8");
    expect(await read(firstDownloadId)).toBe("AAAAA");
    expect(await read(secondDownloadId)).toBe("BBBBB");
    await store.close();
  });

  test("a late completion of a rejected download leaves another download's file", async () => {
    const { store } = await fixture();
    const path = join(store.filesDirectory, "report.txt");
    await store.begin({ guid: "rejected", targetId: null, suggestedFilename: "report.txt" });
    await store.begin({ guid: "kept", targetId: null, suggestedFilename: "report.txt" });
    await store.reject("rejected", "download_disk_full", "confirmed");
    await rename(await partial(store, "kept", "kept bytes"), path);
    await store.progress({
      guid: "rejected",
      state: "completed",
      receivedBytes: 10,
      totalBytes: 10,
      filePath: path,
    });
    expect(await readFile(path, "utf8")).toBe("kept bytes");
    await store.progress({
      guid: "kept",
      state: "completed",
      receivedBytes: 10,
      totalBytes: 10,
      filePath: path,
    });
    expect(await readFile((await store.completedFile(secondDownloadId)).path, "utf8")).toBe(
      "kept bytes",
    );
    await store.close();
  });

  test("a late rejected completion leaves the file of a download announced after it", async () => {
    const { store } = await fixture();
    const path = join(store.filesDirectory, "report.txt");
    await store.begin({ guid: "rejected", targetId: null, suggestedFilename: "report.txt" });
    await store.reject("rejected", "download_disk_full", "uncertain");
    // Chromium finished the rejected download, then announced and saved a
    // second one under the same name before the store saw either event.
    await writeFile(path, "AAAAA");
    const kept = await partial(store, "kept", "kept bytes");
    await rename(kept, path);
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => (releaseBarrier = resolve));
    const late = store.progress({
      guid: "rejected",
      state: "completed",
      receivedBytes: 5,
      totalBytes: 5,
      filePath: path,
      eventBarrier: async () => await barrier,
    });
    const begun = store.begin({ guid: "kept", targetId: null, suggestedFilename: "report.txt" });
    await late;
    await begun;
    releaseBarrier();
    await store.list();
    expect(await readFile(path, "utf8")).toBe("kept bytes");
    await store.progress({
      guid: "kept",
      state: "completed",
      receivedBytes: 10,
      totalBytes: 10,
      filePath: path,
    });
    expect(await store.get(secondDownloadId)).toMatchObject({ status: "completed" });
    expect(await readFile((await store.completedFile(secondDownloadId)).path, "utf8")).toBe(
      "kept bytes",
    );
    expect(await readFile(path, "utf8")).toBe("kept bytes");
    await store.close();
  });

  for (const savedMeanwhile of [false, true]) {
    test(`cleanup without hard links puts back another file${savedMeanwhile ? " but never over a newer one" : ""}`, async () => {
      const realRename = fsPromises.rename;
      const realCopyFile = fsPromises.copyFile;
      const { store } = await fixture();
      const path = join(store.filesDirectory, "report.txt");
      const link = spyOn(fsPromises, "link").mockImplementation(async () => {
        throw Object.assign(new Error("hard links are not supported"), { code: "ENOTSUP" });
      });
      // Chromium saves another file under the name just before it is moved
      // aside, and possibly a third one before it is put back.
      const renameSpy = spyOn(fsPromises, "rename").mockImplementation(async (from, to) => {
        if (String(to).includes(".discard-")) {
          await writeFile(`${path}.next`, "BBBBB");
          await realRename(`${path}.next`, path);
        }
        await realRename(from, to);
      });
      const copySpy = spyOn(fsPromises, "copyFile").mockImplementation(async (from, to, mode) => {
        if (savedMeanwhile) await writeFile(path, "CCCCC");
        await realCopyFile(from, to, mode);
      });
      // Keeping the file fails after its bytes were seen (here: settling its
      // mode), so the download is discarded with Chromium's file.
      const realChmod = fsPromises.chmod;
      const chmodSpy = spyOn(fsPromises, "chmod").mockImplementation(async (target, mode) => {
        if (String(target).includes("/stored/")) {
          throw Object.assign(new Error("input/output error"), { code: "EIO" });
        }
        await realChmod(target, mode);
      });
      try {
        await store.begin({ guid: "over", targetId: null, suggestedFilename: "report.txt" });
        await writeFile(path, "ten bytes!");
        await store.progress({
          guid: "over",
          state: "completed",
          receivedBytes: 10,
          totalBytes: 10,
          filePath: path,
        });
        await store.list();
        expect((await store.list())[0]).toMatchObject({
          status: "failed",
          failureCode: "download_integrity_failed",
        });
        expect(renameSpy).toHaveBeenCalled();
        expect(link).toHaveBeenCalled();
        expect(await readFile(path, "utf8")).toBe(savedMeanwhile ? "CCCCC" : "BBBBB");
        await store.close();
      } finally {
        link.mockRestore();
        renameSpy.mockRestore();
        copySpy.mockRestore();
        chmodSpy.mockRestore();
      }
    });
  }

  test("adopts a named download completed before downloads were kept apart", async () => {
    const rootDirectory = await newRoot();
    const open = async () =>
      await BrowserDownloadStore.open({
        rootDirectory,
        browserSessionId,
        controllerGeneration,
        createId: () => firstDownloadId,
      });
    const store = await open();
    const path = join(store.filesDirectory, "notes.txt");
    await store.begin({ guid: "older", targetId: null, suggestedFilename: "notes.txt" });
    await writeFile(path, "older bytes");
    await store.progress({
      guid: "older",
      state: "completed",
      receivedBytes: 11,
      totalBytes: 11,
      filePath: path,
    });
    await store.close();
    // An earlier version kept only Chromium's file.
    await rm(join(rootDirectory, "stored"), { recursive: true, force: true });
    const reopened = await open();
    expect(await readFile((await reopened.completedFile(firstDownloadId)).path, "utf8")).toBe(
      "older bytes",
    );
    expect(await readFile(path, "utf8")).toBe("older bytes");
    await reopened.close();
  });

  test("a late completion after a full disk stopped a download never revives it", async () => {
    const { store } = await fixture({ freeDiskBytes: async () => 0 });
    await store.begin({ guid: "over", targetId: null, suggestedFilename: "large.bin" });
    const path = join(store.filesDirectory, "large.bin");
    await expect(
      store.progress({ guid: "over", state: "inProgress", receivedBytes: 4, totalBytes: 10 }),
    ).resolves.toEqual({ cancelReason: "download_disk_full" });
    await store.reject("over", "download_disk_full");
    await writeFile(path, "ten bytes!");
    await store.progress({
      guid: "over",
      state: "completed",
      receivedBytes: 10,
      totalBytes: 10,
      filePath: path,
    });
    expect((await store.list())[0]).toMatchObject({
      status: "failed",
      failureCode: "download_disk_full",
    });
    await store.close();
  });

  test("sets no size limit: a 20 GiB download on a disk that holds it carries on", async () => {
    const { store } = await fixture({ freeDiskBytes: async () => 64 * 1024 ** 4 });
    await store.begin({ guid: "huge", targetId: null, suggestedFilename: "huge.bin" });
    await store.begin({ guid: "other", targetId: null, suggestedFilename: "other.bin" });
    for (const [guid, receivedBytes] of [
      ["huge", 6 * 1024 ** 3],
      ["other", 15 * 1024 ** 3],
    ] as const) {
      await expect(
        store.progress({ guid, state: "inProgress", receivedBytes, totalBytes: 20 * 1024 ** 3 }),
      ).resolves.toEqual({ cancelReason: null });
    }
    // Together far beyond the 5 GiB per file and 10 GiB per session that
    // used to cancel them.
    expect((await store.list()).map((download) => download.status)).toEqual([
      "in_progress",
      "in_progress",
    ]);
    await store.close();
  });

  test("a download Chromium cancels on a full disk fails as disk full", async () => {
    // A disk whose free space follows what is on it: the partial file fills
    // it, and removing that file frees the space again.
    const partialBytes = 1024 * 1024;
    let capacity = 1024 ** 4;
    let filesDirectory = "";
    const { store } = await fixture({
      freeDiskBytes: async () => {
        const used = await Promise.all(
          ["full", "full.crdownload", "stopped", "stopped.crdownload"].map(
            async (name) => (await stat(join(filesDirectory, name)).catch(() => null))?.size ?? 0,
          ),
        );
        return capacity - used.reduce((sum, size) => sum + size, 0);
      },
    });
    filesDirectory = store.filesDirectory;
    await store.begin({ guid: "full", targetId: null, suggestedFilename: "full.bin" });
    await store.begin({ guid: "stopped", targetId: null, suggestedFilename: "stopped.bin" });
    await writeFile(join(filesDirectory, "stopped.crdownload"), Buffer.alloc(partialBytes));
    await store.progress({ guid: "stopped", state: "canceled", receivedBytes: 3, totalBytes: 9 });
    // Less than the reserve is left once the partial file is on the disk.
    capacity = 64 * 1024 * 1024 + partialBytes - 1;
    await writeFile(join(filesDirectory, "full.crdownload"), Buffer.alloc(partialBytes));
    await store.progress({
      guid: "full",
      state: "canceled",
      receivedBytes: partialBytes,
      totalBytes: null,
    });
    // The partial file is gone, and with it the space that ran out.
    expect(await stat(join(filesDirectory, "full.crdownload")).catch(() => null)).toBeNull();
    const byGuid = await store.list();
    expect(byGuid.find((download) => download.id === firstDownloadId)).toMatchObject({
      status: "failed",
      failureCode: "download_disk_full",
    });
    expect(byGuid.find((download) => download.id === secondDownloadId)).toMatchObject({
      status: "cancelled",
      failureCode: null,
    });
    await store.close();
  });

  test("a person's file that cannot be copied for lack of space fails as disk full", async () => {
    const { store } = await fixture();
    const source = join(store.rootDirectory, "person.bin");
    await writeFile(source, "person bytes");
    const realOpen = fsPromises.open;
    const openSpy = spyOn(fsPromises, "open").mockImplementation(async (path, flags, mode) => {
      if (flags === "wx") {
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      }
      return await realOpen(path, flags, mode);
    });
    try {
      await store.begin({ guid: "person", targetId: null, suggestedFilename: "person.bin" });
      await store.progress({
        guid: "person",
        state: "completed",
        receivedBytes: 12,
        totalBytes: 12,
        personFilePath: source,
      });
      expect((await store.list())[0]).toMatchObject({
        status: "failed",
        failureCode: "download_disk_full",
      });
      expect(await readFile(source, "utf8")).toBe("person bytes");
    } finally {
      openSpy.mockRestore();
      await store.close();
    }
  });

  test("never follows a reported file outside its folder", async () => {
    const { store } = await fixture();
    await store.begin({ guid: "escape", targetId: null, suggestedFilename: "x.txt" });
    const outside = join(store.rootDirectory, "outside.txt");
    await writeFile(outside, "elsewhere");
    await store.progress({
      guid: "escape",
      state: "completed",
      receivedBytes: 9,
      totalBytes: 9,
      filePath: outside,
    });
    expect((await store.list())[0]).toMatchObject({
      status: "failed",
      failureCode: "download_integrity_failed",
    });
    expect(await readFile(outside, "utf8")).toBe("elsewhere");
    await store.close();
  });

  test("recovers interrupted work as failed and removes orphaned bytes", async () => {
    const rootDirectory = await newRoot();
    const store = await BrowserDownloadStore.open({
      rootDirectory,
      browserSessionId,
      controllerGeneration,
      createId: () => firstDownloadId,
      now: () => new Date("2026-08-10T12:00:00.000Z"),
    });
    await store.begin({
      guid: "interrupted",
      targetId: null,
      suggestedFilename: "partial.bin",
    });
    await writeFile(join(store.filesDirectory, "interrupted.crdownload"), "partial");
    await store.close();

    const reopened = await BrowserDownloadStore.open({
      rootDirectory,
      browserSessionId,
      controllerGeneration,
      now: () => new Date("2026-08-10T12:01:00.000Z"),
    });
    expect((await reopened.list())[0]).toMatchObject({
      status: "failed",
      failureCode: "controller_restarted",
      settledAt: "2026-08-10T12:01:00.000Z",
    });
    await expect(
      readFile(join(reopened.filesDirectory, "interrupted.crdownload")),
    ).rejects.toThrow();
    await reopened.close();
  });

  test("counts what other running downloads still have to write", async () => {
    // Room for the reserve and 10 bytes: each download alone fits, both do not.
    const { store } = await fixture({ freeDiskBytes: async () => 64 * 1024 * 1024 + 10 });
    await store.begin({ guid: "first", targetId: null, suggestedFilename: "first.bin" });
    await store.begin({ guid: "second", targetId: null, suggestedFilename: "second.bin" });
    await expect(
      store.progress({ guid: "first", state: "inProgress", receivedBytes: 0, totalBytes: 8 }),
    ).resolves.toEqual({ cancelReason: null });
    await expect(
      store.progress({ guid: "second", state: "inProgress", receivedBytes: 0, totalBytes: 4 }),
    ).resolves.toEqual({ cancelReason: "download_disk_full" });
    await store.close();
  });

  test("requests cancellation before a download would fill its disk", async () => {
    // Room for the reserve and 10 bytes, but the download still needs 11.
    const { store } = await fixture({ freeDiskBytes: async () => 64 * 1024 * 1024 + 10 });
    await store.begin({ guid: "large", targetId: null, suggestedFilename: "large.bin" });
    await expect(
      store.progress({
        guid: "large",
        state: "inProgress",
        receivedBytes: 0,
        totalBytes: 11,
      }),
    ).resolves.toEqual({ cancelReason: "download_disk_full" });
    await store.reject("large", "download_disk_full");
    expect((await store.list())[0]).toMatchObject({
      status: "failed",
      failureCode: "download_disk_full",
    });
    // Chromium can still report completion if cancellation lost its race. A
    // terminal failed resource must remove those late bytes, never resurrect.
    await writeFile(join(store.filesDirectory, "large"), "late browser bytes");
    await store.progress({
      guid: "large",
      state: "completed",
      receivedBytes: 18,
      totalBytes: 18,
    });
    await expect(readFile(join(store.filesDirectory, "large"))).rejects.toThrow();
    await store.close();
  });

  test("invalidates a completed resource if its controller-private bytes change", async () => {
    const { store } = await fixture();
    await store.begin({ guid: "changed", targetId: null, suggestedFilename: "changed.txt" });
    const path = join(store.filesDirectory, "changed");
    await writeFile(path, "first");
    await store.progress({
      guid: "changed",
      state: "completed",
      receivedBytes: 5,
      totalBytes: 5,
    });
    await chmod(path, 0o600);
    await writeFile(path, "other");
    await expect(store.completedFile(firstDownloadId)).rejects.toThrow("digest changed");
    expect(await store.get(firstDownloadId)).toMatchObject({
      status: "unavailable",
      failureCode: "download_storage_lost",
      sha256: null,
    });
    await store.close();
  });

  test("detects same-size corruption while recovering a completed resource", async () => {
    const rootDirectory = await newRoot();
    const store = await BrowserDownloadStore.open({
      rootDirectory,
      browserSessionId,
      controllerGeneration,
      createId: () => firstDownloadId,
      now: () => new Date("2026-08-10T12:00:00.000Z"),
    });
    await store.begin({ guid: "corrupt", targetId: null, suggestedFilename: "state.bin" });
    const path = join(store.filesDirectory, "corrupt");
    await writeFile(path, "first");
    await store.progress({
      guid: "corrupt",
      state: "completed",
      receivedBytes: 5,
      totalBytes: 5,
    });
    await store.close();

    await chmod(path, 0o600);
    await writeFile(path, "other");
    const reopened = await BrowserDownloadStore.open({
      rootDirectory,
      browserSessionId,
      controllerGeneration,
      now: () => new Date("2026-08-10T12:01:00.000Z"),
    });
    expect(await reopened.get(firstDownloadId)).toMatchObject({
      status: "unavailable",
      failureCode: "download_storage_lost",
      sha256: null,
    });
    await expect(readFile(path)).rejects.toThrow();
    await reopened.close();
  });

  test("binds each browser GUID once and sanitizes hostile display names", async () => {
    const { store } = await fixture();
    const started = await store.begin({
      guid: "bound",
      targetId: "target-1",
      suggestedFilename: "../bad\nname.txt",
    });
    expect(started.filename).toBe(".._bad_name.txt");
    await expect(
      store.begin({
        guid: "bound",
        targetId: "target-2",
        suggestedFilename: "different.txt",
      }),
    ).rejects.toThrow("already bound");
    await store.close();
  });

  test("publishes exact synthetic CSV bytes idempotently without persisting signed authority", async () => {
    const rootDirectory = await newRoot();
    const store = await BrowserDownloadStore.open({
      rootDirectory,
      browserSessionId,
      controllerGeneration,
      createId: () => firstDownloadId,
      now: () => new Date("2026-08-10T12:00:00.000Z"),
    });
    const csv = Buffer.from('item,total\r\n"Generated ""fixture"" æ",12.50\r\n');
    await store.begin({ guid: "exported", targetId: null, suggestedFilename: "synthetic.csv" });
    await writeFile(join(store.filesDirectory, "exported"), csv);
    await store.progress({
      guid: "exported",
      state: "completed",
      receivedBytes: 46,
      totalBytes: 46,
    });
    const operationId = "44444444-4444-4444-8444-444444444444";
    const uploads: string[] = [];
    const authority = (signature: string) => ({
      operationId,
      downloadId: firstDownloadId,
      upload: {
        url: `https://storage.test/object?signature=${signature}`,
        requiredHeaders: { "content-type": "application/octet-stream" },
        expiresAt: "2026-08-10T12:15:00.000Z",
      },
    });
    const upload = async (
      path: string,
      grant: Parameters<typeof uploadBrowserDownload>[1],
      expected: { sizeBytes: number; sha256: string },
    ) => {
      uploads.push("url" in grant ? grant.url : "");
      expect(await readFile(path)).toEqual(csv);
      expect(expected).toEqual({
        sizeBytes: 46,
        sha256: "0e9ba0cd29d7b88fa02b369c70aee7080847a6efe176dce34ac598b84097c52c",
      });
    };

    expect(await store.export(authority("private-one"), upload)).toMatchObject({
      operationId,
      downloadId: firstDownloadId,
      replayed: false,
    });
    expect(await store.export(authority("private-two"), upload)).toMatchObject({
      operationId,
      downloadId: firstDownloadId,
      replayed: true,
    });
    expect(uploads).toEqual(["https://storage.test/object?signature=private-one"]);
    await store.close();
    const databaseBytes = await readFile(join(rootDirectory, "downloads.sqlite"));
    expect(databaseBytes.includes(Buffer.from("private-one"))).toBe(false);
    expect(databaseBytes.includes(Buffer.from("storage.test"))).toBe(false);
  });
});

async function fixture(
  options: { freeDiskBytes?: (path: string) => Promise<number | null> } = {},
): Promise<{ store: BrowserDownloadStore }> {
  const ids = [firstDownloadId, secondDownloadId];
  const store = await BrowserDownloadStore.open({
    rootDirectory: await newRoot(),
    browserSessionId,
    controllerGeneration,
    createId: () => ids.shift()!,
    now: () => new Date("2026-08-10T12:00:00.000Z"),
    ...options,
  });
  return { store };
}

/** A partial file as Chromium writes it before renaming it into place. */
/** Chromium's report that all of a download's bytes are received, which it
 * makes before renaming the file. */
async function allReceived(store: BrowserDownloadStore, guid: string, bytes = 5): Promise<void> {
  await store.progress({
    guid,
    state: "inProgress",
    receivedBytes: bytes,
    totalBytes: bytes,
  });
}

/** Chromium saves and completes the download "small" as five bytes. */
async function completeSmall(store: BrowserDownloadStore): Promise<void> {
  const path = join(store.filesDirectory, "small.txt");
  await rename(await partial(store, "small", "small"), path);
  await store.progress({
    guid: "small",
    state: "completed",
    receivedBytes: 5,
    totalBytes: 5,
    filePath: path,
  });
  // The events already queued are the barrier here.
  await store.list();
}

async function partial(store: BrowserDownloadStore, guid: string, bytes: string) {
  const path = join(store.filesDirectory, `Unconfirmed ${guid}.crdownload`);
  await writeFile(path, bytes);
  return path;
}

async function newRoot(): Promise<string> {
  const root = await mkdtemp("/tmp/opengeni-browser-downloads-");
  roots.push(root);
  return root;
}
