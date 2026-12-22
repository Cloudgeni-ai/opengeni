import { resolve } from "node:path";
import { browserCacheDirectory } from "../browser-cache";
import { type MacosDisplayGeometry, macosMainDisplay } from "./display";
import { chromeMajorVersion } from "./executables";
import { browserProfileCryptoPolicy } from "./types";

/** Chromium features every managed browser turns off. Chromium honors only
 * the last `--disable-features` switch, so the launch wrapper appends this one
 * complete switch after every other argument. */
const MANAGED_CHROME_DISABLED_FEATURES = [
  // The translate bar would cover pages and offer to rewrite them.
  "Translate",
  // Component-update suppression does not stop Chromium's on-demand local
  // model downloads. Managed profiles must not each fetch gigabytes of AI
  // weights; Opengeni's model provider is independent of Chrome's local AI.
  "OptimizationGuideOnDeviceModel",
  // The address-bar suggestion popups are WebUI pages that Chrome preloads
  // into two dedicated renderers (about 200 MB) for the browser's lifetime.
  // Nothing types into a managed browser's address bar, and Chrome falls back
  // to its native popup. Pages cannot observe the difference.
  "WebUIOmniboxPopup",
  "WebUIOmniboxAimPopup",
  // History search embeddings: every new profile downloads a 37 MB text
  // embedding model and embeds visited pages in the background. Nothing in a
  // managed browser searches its history, and pages cannot observe it (the
  // built-in AI web APIs use other models and stay available).
  "PassageEmbedder",
] as const;

export const MANAGED_CHROME_DISABLED_FEATURES_ARGUMENT = `--disable-features=${MANAGED_CHROME_DISABLED_FEATURES.join(",")}`;

/** Chrome's own switches for a managed browser, before the wrapper's fixed
 * arguments and its trailing disabled-feature list. Popup blocking and native
 * scrollbars stay as in an ordinary Chrome: switching either off is a
 * well-known automation signal, and an agent's clicks are user gestures that
 * may open popups anyway. */
export function managedChromeArguments(input: {
  platform: NodeJS.Platform;
  windowed: boolean;
  profileDirectory: string;
  proxyServer: string | null;
  additional?: readonly string[];
  sandboxUnavailable?: boolean;
  smallSharedMemory?: boolean;
}): string[] {
  // Chromium honors only the last --blink-settings switch, so an additional
  // one is folded after the desktop pointer and overrides it key by key.
  const blinkSettings = input.windowed ? [] : [HEADLESS_DESKTOP_POINTER_SETTINGS];
  const additional = (input.additional ?? []).filter((argument) => {
    // An invalid one stays for browserLaunchArguments to refuse.
    if (!argument.startsWith("--blink-settings=") || /[\r\n\0]/u.test(argument)) return true;
    blinkSettings.push(argument.slice("--blink-settings=".length));
    return false;
  });
  return [
    "--remote-debugging-port=0",
    `--user-data-dir=${resolve(input.profileDirectory)}`,
    // Chromium's HTTP and code caches go next to the profile, inside the
    // session directory, so they are removed with it and can be dropped when
    // the browser stops. Unnamed, Linux puts them under ~/.cache for a profile
    // under ~/.config, where nothing ever removed them.
    `--disk-cache-dir=${browserCacheDirectory(input.profileDirectory)}`,
    "--no-first-run",
    "--no-default-browser-check",
    // Background services of a person's browser that an agent's must not run:
    // updates, sync, preinstalled apps and metrics upload. Pages see none.
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-sync",
    "--metrics-recording-only",
    // An occluded or busy managed window keeps rendering and answering CDP,
    // and a reposted form never stops on a native prompt.
    "--disable-backgrounding-occluded-windows",
    "--disable-hang-monitor",
    "--disable-prompt-on-repost",
    // A tab on the browser's error page stays there until the agent or the
    // person loads it again. Chromium otherwise reloads a shown error page by
    // itself, which changes the tab under the agent, and while a reload waits
    // on a server that never answers, every read of the tab is held.
    "--disable-auto-reload",
    ...(input.windowed ? [] : ["--headless=new", "--window-size=1280,720"]),
    // Headless Chrome elsewhere keeps WebGL through SwiftShader, as on Linux.
    ...(!input.windowed && input.platform !== "linux" ? ["--enable-unsafe-swiftshader"] : []),
    ...(input.proxyServer ? [`--proxy-server=${input.proxyServer}`] : []),
    ...browserLaunchArguments(input.platform, additional),
    ...(blinkSettings.length > 0 ? [`--blink-settings=${blinkSettings.join(",")}`] : []),
    // Chrome's sandbox cannot start as root or inside most containers.
    ...(input.sandboxUnavailable ? ["--no-sandbox"] : []),
    ...(input.smallSharedMemory ? ["--disable-dev-shm-usage"] : []),
  ];
}

/** The pointer a headless or offscreen Chrome presents to pages: a desktop
 * mouse (primary and available hover "hover", pointer "fine"). Headless
 * Chrome sees no input device, so pages would otherwise match
 * (hover: none) and (pointer: none) and never apply hover styles, unlike
 * every desktop Chrome. Values are Blink's HoverType and PointerType bits.
 * Mobile viewport emulation still turns these into a touch screen. */
const HEADLESS_DESKTOP_POINTER_SETTINGS =
  "primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4";

/** Arguments that make an offscreen (new headless) real Chrome on macOS
 * present like the person's ordinary windowed Chrome. Headless Chrome names
 * itself HeadlessChrome in every User-Agent, including workers', and reports
 * an 800x600 screen with no work area; sites treat both as bot signals. The
 * User-Agent switch reaches every scope, workers and the HTTP header included,
 * and keeps Chrome's own brand list. It also empties the high-entropy Client
 * Hints; the driver presents this machine's real values in their place. As on
 * Linux, a browser whose version cannot be read still launches with its own
 * User-Agent rather than one naming a guessed version. */
export async function macosOffscreenChromeArguments(
  executable: string,
  probes: {
    chromeMajorVersion?: (executable: string) => Promise<number>;
    mainDisplay?: () => Promise<MacosDisplayGeometry>;
  } = {},
): Promise<string[]> {
  const [major, display] = await Promise.all([
    (probes.chromeMajorVersion ?? chromeMajorVersion)(executable).catch(() => null),
    (probes.mainDisplay ?? macosMainDisplay)(),
  ]);
  // --screen-info sizes are device pixels; Chrome divides them by
  // devicePixelRatio. The display is measured in points, so a Retina screen
  // passed as-is would present half its real size (smaller than the window).
  const pixels = (points: number) => Math.round(points * display.scale);
  const screen = `--screen-info={${pixels(display.width)}x${pixels(display.height)} devicePixelRatio=${display.scale} workAreaLeft=${pixels(display.insets.left)} workAreaRight=${pixels(display.insets.right)} workAreaTop=${pixels(display.insets.top)} workAreaBottom=${pixels(display.insets.bottom)}}`;
  if (major === null) return [screen];
  return [
    `--user-agent=Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    screen,
  ];
}

/** A common Linux desktop: a 1080p monitor under a GNOME-style top bar. A
 * headless browser has no display to measure, and Chrome's own 800x600
 * screen with no work area is a well-known headless signal. */
const LINUX_HEADLESS_SCREEN = "{1920x1080 devicePixelRatio=1 workAreaTop=32}";

/** Arguments that make a headless managed Chrome on Linux present like an
 * ordinary desktop Chrome: the reduced User-Agent every desktop Linux Chrome
 * sends (always "X11; Linux x86_64"), instead of one naming HeadlessChrome,
 * and a desktop screen. Same reasoning as the macOS offscreen arguments. A
 * browser whose version cannot be read still launches, keeping its own
 * User-Agent rather than one naming a guessed version. */
export async function linuxHeadlessChromeArguments(
  executable: string,
  probes: { chromeMajorVersion?: (executable: string) => Promise<number> } = {},
): Promise<string[]> {
  const major = await (probes.chromeMajorVersion ?? chromeMajorVersion)(executable).catch(
    () => null,
  );
  const screen = `--screen-info=${LINUX_HEADLESS_SCREEN}`;
  if (major === null) return [screen];
  return [
    `--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    screen,
  ];
}

export function browserLaunchArguments(
  platform: NodeJS.Platform,
  additional: readonly string[] = [],
): string[] {
  const policy = browserProfileCryptoPolicy(platform);
  const profileCryptoArgument =
    policy === "chromium_basic"
      ? "--password-store=basic"
      : policy === "chromium_mock_keychain"
        ? "--use-mock-keychain"
        : null;
  const validatedAdditional = additional.map((argument) => {
    if (!argument.startsWith("--") || argument.length > 512 || /[\r\n\0]/u.test(argument)) {
      throw new Error("browser launch argument is invalid");
    }
    return argument;
  });
  if (validatedAdditional.length > 32) {
    throw new Error("too many browser launch arguments");
  }
  // Chromium honors only the last `--enable-features` switch, so an additional
  // one is folded into the managed switch instead of replacing it.
  const enabledFeatures = ["CDPScreenshotNewSurface"];
  const remainingAdditional = validatedAdditional.filter((argument) => {
    if (!argument.startsWith("--enable-features=")) return true;
    for (const feature of argument.slice("--enable-features=".length).split(",")) {
      if (feature && !enabledFeatures.includes(feature)) enabledFeatures.push(feature);
    }
    return false;
  });
  return [
    "--restore-last-session",
    // Compiled Chromium testing experiments can alter offscreen rendering.
    // Keep managed automation on the browser's deterministic default behavior.
    "--disable-field-trial-config",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    // Chromium's on-demand local AI model downloads (see
    // MANAGED_CHROME_DISABLED_FEATURES). Launches through the stderr wrapper
    // replace this switch with the complete list; the rest keep this one.
    "--disable-features=OptimizationGuideOnDeviceModel",
    // Chromium's free-disk-derived default can retain gigabytes per actor.
    // Bound disposable HTTP caching without limiting cookies or site storage.
    "--disk-cache-size=67108864",
    // Chromium reports navigator.webdriver=true whenever it is remotely
    // debugged. Managed browsers act for a signed-in person, and sites treat
    // that flag as a bot signal (rate-limited or refused logins).
    "--disable-blink-features=AutomationControlled",
    // Chromium's presentation-fenced screenshot path waits for the redraw to
    // be shown, which never happens for a tab another tab covers in its window
    // (headed or headless), so captures of background agent tabs stalled.
    // Copy a freshly repainted surface instead, without raising the browser or
    // changing the window's active tab.
    `--enable-features=${enabledFeatures.join(",")}`,
    platform === "linux" ? "--test-type" : null,
    // Linux machines that run managed browsers rarely have a GPU, and Chromium
    // turns WebGL off entirely on software rendering. Sites that need WebGL
    // (maps, editors, many bot challenges) then break, and a browser with no
    // WebGL context is itself a strong bot signal. Allow the host's software
    // OpenGL (Mesa llvmpipe) when the display provides GLX, and otherwise fall
    // back to Chromium's bundled SwiftShader. A real GPU is still preferred.
    platform === "linux" ? "--ignore-gpu-blocklist" : null,
    platform === "linux" ? "--enable-unsafe-swiftshader" : null,
    profileCryptoArgument,
    ...remainingAdditional,
  ].filter((value): value is string => value !== null);
}
