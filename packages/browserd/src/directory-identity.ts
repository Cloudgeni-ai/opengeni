import type { BigIntStats } from "node:fs";

/** A file system number: a plain number while JavaScript holds it exactly,
 * otherwise its decimal digits. Windows file ids carry a reuse count in their
 * top 16 bits, so an ordinary NTFS directory can have an id above 2^53. */
export type FileSystemNumber = number | string;

/** A directory's identity on its file system. */
export type DirectoryIdentity = { device: FileSystemNumber; inode: FileSystemNumber };

export function directoryIdentityOf(metadata: Pick<BigIntStats, "dev" | "ino">): DirectoryIdentity {
  return { device: fileSystemNumber(metadata.dev), inode: fileSystemNumber(metadata.ino) };
}

/** Whether a stored value is exactly what {@link directoryIdentityOf} writes,
 * so equal directories always compare equal with `===`. */
export function isDirectoryIdentity(value: unknown): value is DirectoryIdentity {
  if (typeof value !== "object" || value === null) return false;
  const identity = value as Record<string, unknown>;
  return isFileSystemNumber(identity.device) && isFileSystemNumber(identity.inode);
}

function fileSystemNumber(value: bigint): FileSystemNumber {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value.toString();
}

function isFileSystemNumber(value: unknown): value is FileSystemNumber {
  if (typeof value === "number") return Number.isSafeInteger(value);
  return (
    typeof value === "string" &&
    /^-?[1-9][0-9]{15,19}$/u.test(value) &&
    !Number.isSafeInteger(Number(value))
  );
}
