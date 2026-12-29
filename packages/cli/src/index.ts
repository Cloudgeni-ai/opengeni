import { ORG_AGENT_KEY_PATTERN } from "@opengeni/contracts/organization-agents";
import packageManifest from "../package.json" with { type: "json" };
import { deployAgents, exportAgent } from "./agents";
import { DEFAULT_OPENGENI_BASE_URL, type FetchLike } from "./api";
import { parseWorkspaceIds, runAvailability } from "./availability";
import { type ConnectDeps, nodeConnectDeps, parseClients, runConnect } from "./connect";

export {
  type LoadedAgentFile,
  loadAgentDirectory,
  loadAgentFile,
  orgAgentConfigHash,
} from "./agent-files";
export { type DeployResult, renderAgentFile } from "./agents";
export {
  CONNECT_CLIENTS,
  type ConnectClient,
  type ConnectDeps,
  OPENGENI_CONNECT_SKILL,
  mcpServerUrl,
  runConnect,
} from "./connect";
export { CliApiError, DEFAULT_OPENGENI_BASE_URL, type FetchLike } from "./api";

/** npm package name of the Opengeni command-line interface. */
export const OPENGENI_CLI_PACKAGE_NAME = "opengeni" as const;

/** Version of this command-line interface (the Opengeni lockstep release). */
export const OPENGENI_CLI_VERSION: string = packageManifest.version;

/**
 * Where the command-line interface writes its output, plus optional overrides
 * (environment, working directory, fetch) for programmatic use and tests.
 */
export type CliIo = {
  stdout(text: string): void;
  stderr(text: string): void;
  env?: Readonly<Record<string, string | undefined>>;
  cwd?: string;
  fetch?: FetchLike;
  /** Filesystem and process access for `opengeni connect` (tests inject fakes). */
  connectDeps?: ConnectDeps;
  /** Waits between retries after a concurrent edit (tests inject an instant one). */
  sleep?: (ms: number) => Promise<void>;
};

/** Exit codes returned by {@link runCli}. */
export const CLI_EXIT = {
  ok: 0,
  /** A usage error, invalid agent files, or a failed deploy. */
  usage: 1,
  failed: 1,
} as const;

const USAGE = `Usage: opengeni <command> [options]

Commands:
  connect                    Add Opengeni to the coding agents on this computer
                             (Claude Code, Codex, Cursor, VS Code with Copilot)
    --client <list>          claude, codex, cursor, vscode, or all (the ones installed, the default)
    --no-skill               Don't install the short opengeni skill
    --no-sign-in             Don't start sign-in where the agent's command can
  agents deploy [dir]        Deploy agents/<key>.yaml files to an organization (default dir: agents)
    --dry-run                Show the change against the published version without saving
    --publish                Publish the deployed versions
    --move-running-chats     With --publish, also move running chats to the new versions
    --workspace <id>         Also make every deployed agent available in this team workspace
                             (repeatable, or comma-separated); adds only, never removes
    --json                   Print the results as JSON
  agents export <key>        Print an agent as YAML
    --out <dir>              Write <key>.yaml (and <key>.md for long instructions) to <dir>
  agents enable <key>...     Make agents available in team workspaces (the agent's Available in
                             list in Console)
    --workspace <id>         A workspace id (repeatable, or comma-separated); required
    --dry-run                Show what would change without saving
    --json                   Print the results as JSON
  agents disable <key>...    Stop agents being available in the given team workspaces
    --workspace <id>         A workspace id (repeatable, or comma-separated); required
    --dry-run, --json        As for enable

Options:
  --organization <id>        Organization id (default: OPENGENI_ORGANIZATION_ID)
  --base-url <url>           API URL (default: OPENGENI_BASE_URL or ${DEFAULT_OPENGENI_BASE_URL})
  -h, --help                 Show this help
  -v, --version              Show the installed version

Environment:
  OPENGENI_API_KEY           Organization API key (agents commands only): agents:manage to deploy
                             (also with --dry-run), enable and disable; agents:read for export,
                             the dry-run diff, enable, disable and --workspace
`;

const processIo: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

function isHelp(argument: string | undefined): boolean {
  return argument === "--help" || argument === "-h" || argument === "help";
}

const BOOLEAN_FLAGS = new Set([
  "dry-run",
  "publish",
  "move-running-chats",
  "json",
  "help",
  "no-skill",
  "no-sign-in",
]);
const VALUE_FLAGS = new Set(["organization", "base-url", "out", "client"]);
/** Value flags that may be given more than once; every value is kept, in order. */
const LIST_FLAGS = new Set(["workspace"]);

type ParsedArgs = {
  positionals: string[];
  flags: Map<string, string | true>;
  lists: Map<string, string[]>;
  errors: string[];
};

function parseArgs(argv: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = { positionals: [], flags: new Map(), lists: new Map(), errors: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "-h") {
      parsed.flags.set("help", true);
      continue;
    }
    if (!argument.startsWith("--") || argument === "--") {
      if (argument !== "--") parsed.positionals.push(argument);
      continue;
    }
    const [name, inline] = argument.slice(2).split(/=(.*)/su, 2) as [string, string | undefined];
    if (BOOLEAN_FLAGS.has(name)) {
      if (inline === undefined) parsed.flags.set(name, true);
      else if (inline === "true" || inline === "false") {
        if (inline === "true") parsed.flags.set(name, true);
      } else parsed.errors.push(`--${name} takes no value.`);
      continue;
    }
    if (VALUE_FLAGS.has(name) || LIST_FLAGS.has(name)) {
      const value = inline ?? argv[index + 1];
      if (value === undefined || (inline === undefined && value.startsWith("--"))) {
        parsed.errors.push(`--${name} needs a value.`);
        continue;
      }
      if (inline === undefined) index += 1;
      if (LIST_FLAGS.has(name)) parsed.lists.set(name, [...(parsed.lists.get(name) ?? []), value]);
      else parsed.flags.set(name, value);
      continue;
    }
    parsed.errors.push(`unknown option --${name}.`);
  }
  return parsed;
}

function nonEmpty(value: string | true | undefined): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * Run the `opengeni` command with its arguments (without the runtime and
 * script path) and resolve to the process exit code.
 */
export async function runCli(argv: readonly string[], io: CliIo = processIo): Promise<number> {
  const [command, subcommand] = argv;
  if (command === undefined || isHelp(command)) {
    io.stdout(USAGE);
    return CLI_EXIT.ok;
  }
  if (command === "--version" || command === "-v" || command === "version") {
    io.stdout(`${OPENGENI_CLI_VERSION}\n`);
    return CLI_EXIT.ok;
  }
  if (command === "connect") return runConnectCommand(argv.slice(1), io);
  if (command !== "agents") {
    io.stderr(`Unknown command: opengeni ${command}\n\n`);
    io.stderr(USAGE);
    return CLI_EXIT.usage;
  }
  if (isHelp(subcommand)) {
    io.stdout(USAGE);
    return CLI_EXIT.ok;
  }
  if (
    subcommand !== "deploy" &&
    subcommand !== "export" &&
    subcommand !== "enable" &&
    subcommand !== "disable"
  ) {
    io.stderr(
      subcommand === undefined
        ? "opengeni agents needs a subcommand.\n\n"
        : `Unknown command: opengeni agents ${subcommand}\n\n`,
    );
    io.stderr(USAGE);
    return CLI_EXIT.usage;
  }
  const args = parseArgs(argv.slice(2));
  if (args.flags.has("help")) {
    io.stdout(USAGE);
    return CLI_EXIT.ok;
  }
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  if (subcommand === "deploy" && args.positionals.length > 1) {
    args.errors.push(`expected one directory, got ${args.positionals.length}.`);
  }
  if (subcommand === "export" && args.positionals.length !== 1) {
    args.errors.push("expected the agent key: opengeni agents export <key>.");
  }
  if (subcommand === "deploy" && args.flags.has("out"))
    args.errors.push("--out is only for agents export.");
  const availability = subcommand === "enable" || subcommand === "disable";
  if (availability) {
    if (args.positionals.length === 0) {
      args.errors.push(
        `expected an agent key: opengeni agents ${subcommand} <key> --workspace <id>.`,
      );
    }
    for (const key of args.positionals) {
      if (!ORG_AGENT_KEY_PATTERN.test(key)) {
        args.errors.push(
          `'${key.slice(0, 80)}' is not an agent key (lowercase letters, digits, - and _).`,
        );
      }
    }
    for (const flag of ["publish", "move-running-chats", "out"]) {
      if (args.flags.has(flag))
        args.errors.push(`--${flag} is not an option of agents ${subcommand}.`);
    }
  }
  if (subcommand === "export" && args.lists.has("workspace"))
    args.errors.push("--workspace is not an option of agents export.");
  const workspaces = parseWorkspaceIds(args.lists.get("workspace") ?? []);
  args.errors.push(...workspaces.errors);
  if (availability && workspaces.ids.length === 0 && workspaces.errors.length === 0) {
    args.errors.push(`opengeni agents ${subcommand} needs at least one --workspace <id>.`);
  }
  if (args.flags.has("move-running-chats") && !args.flags.has("publish")) {
    io.stderr("warning: --move-running-chats has no effect without --publish.\n");
  }
  const apiKey = nonEmpty(env.OPENGENI_API_KEY);
  const organizationId =
    nonEmpty(args.flags.get("organization")) ?? nonEmpty(env.OPENGENI_ORGANIZATION_ID);
  const baseUrl =
    nonEmpty(args.flags.get("base-url")) ??
    nonEmpty(env.OPENGENI_BASE_URL) ??
    DEFAULT_OPENGENI_BASE_URL;
  if (!apiKey)
    args.errors.push(
      "set OPENGENI_API_KEY to an organization API key (agents:manage to deploy, also with --dry-run, enable and disable; agents:read for export, the dry-run diff, enable, disable and --workspace).",
    );
  if (!organizationId)
    args.errors.push("set OPENGENI_ORGANIZATION_ID or pass --organization <id>.");
  if (args.errors.length > 0) {
    for (const error of args.errors) io.stderr(`error: ${error}\n`);
    io.stderr("Run opengeni --help for usage.\n");
    return CLI_EXIT.usage;
  }
  const api = {
    baseUrl,
    apiKey: apiKey!,
    fetch: io.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init)),
    userAgent: `opengeni-cli/${OPENGENI_CLI_VERSION}`,
  };
  if (subcommand === "export") {
    return await exportAgent(
      api,
      {
        key: args.positionals[0]!,
        organizationId: organizationId!,
        outDirectory: nonEmpty(args.flags.get("out")),
        cwd,
      },
      io,
    );
  }
  if (availability) {
    return await runAvailability(
      api,
      {
        organizationId: organizationId!,
        keys: [...new Set(args.positionals)],
        change: subcommand,
        workspaceIds: workspaces.ids,
        dryRun: args.flags.has("dry-run"),
        json: args.flags.has("json"),
        ...(io.sleep ? { sleep: io.sleep } : {}),
      },
      io,
    );
  }
  const { exitCode } = await deployAgents(
    api,
    {
      directory: args.positionals[0] ?? "agents",
      organizationId: organizationId!,
      publish: args.flags.has("publish"),
      moveRunningChats: args.flags.has("move-running-chats"),
      dryRun: args.flags.has("dry-run"),
      json: args.flags.has("json"),
      cwd,
      workspaceIds: workspaces.ids,
      ...(io.sleep ? { sleep: io.sleep } : {}),
    },
    io,
  );
  return exitCode;
}

function runConnectCommand(argv: readonly string[], io: CliIo): number {
  const args = parseArgs(argv);
  if (args.flags.has("help")) {
    io.stdout(USAGE);
    return CLI_EXIT.ok;
  }
  const env = io.env ?? process.env;
  for (const flag of ["dry-run", "publish", "move-running-chats", "json", "organization", "out"]) {
    if (args.flags.has(flag)) args.errors.push(`--${flag} is not an option of connect.`);
  }
  if (args.lists.has("workspace")) args.errors.push("--workspace is not an option of connect.");
  if (args.positionals.length > 0) args.errors.push(`unexpected argument ${args.positionals[0]}.`);
  const clients = parseClients(nonEmpty(args.flags.get("client")));
  if (typeof clients === "object" && "error" in clients) args.errors.push(clients.error);
  if (args.errors.length > 0) {
    for (const error of args.errors) io.stderr(`error: ${error}\n`);
    io.stderr("Run opengeni --help for usage.\n");
    return CLI_EXIT.usage;
  }
  const baseUrl =
    nonEmpty(args.flags.get("base-url")) ??
    nonEmpty(env.OPENGENI_BASE_URL) ??
    DEFAULT_OPENGENI_BASE_URL;
  return runConnect(
    io.connectDeps ?? nodeConnectDeps(env),
    {
      baseUrl,
      clients: clients as Exclude<typeof clients, { error: string }>,
      skill: !args.flags.has("no-skill"),
      signIn: !args.flags.has("no-sign-in"),
    },
    io,
  );
}
