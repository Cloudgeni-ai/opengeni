import { readFile } from "node:fs/promises";
import {
  ArtifactOfficeSourceUnsupportedError,
  prepareArtifactOfficeImport,
  type PreparedArtifactOfficeImport,
} from "@opengeni/artifact-tool/office-import";

/** What the API process hands to the import process. The file itself is `OFFICE_SOURCE_FILE`. */
export type OfficeImportProcessArgs = Readonly<{
  /** File URL of the runtime facade the API process already verified. */
  facade: string;
  input: Omit<Parameters<typeof prepareArtifactOfficeImport>[0], "facade" | "bytes">;
}>;

type WithoutBytes<Value> = Value extends unknown ? Omit<Value, "bytes"> : never;

/** The result's first line, as JSON. The snapshot bytes follow it. */
export type OfficeImportProcessHeader =
  | Readonly<{
      prepared: Omit<PreparedArtifactOfficeImport, "snapshot"> &
        Readonly<{ snapshot: WithoutBytes<PreparedArtifactOfficeImport["snapshot"]> }>;
    }>
  | Readonly<{
      refused: Readonly<{ cause?: Readonly<{ name: string; message: string }> }>;
    }>;

export const OFFICE_SOURCE_FILE = "source";
const MAX_CAUSE_NAME_CHARACTERS = 100;
/** More than the API ever shows of it. */
const MAX_CAUSE_MESSAGE_CHARACTERS = 4_000;

/** Runs inside the import process, with its private directory as working directory. */
export async function runOfficeImportProcess(
  { facade, input }: OfficeImportProcessArgs,
  write: (value: string | Uint8Array) => void,
): Promise<void> {
  const writeHeader = (header: OfficeImportProcessHeader) => write(`${JSON.stringify(header)}\n`);
  let prepared: PreparedArtifactOfficeImport;
  try {
    prepared = await prepareArtifactOfficeImport({
      ...input,
      facade: await import(/* @vite-ignore */ facade),
      bytes: new Uint8Array(await readFile(OFFICE_SOURCE_FILE)),
    });
  } catch (error) {
    if (!(error instanceof ArtifactOfficeSourceUnsupportedError)) throw error;
    const { cause } = error;
    writeHeader({
      refused: {
        ...(cause instanceof Error
          ? {
              cause: {
                name: cause.name.slice(0, MAX_CAUSE_NAME_CHARACTERS),
                message: cause.message.slice(0, MAX_CAUSE_MESSAGE_CHARACTERS),
              },
            }
          : {}),
      },
    });
    return;
  }
  const { bytes, ...snapshot } = prepared.snapshot;
  writeHeader({ prepared: { ...prepared, snapshot } });
  write(bytes);
}
