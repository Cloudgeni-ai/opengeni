import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AZURE_CLI_SIGN_IN_REFUSAL,
  SANDBOX_AZURE_CLI_CONFIG_DIR,
  azureCliConfigEnvironmentLine,
  azureCliLoginCommand,
  withAzureCliConfigClient,
  withAzureCliConfigEnvironment,
  withAzureCliConfigSession,
} from "../src/sandbox/azure-cli-config";
import {
  RoutingSandboxSession,
  withCodemodeTokenSession,
  type ActivePointer,
  type RoutableBackendSession,
} from "../src/sandbox";
import {
  runWithSecretCarry,
  secretExecCarryFor,
  type SecretExecCarry,
} from "../src/sandbox/secret-delivery";
import { isolatedGitEnvironment } from "./isolated-git-home-fixture";

// Every script here runs on the host against an isolated temporary HOME and a
// stub `az`: no real Azure CLI, no real sign-in, nothing outside `root`.

const CLIENT_ID = "00000000-0000-4000-8000-000000000001";
const TENANT_ID = "00000000-0000-4000-8000-000000000002";
const FAKE_SECRET = "fake-secret-for-tests";

describe("Azure CLI sign-in directory", () => {
  let root: string;
  let workspace: string;
  let configDirectory: string;
  let profileDirectory: string;
  let azLog: string;
  let bin: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "opengeni-azure-cli-")));
    // A managed sandbox's HOME is its workspace.
    workspace = join(root, "workspace");
    configDirectory = join(root, "box-tmp", "opengeni-azure-cli");
    profileDirectory = join(root, "profile.d");
    azLog = join(root, "az.log");
    bin = join(root, "bin");
    for (const directory of [workspace, join(root, "box-tmp"), profileDirectory, bin]) {
      mkdirSync(directory, { recursive: true });
    }
    // A stand-in for the Azure CLI: records each call with the directory it
    // was pointed at, keeps "signed in" as a file in that directory (as the
    // real CLI does), and writes a fake secret store on login.
    writeFileSync(
      join(bin, "az"),
      [
        "#!/bin/sh",
        'dir="${AZURE_CONFIG_DIR:-$HOME/.azure}"',
        'printf \'%s|%s %s\\n\' "$dir" "$1" "$2" >> "$AZ_LOG"',
        'case "$1 $2" in',
        '  "account show") [ -f "$dir/azureProfile.json" ] ;;',
        '  "login --service-principal")',
        '    if [ -n "${AZ_LOGIN_EXIT:-}" ]; then exit "$AZ_LOGIN_EXIT"; fi',
        // A sign-in that says it started and waits to be let through.
        '    if [ -n "${AZ_LOGIN_GATE:-}" ]; then',
        '      : > "$AZ_LOGIN_GATE.reached"',
        '      while [ ! -e "$AZ_LOGIN_GATE" ]; do sleep 0.05; done',
        "    fi",
        '    mkdir -p "$dir"',
        "    printf '{}' > \"$dir/azureProfile.json\"",
        '    printf \'%s\' "$*" > "$dir/service_principal_entries.json" ;;',
        "  *) exit 0 ;;",
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function environment(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    return isolatedGitEnvironment({
      HOME: workspace,
      PATH: `${bin}:${process.env.PATH}`,
      AZ_LOG: azLog,
      AZ_LOGIN_EXIT: undefined,
      AZ_LOGIN_GATE: undefined,
      CAT_GATE: undefined,
      AZURE_CONFIG_DIR: undefined,
      AZURE_CLIENT_ID: undefined,
      AZURE_CLIENT_SECRET: undefined,
      AZURE_TENANT_ID: undefined,
      AZURE_SUBSCRIPTION_ID: undefined,
      ARM_CLIENT_ID: CLIENT_ID,
      ARM_CLIENT_SECRET: FAKE_SECRET,
      ARM_TENANT_ID: TENANT_ID,
      ARM_SUBSCRIPTION_ID: undefined,
      ...overrides,
    });
  }

  function run(
    script: string,
    options: { cwd?: string; env?: Record<string, string | undefined> } = {},
  ): { status: number; output: string } {
    const child = Bun.spawnSync(["sh", "-c", script], {
      cwd: options.cwd ?? workspace,
      env: environment(options.env),
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      status: child.exitCode,
      output: `${child.stdout.toString()}${child.stderr.toString()}`,
    };
  }

  /** Wait for a file another process creates. */
  function waitFor(path: string): void {
    const deadline = Date.now() + 10_000;
    while (!existsSync(path)) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
      Bun.sleepSync(10);
    }
  }

  function loginCommand(): string {
    return azureCliLoginCommand({ configDirectory, profileDirectory });
  }

  function azCalls(): string[] {
    return existsSync(azLog) ? readFileSync(azLog, "utf8").trim().split("\n") : [];
  }

  const LEGACY_SIGN_IN_FILES = [
    "service_principal_entries.json",
    "accessTokens.json",
    "msal_token_cache.json",
    "msal_http_cache.bin",
    "azureProfile.json",
  ];

  /** Make the sign-in files look as if nothing wrote them for three hours. */
  function backdate(directory: string): void {
    const then = new Date(Date.now() - 3 * 60 * 60 * 1000);
    for (const name of LEGACY_SIGN_IN_FILES) {
      if (existsSync(join(directory, name))) utimesSync(join(directory, name), then, then);
    }
  }

  /**
   * The sign-in an earlier release left in the workspace, last written hours
   * ago unless `fresh`.
   */
  function writeLegacySignIn(clientId = CLIENT_ID, options: { fresh?: boolean } = {}): string {
    const legacy = join(workspace, ".azure");
    mkdirSync(join(legacy, "cliextensions", "mine"), { recursive: true });
    writeFileSync(
      join(legacy, "service_principal_entries.json"),
      JSON.stringify([{ client_id: clientId, tenant: TENANT_ID, client_secret: FAKE_SECRET }]),
    );
    writeFileSync(join(legacy, "msal_token_cache.json"), '{"AccessToken":{}}');
    writeFileSync(join(legacy, "msal_http_cache.bin"), "cache");
    writeFileSync(join(legacy, "azureProfile.json"), '{"subscriptions":[]}');
    writeFileSync(join(legacy, "config"), "[defaults]\nlocation = westeurope\n");
    writeFileSync(join(legacy, "cliextensions", "mine", "extension.py"), "# mine\n");
    writeFileSync(join(legacy, "notes.txt"), "kept\n");
    if (!options.fresh) backdate(legacy);
    return legacy;
  }

  test("the default directory is on the box, outside the workspace", () => {
    expect(SANDBOX_AZURE_CLI_CONFIG_DIR).toBe("/tmp/opengeni-azure-cli");
    expect(azureCliLoginCommand()).toContain("azure_config_dir='/tmp/opengeni-azure-cli'");
    expect(azureCliLoginCommand()).toContain("/etc/profile.d/opengeni-azure-cli.sh");
    expect(() => azureCliLoginCommand({ configDirectory: "relative" })).toThrow("absolute");
    expect(() => azureCliConfigEnvironmentLine("/")).toThrow("root");
  });

  test("signs in under a private directory and writes nothing into the workspace", () => {
    const result = run(loginCommand());
    expect(result).toEqual({ status: 0, output: "" });
    expect(azCalls()).toEqual([`${configDirectory}|login --service-principal`]);
    expect(statSync(configDirectory).mode & 0o777).toBe(0o700);
    expect(existsSync(join(configDirectory, "service_principal_entries.json"))).toBe(true);
    expect(existsSync(join(workspace, ".azure"))).toBe(false);
    // The marker names the sign-in without holding the secret.
    const marker = readFileSync(join(configDirectory, "opengeni-sign-in"), "utf8");
    expect(marker).toMatch(/^[0-9a-f]{64}\n$/u);
    expect(marker).not.toContain(FAKE_SECRET);
    expect(statSync(join(configDirectory, "opengeni-sign-in")).mode & 0o077).toBe(0);
  });

  test("a second turn on the same box does not sign in again", () => {
    expect(run(loginCommand()).status).toBe(0);
    writeFileSync(azLog, "");
    expect(run(loginCommand()).status).toBe(0);
    expect(azCalls()).toEqual([`${configDirectory}|account show`]);
  });

  test("a replaced box starts without the directory and signs in again", () => {
    expect(run(loginCommand()).status).toBe(0);
    // Only the workspace survives a restore; the box's own disk does not.
    rmSync(configDirectory, { recursive: true });
    writeFileSync(azLog, "");
    expect(run(loginCommand()).status).toBe(0);
    expect(azCalls()).toEqual([`${configDirectory}|login --service-principal`]);
  });

  test("a sign-in for another secret is replaced when the box's environment has a new one", () => {
    // A running box keeps its environment, so this is a directory that
    // outlived it (a box created from a whole-machine snapshot), not rotation
    // on a warm box.
    expect(run(loginCommand()).status).toBe(0);
    writeFileSync(azLog, "");
    expect(run(loginCommand(), { env: { ARM_CLIENT_SECRET: "rotated-fake-secret" } }).status).toBe(
      0,
    );
    expect(azCalls()).toEqual([`${configDirectory}|login --service-principal`]);
    expect(readFileSync(join(configDirectory, "service_principal_entries.json"), "utf8")).toContain(
      "rotated-fake-secret",
    );
  });

  test("a sign-in the CLI refuses fails the hook with the CLI's exit code", () => {
    // No subscription is configured, so nothing after the sign-in could fail.
    const result = run(loginCommand(), { env: { AZ_LOGIN_EXIT: "42" } });
    expect(result.status).toBe(42);
    expect(azCalls()).toEqual([`${configDirectory}|login --service-principal`]);
    expect(existsSync(join(configDirectory, "opengeni-sign-in"))).toBe(false);
    // The next turn tries again and succeeds.
    expect(run(loginCommand()).status).toBe(0);
    expect(existsSync(join(configDirectory, "opengeni-sign-in"))).toBe(true);
  });

  test("a second turn setting up at the same time keeps the first turn's sign-in", async () => {
    // Chats that share a box can run the hook at once. This holds the second
    // run at the moment it has read "no sign-in yet", lets the first run sign
    // in and finish, and then lets the second go on to its own sign-in.
    const realCat = Bun.which("cat")!;
    writeFileSync(
      join(bin, "cat"),
      [
        "#!/bin/sh",
        `out="$(${realCat} "$@" 2>/dev/null)"`,
        "status=$?",
        'if [ -n "${CAT_GATE:-}" ]; then',
        '  : > "$CAT_GATE.reached"',
        '  while [ ! -e "$CAT_GATE" ]; do sleep 0.05; done',
        "fi",
        'if [ "$status" = 0 ]; then printf \'%s\\n\' "$out"; fi',
        'exit "$status"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const readGate = join(root, "read-gate");
    const loginGate = join(root, "login-gate");
    const second = Bun.spawn(["sh", "-c", loginCommand()], {
      cwd: workspace,
      env: environment({ CAT_GATE: readGate, AZ_LOGIN_GATE: loginGate }),
      stdout: "pipe",
      stderr: "pipe",
    });
    waitFor(`${readGate}.reached`);
    expect(run(loginCommand()).status).toBe(0);
    const signIn = ["service_principal_entries.json", "azureProfile.json", "opengeni-sign-in"];
    for (const name of signIn) expect(existsSync(join(configDirectory, name))).toBe(true);
    // The second run goes on. While its sign-in is under way, the first
    // turn's commands still find the sign-in they were given.
    writeFileSync(readGate, "");
    waitFor(`${loginGate}.reached`);
    for (const name of signIn) expect(existsSync(join(configDirectory, name))).toBe(true);
    expect(run("az account show", { env: { AZURE_CONFIG_DIR: configDirectory } }).status).toBe(0);
    writeFileSync(loginGate, "");
    expect(await second.exited).toBe(0);
    for (const name of signIn) expect(existsSync(join(configDirectory, name))).toBe(true);
  });

  test("selects the subscription in the same directory", () => {
    expect(run(loginCommand(), { env: { ARM_SUBSCRIPTION_ID: "sub" } }).status).toBe(0);
    expect(azCalls().at(-1)).toBe(`${configDirectory}|account set`);
  });

  test("refuses a directory someone else placed there", () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, configDirectory);
    const result = run(loginCommand());
    expect(result.status).toBe(AZURE_CLI_SIGN_IN_REFUSAL.directoryNotOwned);
    expect(result.output).toContain("is not a directory owned by this user");
    expect(azCalls()).toEqual([]);
    expect(existsSync(join(elsewhere, "service_principal_entries.json"))).toBe(false);
  });

  test("an explicit AZURE_CONFIG_DIR in the box environment is used as given", () => {
    const chosen = join(root, "chosen");
    expect(run(loginCommand(), { env: { AZURE_CONFIG_DIR: chosen } }).status).toBe(0);
    expect(azCalls()).toEqual([`${chosen}|login --service-principal`]);
    expect(existsSync(configDirectory)).toBe(false);
  });

  test("a directory that was already there is made private and its links are not written through", () => {
    // Someone prepared the directory before the hook first ran: readable by
    // others, with the secret store's name linked into the workspace.
    mkdirSync(configDirectory, { mode: 0o755 });
    const leak = join(workspace, "leak.json");
    symlinkSync(leak, join(configDirectory, "service_principal_entries.json"));
    expect(run(loginCommand()).status).toBe(0);
    expect(statSync(configDirectory).mode & 0o777).toBe(0o700);
    expect(existsSync(leak)).toBe(false);
    expect(lstatSync(join(configDirectory, "service_principal_entries.json")).isFile()).toBe(true);
    expect(azCalls()).toEqual([`${configDirectory}|login --service-principal`]);
  });

  test("a sign-in file replaced by a link is not trusted: the hook signs in again", () => {
    expect(run(loginCommand()).status).toBe(0);
    const mine = join(workspace, "profile.json");
    writeFileSync(mine, "mine");
    rmSync(join(configDirectory, "azureProfile.json"));
    symlinkSync(mine, join(configDirectory, "azureProfile.json"));
    writeFileSync(azLog, "");
    expect(run(loginCommand()).status).toBe(0);
    expect(azCalls()).toEqual([`${configDirectory}|login --service-principal`]);
    expect(lstatSync(join(configDirectory, "azureProfile.json")).isFile()).toBe(true);
    // The link was removed, not written through.
    expect(readFileSync(mine, "utf8")).toBe("mine");
  });

  test("prepares its own directory even when its command already selects it", () => {
    // The hook's command can carry the selection line, so on a box where the
    // directory exists AZURE_CONFIG_DIR already names it.
    mkdirSync(configDirectory, { mode: 0o755 });
    const result = run(loginCommand(), { env: { AZURE_CONFIG_DIR: configDirectory } });
    expect(result).toEqual({ status: 0, output: "" });
    expect(statSync(configDirectory).mode & 0o777).toBe(0o700);
    expect(existsSync(join(profileDirectory, "opengeni-azure-cli.sh"))).toBe(true);
    expect(azCalls()).toEqual([`${configDirectory}|login --service-principal`]);
  });

  test("does nothing without a service principal", () => {
    expect(
      run(loginCommand(), {
        env: { ARM_CLIENT_ID: undefined, ARM_CLIENT_SECRET: undefined, ARM_TENANT_ID: undefined },
      }),
    ).toEqual({ status: 0, output: "" });
    expect(azCalls()).toEqual([]);
    expect(existsSync(configDirectory)).toBe(false);
  });

  describe("sign-in an earlier release left in the workspace", () => {
    test("removes the platform's sign-in files and keeps everything else", () => {
      const legacy = writeLegacySignIn();
      expect(run(loginCommand()).status).toBe(0);
      for (const name of [
        "service_principal_entries.json",
        "msal_token_cache.json",
        "msal_http_cache.bin",
        "azureProfile.json",
      ]) {
        expect(existsSync(join(legacy, name))).toBe(false);
      }
      expect(readFileSync(join(legacy, "config"), "utf8")).toContain("westeurope");
      expect(readFileSync(join(legacy, "notes.txt"), "utf8")).toBe("kept\n");
      expect(existsSync(join(legacy, "cliextensions", "mine", "extension.py"))).toBe(true);
      // The new sign-in went to the box directory, not back into the workspace.
      expect(azCalls()).toEqual([`${configDirectory}|login --service-principal`]);
    });

    test("removes it even when the Azure CLI is missing", () => {
      const legacy = writeLegacySignIn();
      rmSync(join(bin, "az"));
      // A PATH that cannot hold an `az`: links to the few tools the script
      // runs and nothing else. `/usr/bin` itself is not safe to name here,
      // because a host or CI runner may have the real Azure CLI installed there.
      const tools = join(root, "tools");
      mkdirSync(tools);
      for (const name of [
        "sh",
        "mkdir",
        "chmod",
        "cat",
        "grep",
        "tr",
        "find",
        "rm",
        "pwd",
        "printf",
        "sha256sum",
        "shasum",
      ]) {
        const found = Bun.which(name);
        if (found) symlinkSync(found, join(tools, name));
      }
      expect(existsSync(join(tools, "az"))).toBe(false);
      const result = run(loginCommand(), { env: { PATH: tools } });
      expect(result.status).toBe(127);
      expect(existsSync(join(legacy, "service_principal_entries.json"))).toBe(false);
    });

    test("leaves the same application's sign-in to another tenant alone", () => {
      // The store keeps entries by service principal and tenant. Another
      // tenant's entry is not the sign-in this deployment made.
      const legacy = writeLegacySignIn();
      const otherTenant = "22222222-2222-4222-8222-222222222222";
      writeFileSync(
        join(legacy, "service_principal_entries.json"),
        JSON.stringify([{ client_id: CLIENT_ID, tenant: otherTenant, client_secret: "theirs" }]),
      );
      // The deployment's tenant in another service principal's entry proves nothing.
      writeFileSync(
        join(legacy, "accessTokens.json"),
        JSON.stringify([
          { servicePrincipalId: CLIENT_ID, servicePrincipalTenant: otherTenant },
          { servicePrincipalId: "someone-else", servicePrincipalTenant: TENANT_ID },
        ]),
      );
      backdate(legacy);
      expect(run(loginCommand()).status).toBe(0);
      for (const name of LEGACY_SIGN_IN_FILES) {
        expect(existsSync(join(legacy, name))).toBe(true);
      }
    });

    test("a tenant given as a domain name matches only that exact name", () => {
      // A dot in the configured tenant is a dot, not "any character".
      const tenant = "ops.example.com";
      const legacy = writeLegacySignIn();
      const write = (stored: string) => {
        writeFileSync(
          join(legacy, "service_principal_entries.json"),
          JSON.stringify([{ client_id: CLIENT_ID, tenant: stored, client_secret: "theirs" }]),
        );
        backdate(legacy);
      };
      write("opsxexample.com");
      expect(run(loginCommand(), { env: { ARM_TENANT_ID: tenant } }).status).toBe(0);
      expect(existsSync(join(legacy, "service_principal_entries.json"))).toBe(true);
      expect(existsSync(join(legacy, "msal_token_cache.json"))).toBe(true);
      write(tenant);
      expect(run(loginCommand(), { env: { ARM_TENANT_ID: tenant } }).status).toBe(0);
      expect(existsSync(join(legacy, "service_principal_entries.json"))).toBe(false);
      expect(existsSync(join(legacy, "msal_token_cache.json"))).toBe(false);
    });

    test("recognizes its sign-in in a store written over several lines", () => {
      const legacy = writeLegacySignIn();
      writeFileSync(
        join(legacy, "service_principal_entries.json"),
        JSON.stringify(
          [
            { client_id: "someone-else", tenant: TENANT_ID, client_secret: "theirs" },
            { tenant: TENANT_ID.toUpperCase(), client_secret: FAKE_SECRET, client_id: CLIENT_ID },
          ],
          null,
          4,
        ),
      );
      backdate(legacy);
      expect(run(loginCommand()).status).toBe(0);
      expect(existsSync(join(legacy, "service_principal_entries.json"))).toBe(false);
      expect(existsSync(join(legacy, "msal_token_cache.json"))).toBe(false);
    });

    test("leaves a sign-in with a different service principal alone", () => {
      const legacy = writeLegacySignIn("11111111-1111-4111-8111-111111111111");
      expect(run(loginCommand()).status).toBe(0);
      expect(existsSync(join(legacy, "service_principal_entries.json"))).toBe(true);
      expect(existsSync(join(legacy, "msal_token_cache.json"))).toBe(true);
      expect(existsSync(join(legacy, "azureProfile.json"))).toBe(true);
    });

    test("leaves a person's own sign-in without a service principal store alone", () => {
      const legacy = writeLegacySignIn();
      rmSync(join(legacy, "service_principal_entries.json"));
      expect(run(loginCommand()).status).toBe(0);
      expect(existsSync(join(legacy, "msal_token_cache.json"))).toBe(true);
      expect(existsSync(join(legacy, "azureProfile.json"))).toBe(true);
    });

    test("never touches a home directory that is not the workspace", () => {
      // The `local` backend: HOME is the developer's own home directory and
      // the hook runs in a separate workspace directory.
      const legacy = writeLegacySignIn();
      const elsewhere = join(root, "local-workspace");
      mkdirSync(elsewhere);
      expect(run(loginCommand(), { cwd: elsewhere }).status).toBe(0);
      expect(existsSync(join(legacy, "service_principal_entries.json"))).toBe(true);
      expect(existsSync(join(legacy, "msal_token_cache.json"))).toBe(true);
      // Nor does it install the login-shell selection on that machine.
      expect(existsSync(join(profileDirectory, "opengeni-azure-cli.sh"))).toBe(false);
    });

    test("refuses a directory the box environment selected inside the workspace", () => {
      // The sign-in would go back into workspace archives: the hook stops
      // before signing in and leaves the operator's directory as it is.
      const legacy = writeLegacySignIn();
      const selectedLegacy = run(loginCommand(), { env: { AZURE_CONFIG_DIR: legacy } });
      expect(selectedLegacy.status).toBe(AZURE_CLI_SIGN_IN_REFUSAL.directoryInsideWorkspace);
      expect(selectedLegacy.output).toContain("is inside the workspace");
      expect(existsSync(join(legacy, "service_principal_entries.json"))).toBe(true);
      expect(existsSync(join(legacy, "msal_token_cache.json"))).toBe(true);
      // The same directory written another way is still the selected one:
      // refused, and not cleaned first.
      symlinkSync(legacy, join(root, "legacy-link"));
      for (const alias of [`${legacy}/`, ".azure", join(root, "legacy-link")]) {
        const aliased = run(loginCommand(), { env: { AZURE_CONFIG_DIR: alias } });
        expect(aliased.status).toBe(AZURE_CLI_SIGN_IN_REFUSAL.directoryInsideWorkspace);
        expect(existsSync(join(legacy, "service_principal_entries.json"))).toBe(true);
        expect(existsSync(join(legacy, "msal_token_cache.json"))).toBe(true);
      }
      // Also when the box's environment sets CDPATH, which makes `cd` to a
      // relative path print where it went.
      const withCdpath = run(loginCommand(), { env: { AZURE_CONFIG_DIR: ".azure", CDPATH: "." } });
      expect(withCdpath.status).toBe(AZURE_CLI_SIGN_IN_REFUSAL.directoryInsideWorkspace);
      expect(existsSync(join(legacy, "service_principal_entries.json"))).toBe(true);
      expect(existsSync(join(legacy, "msal_token_cache.json"))).toBe(true);
      // Another directory inside the workspace is refused too. The earlier
      // release's copy in `.azure` is not the selected directory, so it is
      // still cleaned up first.
      const elsewhere = run(loginCommand(), {
        env: { AZURE_CONFIG_DIR: join(workspace, "azure-elsewhere") },
      });
      expect(elsewhere.status).toBe(AZURE_CLI_SIGN_IN_REFUSAL.directoryInsideWorkspace);
      expect(elsewhere.output).toContain("is inside the workspace");
      expect(existsSync(join(legacy, "service_principal_entries.json"))).toBe(false);
      expect(azCalls()).toEqual([]);
    });

    test("refuses a workspace directory however the box environment writes it", () => {
      const refused = (value: string, env: Record<string, string> = {}) => {
        const result = run(loginCommand(), { env: { AZURE_CONFIG_DIR: value, ...env } });
        expect(result.status).toBe(AZURE_CLI_SIGN_IN_REFUSAL.directoryInsideWorkspace);
        return result.output;
      };
      // Through `..` from a directory outside the workspace.
      expect(refused(`${root}/box-tmp/../workspace/azure`)).toContain("is inside the workspace");
      // Through a link into the workspace.
      symlinkSync(workspace, join(root, "link"));
      expect(refused(join(root, "link", "azure"))).toContain("is inside the workspace");
      // An existing directory in the workspace, reached through that link.
      mkdirSync(join(workspace, "existing"));
      expect(refused(join(root, "link", "existing"))).toContain("is inside the workspace");
      // Through a link and then `..`: the file system follows the link
      // first, so this is the workspace, though its text reads as outside.
      symlinkSync(join(workspace, "existing"), join(root, "into-existing"));
      expect(refused(`${root}/into-existing/../azure`)).toContain("is inside the workspace");
      // A path that is not absolute follows each command's directory.
      expect(refused(".azure")).toContain("is not an absolute path");
      // `..` after a directory that does not exist yet cannot be resolved.
      expect(refused(`${root}/missing/../workspace/azure`)).toContain("cannot be checked");
      // A link whose target does not exist yet, pointing into the workspace.
      symlinkSync(join(workspace, "later"), join(root, "dangling"));
      expect(refused(join(root, "dangling"))).toContain("cannot be checked");
      expect(refused(join(root, "dangling", "azure"))).toContain("cannot be checked");
      // And when HOME is somewhere else, the workspace is still what is saved.
      mkdirSync(join(root, "other-home"));
      expect(refused(join(workspace, "azure"), { HOME: join(root, "other-home") })).toContain(
        "is inside the workspace",
      );
      expect(azCalls()).toEqual([]);
      expect(existsSync(join(workspace, "azure"))).toBe(false);
    });

    test("a cleanup that stopped part-way is recognized and finished at a later turn", () => {
      const legacy = writeLegacySignIn();
      // One file that cannot be removed: `rm -f` does not remove a directory.
      const stuck = join(legacy, "msal_http_cache.bin");
      rmSync(stuck);
      mkdirSync(stuck);
      const first = run(loginCommand());
      expect(first.status).toBe(AZURE_CLI_SIGN_IN_REFUSAL.earlierSignInNotRemoved);
      expect(first.output).toContain("Could not remove the earlier Azure CLI sign-in");
      // The store that names the service principal is still there, so the
      // next turn recognizes the sign-in again.
      expect(existsSync(join(legacy, "service_principal_entries.json"))).toBe(true);
      expect(existsSync(join(legacy, "msal_token_cache.json"))).toBe(false);
      expect(azCalls()).toEqual([]);
      rmSync(stuck, { recursive: true });
      writeFileSync(stuck, "cache");
      backdate(legacy);
      expect(run(loginCommand()).status).toBe(0);
      for (const name of LEGACY_SIGN_IN_FILES) {
        expect(existsSync(join(legacy, name))).toBe(false);
      }
    });

    test("keeps a sign-in that was written recently, and removes it once it is old", () => {
      // During a rolling upgrade a worker of the earlier release can still be
      // using it on the same box.
      const legacy = writeLegacySignIn(CLIENT_ID, { fresh: true });
      expect(run(loginCommand()).status).toBe(0);
      expect(existsSync(join(legacy, "service_principal_entries.json"))).toBe(true);
      expect(existsSync(join(legacy, "msal_token_cache.json"))).toBe(true);
      // The new sign-in still goes to the box directory.
      expect(azCalls()).toEqual([`${configDirectory}|login --service-principal`]);
      // One file written recently (the token cache of a CLI in use) keeps them all.
      backdate(legacy);
      const now = new Date();
      utimesSync(join(legacy, "msal_token_cache.json"), now, now);
      expect(run(loginCommand()).status).toBe(0);
      expect(existsSync(join(legacy, "service_principal_entries.json"))).toBe(true);
      backdate(legacy);
      expect(run(loginCommand()).status).toBe(0);
      expect(existsSync(join(legacy, "service_principal_entries.json"))).toBe(false);
      expect(existsSync(join(legacy, "msal_token_cache.json"))).toBe(false);
    });

    test("removes a sign-in from Azure CLI releases before 2.30", () => {
      const legacy = writeLegacySignIn();
      rmSync(join(legacy, "service_principal_entries.json"));
      writeFileSync(
        join(legacy, "accessTokens.json"),
        JSON.stringify([
          {
            servicePrincipalId: CLIENT_ID,
            servicePrincipalTenant: TENANT_ID,
            accessToken: FAKE_SECRET,
          },
        ]),
      );
      backdate(legacy);
      expect(run(loginCommand()).status).toBe(0);
      expect(existsSync(join(legacy, "accessTokens.json"))).toBe(false);
      expect(existsSync(join(legacy, "msal_token_cache.json"))).toBe(false);
      expect(readFileSync(join(legacy, "notes.txt"), "utf8")).toBe("kept\n");
    });

    test("does not follow a linked .azure directory", () => {
      const legacy = writeLegacySignIn();
      const moved = join(root, "moved-azure");
      Bun.spawnSync(["mv", legacy, moved]);
      symlinkSync(moved, legacy);
      expect(run(loginCommand()).status).toBe(0);
      expect(existsSync(join(moved, "service_principal_entries.json"))).toBe(true);
    });
  });

  describe("commands the agent runs", () => {
    const probe = "printf '%s' \"${AZURE_CONFIG_DIR:-unset}\"";

    test("select the directory once the hook created it", () => {
      expect(run(loginCommand()).status).toBe(0);
      expect(run(withAzureCliConfigEnvironment(probe, configDirectory)).output).toBe(
        configDirectory,
      );
      // The real CLI reads the same variable, so `az` sees the hook's sign-in.
      writeFileSync(azLog, "");
      expect(run(withAzureCliConfigEnvironment("az account show", configDirectory)).status).toBe(0);
      expect(azCalls()).toEqual([`${configDirectory}|account show`]);
    });

    test("keep the Azure CLI default where the hook never ran", () => {
      // A Connected Machine, or a box whose hook did not run: no directory.
      expect(run(withAzureCliConfigEnvironment(probe, configDirectory)).output).toBe("unset");
    });

    test("never follow a link at the directory's path", () => {
      const elsewhere = join(root, "elsewhere");
      mkdirSync(elsewhere);
      symlinkSync(elsewhere, configDirectory);
      expect(run(withAzureCliConfigEnvironment(probe, configDirectory)).output).toBe("unset");
    });

    test("keep a directory the command's environment already names", () => {
      expect(run(loginCommand()).status).toBe(0);
      expect(
        run(withAzureCliConfigEnvironment(probe, configDirectory), {
          env: { AZURE_CONFIG_DIR: "/somewhere/else" },
        }).output,
      ).toBe("/somewhere/else");
    });

    test("login shells get the same selection from the profile directory", () => {
      expect(run(loginCommand()).status).toBe(0);
      const profile = join(profileDirectory, "opengeni-azure-cli.sh");
      expect(readFileSync(profile, "utf8")).toBe(
        `${azureCliConfigEnvironmentLine(configDirectory)}\n`,
      );
      expect(run(`. '${profile}'\n${probe}`).output).toBe(configDirectory);
    });

    test("the session decorator prefixes exec and execCommand only", async () => {
      const calls: Array<{ method: string; cmd: string; rest: unknown[] }> = [];
      const session = {
        marker: "kept",
        exec: async (args: { cmd: string }, ...rest: unknown[]) => {
          calls.push({ method: "exec", cmd: args.cmd, rest });
          return "exec-result";
        },
        execCommand: async (args: { cmd: string; workdir?: string }) => {
          calls.push({ method: "execCommand", cmd: args.cmd, rest: [args.workdir] });
          return "command-result";
        },
        other(this: { marker: string }) {
          return this.marker;
        },
      };
      const decorated = withAzureCliConfigSession(session);
      expect(await decorated.exec({ cmd: "az group list" }, "extra")).toBe("exec-result");
      expect(await decorated.execCommand({ cmd: "true", workdir: "/workspace" })).toBe(
        "command-result",
      );
      expect(decorated.other()).toBe("kept");
      expect(calls).toEqual([
        { method: "exec", cmd: withAzureCliConfigEnvironment("az group list"), rest: ["extra"] },
        {
          method: "execCommand",
          cmd: withAzureCliConfigEnvironment("true"),
          rest: ["/workspace"],
        },
      ]);
      expect(calls[0]?.cmd.split("\n")).toEqual([azureCliConfigEnvironmentLine(), "az group list"]);
    });

    test("a credential profile bound to the command follows it past the selection line", async () => {
      // A profile-only carry matches only its exact command; the decorator
      // rewrites the command, so it has to take the carry along.
      const seen: Array<{ profile: unknown; helper: unknown }> = [];
      const session = {
        execCommand: async (args: { cmd: string }) => {
          seen.push({
            profile: secretExecCarryFor(args.cmd)?.profileEnv,
            helper: secretExecCarryFor("true"),
          });
          return "";
        },
      };
      const carry: SecretExecCarry = {
        kind: "exec",
        command: "az account show",
        tokens: [],
        values: new Map(),
        spliced: null,
        scope: "scope",
        profileEnv: { ARM_SUBSCRIPTION_ID: "sub" },
        profileOnly: true,
      };
      await runWithSecretCarry(carry, () =>
        withAzureCliConfigSession(session).execCommand({ cmd: "az account show" }),
      );
      expect(seen).toEqual([{ profile: { ARM_SUBSCRIPTION_ID: "sub" }, helper: null }]);
    });

    test("a session that is not a managed box's selects nothing unless direct", async () => {
      const commands: string[] = [];
      const session = {
        exec: async (args: { cmd: string }) => {
          commands.push(args.cmd);
        },
      };
      await withAzureCliConfigSession(session, { direct: false }).exec({ cmd: "az account show" });
      expect(commands).toEqual(["az account show"]);
    });

    test("through a routing session, only commands that land on a managed box select it", async () => {
      // A turn that starts on a Connected Machine and moves to a managed box,
      // then back: the real routing proxy decides per command where it lands.
      let pointer: ActivePointer = { activeSandboxId: "machine", activeEpoch: 1 };
      const landed: Array<{ backend: string; cmd: string }> = [];
      const backend = (name: string): RoutableBackendSession => ({
        exec: async (args: unknown) => {
          landed.push({ backend: name, cmd: String((args as { cmd: string }).cmd) });
          return { stdout: name, exitCode: 0 };
        },
        execCommand: async (args: unknown) => {
          landed.push({ backend: name, cmd: String((args as { cmd: string }).cmd) });
          return name;
        },
      });
      const machine = backend("machine");
      const managed = backend("managed");
      const routing = new RoutingSandboxSession({
        readPointer: async () => ({ ...pointer }),
        resolveActiveBackend: async (route) =>
          route.activeSandboxId === "machine"
            ? { session: machine, sandboxId: "machine", kind: "selfhosted" }
            : { session: managed, sandboxId: null, kind: "modal" },
      });
      // Another decorator between the two, as on a real turn.
      const between = withCodemodeTokenSession(routing, "/tmp/opengeni-credentials/codemode-token");
      // `direct: false`: the turn started on the machine.
      const session = withAzureCliConfigSession(between, { direct: false });

      await session.execCommand({ cmd: "az account show" });
      pointer = { activeSandboxId: null, activeEpoch: 2 };
      await session.execCommand({ cmd: "az account show" });
      await session.exec({ cmd: "az group list" });
      pointer = { activeSandboxId: "machine", activeEpoch: 3 };
      await session.exec({ cmd: "az group list" });

      expect(landed.map((entry) => entry.backend)).toEqual([
        "machine",
        "managed",
        "managed",
        "machine",
      ]);
      const selects = (cmd: string) => cmd.split("\n").includes(azureCliConfigEnvironmentLine());
      expect(landed.map((entry) => selects(entry.cmd))).toEqual([false, true, true, false]);
      // The agent's own command still ends the script.
      expect(landed[1]!.cmd.endsWith("\naz account show")).toBe(true);
    });

    test("the client decorator covers created and resumed sessions once", async () => {
      const commands: string[] = [];
      const session = {
        exec: async (args: { cmd: string }) => {
          commands.push(args.cmd);
        },
      };
      const client = withAzureCliConfigClient({
        backendId: "docker",
        create: async () => session,
        resume: async () => session,
      } as never) as unknown as {
        backendId: string;
        create: () => Promise<typeof session>;
        resume: () => Promise<typeof session>;
      };
      expect(client.backendId).toBe("docker");
      const created = await client.create();
      const resumed = await client.resume();
      expect(resumed).toBe(created);
      await resumed.exec({ cmd: "az account show" });
      expect(commands).toEqual([withAzureCliConfigEnvironment("az account show")]);
    });
  });
});
