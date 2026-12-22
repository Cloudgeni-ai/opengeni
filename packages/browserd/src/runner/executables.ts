import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, open, readFile, stat as fileStatus } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { boundedProcessOutput } from "./process-commands";

export const MACOS_BROWSER_EXECUTABLES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
] as const;

/** Major versions keyed by executable path and modification time, so each
 * launch does not start the browser again just to read its version, and an
 * upgraded browser is read afresh. */
const chromeMajorVersions = new Map<string, number>();

export async function chromeMajorVersion(executable: string): Promise<number> {
  const key = `${executable}\0${(await fileStatus(executable)).mtimeMs}`;
  const cached = chromeMajorVersions.get(key);
  if (cached !== undefined) return cached;
  const major = await readChromeMajorVersion(executable);
  chromeMajorVersions.set(key, major);
  return major;
}

async function readChromeMajorVersion(executable: string): Promise<number> {
  // An application bundle records its version without starting the browser.
  const bundleInfo = join(dirname(dirname(executable)), "Info.plist");
  try {
    const match = /<key>CFBundleShortVersionString<\/key>\s*<string>(\d+)\./u.exec(
      await readFile(bundleInfo, "utf8"),
    );
    if (match) return Number(match[1]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const match = /(?:^|\s)(\d+)\.\d+\.\d+\.\d+/u.exec(
    await boundedProcessOutput(executable, ["--version"]),
  );
  if (!match) throw new Error("managed browser version is unavailable");
  return Number(match[1]);
}

export async function isScriptExecutable(path: string): Promise<boolean> {
  const file = await open(path, "r");
  try {
    const prefix = Buffer.alloc(2);
    const { bytesRead } = await file.read(prefix, 0, 2, 0);
    return bytesRead === 2 && prefix[0] === 35 && prefix[1] === 33;
  } finally {
    await file.close();
  }
}

export async function linuxChromeExecutable(): Promise<string | undefined> {
  return await firstExecutableInPath([
    "google-chrome",
    "google-chrome-stable",
    "chromium-browser",
    "chromium",
  ]);
}

export async function firstExecutableInPath(names: readonly string[]): Promise<string | undefined> {
  for (const name of names) {
    for (const directory of (process.env.PATH ?? "").split(":")) {
      if (!directory) continue;
      const candidate = join(directory, name);
      try {
        await access(candidate, constants.X_OK);
        return resolve(candidate);
      } catch {
        // Continue to the next installed candidate.
      }
    }
  }
  return undefined;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export async function runProcess(command: string, args: readonly string[]): Promise<void> {
  const child = spawn(command, args, { stdio: "ignore", windowsHide: true });
  const code = await new Promise<number | null>((resolveExit, reject) => {
    child.once("error", reject);
    child.once("close", resolveExit);
  });
  if (code !== 0) throw new Error("managed Linux Chrome stderr drain could not start");
}

export async function firstExecutable(candidates: readonly string[]): Promise<string | undefined> {
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return resolve(candidate);
    } catch {
      // Continue to the next known Chrome/Chromium application.
    }
  }
  return undefined;
}
