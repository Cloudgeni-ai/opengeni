import { expect, test } from "bun:test";
import { type BrowserDownload, browserDownloadNotSaveable } from "../src";

const refusal = (
  status: BrowserDownload["status"],
  receivedBytes: number,
  totalBytes: number | null,
  failureCode: string | null = null,
) => browserDownloadNotSaveable({ status, receivedBytes, totalBytes, failureCode });

const wait =
  "Nothing was saved. Save it once browser_downloads lists it as completed. If it stays as it is there, start the download again on the page.";
const restart = "To get the file, start the download again on the page.";

test("a download that is still arriving says how far it is, and may be saved later", () => {
  expect(refusal("in_progress", 5, 12)).toEqual({
    message: `The download is still arriving: 5 of 12 bytes so far. ${wait}`,
    retryable: true,
  });
  for (const unknown of [0, null])
    expect(refusal("in_progress", 5, unknown)).toEqual({
      message: `The download is still arriving: 5 bytes so far, and the site has not said how large the file is. ${wait}`,
      retryable: true,
    });
  expect(refusal("in_progress", 12, 12)).toEqual({
    message: `All 12 bytes of the download have arrived, but the browser has not finished the file yet. ${wait}`,
    retryable: true,
  });
});

test("a download that ended without a file says how it ended, and is final", () => {
  expect(refusal("cancelled", 5, 0)).toEqual({
    message: `The download stopped after 5 bytes: it was cancelled or its connection broke off. The browser kept no file. ${restart}`,
    retryable: false,
  });
  for (const [code, reason] of [
    ["download_disk_full", "the disk the browser saves to has too little free space"],
    [
      "download_integrity_failed",
      "the file the browser saved could not be confirmed as this download's",
    ],
    ["download_location_unavailable", "Chrome did not say where it saved the file"],
    ["browser_restarted", "the browser stopped before the download finished"],
    ["browser_ended", "the browser stopped before the download finished"],
    ["controller_restarted", "the browser stopped before the download finished"],
    ["something_new", "the browser could not finish it"],
  ] as const)
    expect(refusal("failed", 5, 12, code)).toEqual({
      message: `The download failed after 5 of 12 bytes: ${reason} (${code}). ${restart}`,
      retryable: false,
    });
  expect(refusal("unavailable", 12, 12, "download_storage_lost")).toEqual({
    message: `The download finished, but its file can no longer be read from the browser's storage (download_storage_lost). ${restart}`,
    retryable: false,
  });
});
