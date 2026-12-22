import type {
  MacSystemNameCatalog,
  ThisComputerErrorCode,
  ThisComputerPermissionId,
} from "@opengeni/sdk/this-computer";
import type { AgentPermissionId, AgentPlatform, parsePermissions } from "../agent-cli";

/** A failure the screens can explain in their own words; `message` stays plain English. */
export class ThisComputerError extends Error {
  constructor(
    readonly code: ThisComputerErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ThisComputerError";
  }
}

export interface ThisComputerDeps {
  platform: AgentPlatform;
  /** The processor, as Node names it (`arm64`, `x64`). */
  arch: string;
  home: string;
  env: Record<string, string | undefined>;
  /** The agent releases' minisign public key (the `RW…` line); downloads must carry its signature. */
  agentSigningKey: string;
  /** Fetches with the app's network stack (proxies, certificates), following redirects. */
  fetch(url: string): Promise<Response>;
  /** The app's own data folder, for its small state file. */
  dataDir: string;
  /**
   * The system's preferred languages, most preferred first (Electron's
   * `app.getPreferredSystemLanguages()`), so screens can quote what the
   * system calls things in its own language. English names when absent.
   */
  systemLanguages?(): readonly string[];
  /**
   * What macOS calls things in the languages the app translates for (see
   * `macSystemNames`). English is built in.
   */
  systemNames?: MacSystemNameCatalog;
  /** Where the agent's log goes. */
  logDir: string;
  /**
   * Where the app keeps the agent it runs. By default the place the
   * command-line installer uses, so there is one agent per person. An app
   * that keeps its own agent apart from any other passes its own path.
   */
  agentPath?: string;
  /**
   * `agentPath` ships inside the app (e.g. a store package, where the app
   * can't run code it downloads): it is never downloaded and updates with the
   * app instead.
   */
  bundledAgent?: boolean;
  /**
   * The agent's own config folder (its machine identity and connections).
   * By default the agent's usual one; an app with its own agent passes its own.
   */
  agentConfigDir?: string;
  /**
   * Reuse a separately installed agent through its existing service. Default
   * true; an isolated app with its own agent leaves other agents alone.
   */
  adoptStandaloneAgent?: boolean;
  /**
   * On macOS, once the app has adopted an agent that runs as a background
   * service (e.g. set up from the web app's install command), run that same
   * agent as the app's own helper instead: the system then attributes its
   * screen and input permissions to the app, so one set of grants covers the
   * app and computer use. Same agent, same connections and registration; the
   * service is turned off, not removed, and is turned back on if the app's
   * helper doesn't start. Only for an app that keeps running in the
   * background and opens at login while this computer is in use. Default false.
   */
  hostServiceAgent?: boolean;
  /** How long a newly hosted agent must stay up to count as started. */
  hostedSettleMs?: number;
  /**
   * Read the enrolled machine as the server lists it, never a child-process
   * TCC probe. Resolve null only when the server answered and doesn't list
   * this enrollment (it was removed there); reject when it couldn't be read
   * (offline, signed out, a server error), so the screens can tell those apart.
   */
  readMachine?(
    accountId: string,
    baseUrl: string,
    workspaceId: string,
    enrollmentId: string,
  ): Promise<{
    online: boolean;
    screenControl: boolean;
    permissions: Partial<Record<AgentPermissionId, boolean>> | null;
  } | null>;
  enableScreenControl?(accountId: string, workspaceId: string, enrollmentId: string): Promise<void>;
  /**
   * Let the Opengeni Browser Chrome extension reach this agent, so agents can
   * work in the person's own Chrome. Default true. An app whose people don't
   * use that extension turns it off: its agent then leaves the extension to
   * any other agent on the computer.
   */
  browserExtension?: boolean;
  /**
   * IDs of the app's own Chrome extensions (branded builds of Opengeni
   * Browser). A hosted agent registers these instead of Opengeni Browser.
   * Each is Chrome's 32-letter extension ID. Ignored when `browserExtension`
   * is false.
   */
  browserExtensionIds?: readonly string[];
  /**
   * What the person lets the app's agent do on this computer, read every time
   * the agent starts. `screenControl: false` starts it without the screen (no
   * capture, no input, no question to the system); `browserExtension: false`
   * removes its Chrome extension bridge. Absent: both on. Call
   * `agentSwitchesChanged` after a change. A separately installed agent
   * service isn't started by the app, so these don't reach it.
   */
  agentSwitches?(): { screenControl: boolean; browserExtension: boolean };
  /** A single-use personal enroll token for the account's workspace. */
  mintEnrollToken(accountId: string, workspaceId: string, screenControl: boolean): Promise<string>;
  /**
   * Lets the account's agents use this computer (its enrollment) in their
   * chats in the workspace, without asking again in every chat.
   */
  allowAgents(accountId: string, workspaceId: string, enrollmentId: string): Promise<void>;
  /**
   * Takes back what `allowAgents` gave in one workspace, while other
   * workspaces keep using this computer. Without it, turning the computer off
   * in one workspace disconnects it everywhere.
   */
  disallowAgents?(accountId: string, workspaceId: string, enrollmentId: string): Promise<void>;
  /**
   * After this computer is disconnected from a workspace, remove it there too,
   * so it stops showing as an offline machine. Optional.
   */
  forgetComputer?(accountId: string, workspaceId: string, enrollmentId: string): Promise<void>;
  /** Opens a page of the system settings, e.g. one Privacy & Security list. */
  openSystemSettings(url: string): void;
  /**
   * The person was sent to System Settings to allow one permission: the app
   * can show its guide beside it. Called with null once it is allowed
   * (`granted`) or no longer being waited for.
   */
  onGuidePermission?(id: ThisComputerPermissionId | null, granted?: boolean): void;
  /** @deprecated Installations are never removed by desktop setup. */
  trash?(path: string): Promise<void>;
  /**
   * @deprecated Existing signing identities and grants are preserved; never called.
   */
  onScreenControlHandedOver?(): void;
  onChange(): void;
}

/** What the app remembers about this computer between launches. */
export interface ComputerState {
  /** The person explicitly enabled this computer in the desktop app. */
  adopted: boolean;
  management: "app" | "service";
  /** Persisted before download so a failed enrollment can be retried after relaunch. */
  appInstalled: boolean;
  /** The person paused this computer; the agent stays stopped until they resume. */
  paused: boolean;
  /** Screen control was asked for, so its permissions are part of setting up. */
  screenControl: boolean;
  /** Permissions whose system prompt has been shown; asking again opens System Settings. */
  requested: ThisComputerPermissionId[];
  /**
   * The app set itself to open at login because this computer is connected.
   * Remembered so it happens once per connection: someone who then turns it
   * off in the system's settings keeps it off.
   */
  openAtLogin: boolean;
  /** Setting up began and some permission is still to be allowed. */
  setupPending: boolean;
  /**
   * Workspaces that use a connection made from another workspace, by server
   * and workspace: the person's own computer serves every workspace they
   * belong to on that server, so connecting there only allows their agents.
   * The value is the connection's enrollment.
   */
  alsoIn: Record<string, string>;
  /**
   * Workspaces the computer was connected from and then turned off in while
   * other workspaces still use it, by server and workspace.
   */
  turnedOff: string[];
  /**
   * The binary of an agent that ran as a background service and that the app
   * now runs as its own helper instead (see `hostServiceAgent`); its service
   * stays turned off. Null otherwise.
   */
  hostedService: string | null;
  /** When permissions were last asked for (ms), so only a recent ask continues after a relaunch. */
  askedAt: number;
  /**
   * The account each enrollment belongs to, as far as known: the one that
   * made it, or the first whose Machines view listed it. Another account's
   * view may not list it (enrollments are the person's own), so only its
   * owner's view can say it was removed.
   */
  owners: Record<string, string>;
}

export type Permissions = ReturnType<typeof parsePermissions>;

/** What `readMachine` resolves with when the server lists the machine. */
export type ListedMachine = NonNullable<
  Awaited<ReturnType<NonNullable<ThisComputerDeps["readMachine"]>>>
>;
