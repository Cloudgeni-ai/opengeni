import type { File } from "expo-file-system";

/**
 * Write a file before returning, so it can be moved or read right after. Expo
 * SDK 58 made `File.write` asynchronous and added `writeSync`; until then
 * `write` itself is synchronous.
 */
export function writeFileNow(file: File, content: string | Uint8Array): void {
  const { writeSync } = file as { writeSync?: (content: string | Uint8Array) => void };
  if (typeof writeSync === "function") writeSync.call(file, content);
  else void file.write(content);
}
