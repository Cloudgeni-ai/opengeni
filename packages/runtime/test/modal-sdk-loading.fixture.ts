import type { Settings } from "@opengeni/config";
import { isModalSdkError, modalSdk } from "../src/modal-sdk-loader";
import { prepareModalSdk } from "../src/sandbox";
import { isReadOnlyPathProbeMiss } from "../src/sandbox/operation-purpose";

await import("../src/index");
const loaded = () =>
  Object.keys(require.cache).some((name) => /\/modal\/dist\/index\.c?js$/.test(name));

const imported = loaded();
const unrelated = isReadOnlyPathProbeMiss("readFile", new Error("connection reset"));
const afterUnrelated = loaded();
prepareModalSdk({ sandboxBackend: process.argv[2] } as Settings);
const prepared = loaded();

const modal = await import("modal");
const missing = new modal.SandboxFilesystemNotFoundError("missing");
const lookalike = Object.assign(new Error("missing"), { name: "SandboxFilesystemNotFoundError" });
console.log(
  JSON.stringify({
    imported,
    unrelated,
    afterUnrelated,
    prepared,
    // The Agents adapter imports "modal" itself; both must be one copy.
    oneCopy: modal.ModalClient === modalSdk().ModalClient,
    missing: isReadOnlyPathProbeMiss("readFile", missing),
    wrongClass: isModalSdkError(missing, "NotFoundError"),
    lookalike: isModalSdkError(lookalike, "SandboxFilesystemNotFoundError"),
  }),
);
