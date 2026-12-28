export class AgentBrowserCommandError extends Error {
  constructor(
    readonly code:
      | "invalid_response"
      | "driver_rejected"
      | "process_failed"
      | "timeout"
      | "aborted",
    message: string,
    readonly driverMessage: string | null = null,
  ) {
    super(message);
    this.name = "AgentBrowserCommandError";
  }
}

export type AgentBrowserRunOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
};

export type AgentBrowserJsonCommand = <T = unknown>(
  args: readonly string[],
  options?: AgentBrowserRunOptions,
) => Promise<T>;

export type ManagedBrowserRunnerOptions = {
  profileDirectory: string;
  headed: boolean;
  /** Run a headed managed browser without any native window. On a person's
   * own desktop a windowed managed browser shows up in front of them, takes
   * focus and joins the Dock; an offscreen browser is the same real browser
   * and profile in Chrome's new headless mode, presenting the host display's
   * geometry and an ordinary User-Agent. Supported on macOS, and on Linux
   * hosts without a graphical display, where no window can open. */
  offscreen?: boolean;
  browserExecutablePath?: string;
  /** macOS lifecycle-preserving background launcher. Defaults to the packaged
   * native helper discovered by browserd's parent agent. */
  browserLaunchHelperPath?: string;
  workingDirectory?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  /** Private launch authority. Only the proxy server reaches Chrome's argv;
   * its credentials stay in this process and answer the proxy's challenges
   * over CDP, never in argv, logs, or durable browser metadata. */
  proxyUrl?: string;
  launchArguments?: readonly string[];
  timezone?: string;
  /** Private completed launch receipt, checked again before attaching/launching. */
  recoverOwnedProcess?: OwnedManagedBrowserProcess;
  allowOwnedProcessLaunch?: boolean;
  /** Launch a managed Linux browser in its own transient systemd user scope
   * when a user service manager is reachable. Defaults to on; tests disable it
   * to exercise the plain launch. */
  systemdScope?: boolean;
  /** Launch a managed Linux browser in its own network namespace when the
   * machine supports it. Defaults to on; tests disable it to exercise the
   * plain launch. */
  networkIsolation?: boolean;
};

export type OwnedManagedBrowserProcess = {
  pid: number;
  birth: string;
  executablePath: string;
  profileDirectory: string;
  cdpEndpoint: string;
};

export type BrowserProfileCryptoPolicy =
  | "chromium_basic"
  | "chromium_mock_keychain"
  | "platform_bound";

export function browserProfileCryptoPolicy(platform: NodeJS.Platform): BrowserProfileCryptoPolicy {
  if (platform === "linux") return "chromium_basic";
  if (platform === "darwin") return "chromium_mock_keychain";
  return "platform_bound";
}

/** Credentials a managed browser's proxy route asks for. Chrome cannot take
 * them on its command line; the controller answers the proxy's challenges over
 * CDP instead. */
export type ManagedBrowserProxyCredentials = { username: string; password: string };

export type BrowserExit = {
  code: number | null;
  signal: NodeJS.Signals | null;
  error: string | null;
};

export type LaunchedBrowser = {
  /** The spawned process: Chrome itself, except for the macOS background
   * launcher, which stays alive for Chrome's whole lifetime. */
  pid: number;
  cdpUrl: string;
  exit: Promise<BrowserExit>;
  exited: BrowserExit | null;
};
