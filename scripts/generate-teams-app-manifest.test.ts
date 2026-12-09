import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import {
  buildTeamsAppManifest,
  teamsManifestOptionsFromEnv,
  writeTeamsAppPackage,
  type TeamsManifestOptions,
} from "./generate-teams-app-manifest";

const options: TeamsManifestOptions = {
  appId: "11111111-1111-4111-8111-111111111111",
  botId: "22222222-2222-4222-8222-222222222222",
  publicBaseUrl: "https://pilot.example.com",
  websiteUrl: "https://example.com",
  privacyUrl: "https://example.com/privacy",
  termsOfUseUrl: "https://example.com/terms",
};

describe("Teams app package", () => {
  test("separates package and bot identity and advertises only supported scopes", () => {
    const manifest = buildTeamsAppManifest(options);
    expect(manifest.id).toBe(options.appId);
    expect(manifest.bots[0]?.botId).toBe(options.botId);
    expect(manifest.bots[0]?.scopes).toEqual(["personal"]);
    expect(buildTeamsAppManifest({ ...options, groupChats: true }).bots[0]?.scopes).toEqual([
      "personal",
      "groupChat",
    ]);
    expect(manifest.manifestVersion).toBe("1.25");
    expect(manifest.validDomains).toEqual(["pilot.example.com"]);
    for (const key of [
      "permissions",
      "authorization",
      "webApplicationInfo",
      "supportedChannelTypes",
      "supportsChannelFeatures",
      "staticTabs",
    ]) {
      expect(manifest).not.toHaveProperty(key);
    }
  });

  test("rejects unusable identities and unsafe deployment metadata before writing", () => {
    for (const appId of ["", "placeholder", "00000000-0000-0000-0000-000000000000"]) {
      expect(() => buildTeamsAppManifest({ ...options, appId })).toThrow();
    }
    for (const publicBaseUrl of [
      "http://example.com",
      "https://user:secret@example.com",
      "https://example.com/path",
      "https://example.com?token=secret",
    ]) {
      expect(() => buildTeamsAppManifest({ ...options, publicBaseUrl })).toThrow();
    }
    expect(() => buildTeamsAppManifest({ ...options, privacyUrl: "http://example.com" })).toThrow();
    expect(() => buildTeamsAppManifest({ ...options, version: "1.0.0-preview" })).toThrow();
    expect(() => buildTeamsAppManifest({ ...options, appName: "x".repeat(31) })).toThrow();
  });

  test("adds team scope and the conversation-context RSC permissions only on request", () => {
    const channels = buildTeamsAppManifest({ ...options, channels: true, groupChats: true });
    expect(channels.bots[0]?.scopes).toEqual(["personal", "team", "groupChat"]);
    expect(channels).toHaveProperty("supportsChannelFeatures", "tier1");
    expect(buildTeamsAppManifest(options)).not.toHaveProperty("supportsChannelFeatures");
    expect(buildTeamsAppManifest({ ...options, groupChats: true })).not.toHaveProperty(
      "supportsChannelFeatures",
    );
    expect(channels).not.toHaveProperty("authorization");
    expect(channels).not.toHaveProperty("webApplicationInfo");

    const context = buildTeamsAppManifest({
      ...options,
      channels: true,
      groupChats: true,
      conversationContext: true,
    });
    expect(context.webApplicationInfo).toEqual({
      id: options.botId,
      resource: "https://RscBasedStoreApp",
    });
    expect(context.authorization?.permissions.resourceSpecific).toEqual([
      { name: "ChannelMessage.Read.Group", type: "Application" },
      { name: "ChatMessage.Read.Chat", type: "Application" },
    ]);
    expect(context.description.full).toContain("recent messages");

    // Each permission follows its scope; personal-only packages claim none.
    expect(
      buildTeamsAppManifest({ ...options, groupChats: true, conversationContext: true })
        .authorization?.permissions.resourceSpecific,
    ).toEqual([{ name: "ChatMessage.Read.Chat", type: "Application" }]);
    expect(() => buildTeamsAppManifest({ ...options, conversationContext: true })).toThrow(
      "needs channels or groupChats",
    );

    const fromEnv = teamsManifestOptionsFromEnv({
      OPENGENI_TEAMS_APP_ID: options.appId,
      OPENGENI_TEAMS_BOT_CLIENT_ID: options.botId,
      OPENGENI_PUBLIC_BASE_URL: options.publicBaseUrl,
      OPENGENI_TEAMS_WEBSITE_URL: options.websiteUrl,
      OPENGENI_TEAMS_PRIVACY_URL: options.privacyUrl,
      OPENGENI_TEAMS_TERMS_URL: options.termsOfUseUrl,
      OPENGENI_TEAMS_APP_CHANNELS: "true",
      OPENGENI_TEAMS_APP_CONVERSATION_CONTEXT: "1",
    });
    expect([fromEnv.channels, fromEnv.groupChats, fromEnv.conversationContext]).toEqual([
      true,
      false,
      true,
    ]);
    expect(() =>
      teamsManifestOptionsFromEnv({
        OPENGENI_TEAMS_APP_ID: options.appId,
        OPENGENI_TEAMS_BOT_CLIENT_ID: options.botId,
        OPENGENI_PUBLIC_BASE_URL: options.publicBaseUrl,
        OPENGENI_TEAMS_WEBSITE_URL: options.websiteUrl,
        OPENGENI_TEAMS_PRIVACY_URL: options.privacyUrl,
        OPENGENI_TEAMS_TERMS_URL: options.termsOfUseUrl,
        OPENGENI_TEAMS_APP_CHANNELS: "yes",
      }),
    ).toThrow("OPENGENI_TEAMS_APP_CHANNELS must be true or false");
  });

  test("requires explicit legal URLs and never serializes runtime secrets", () => {
    expect(() => teamsManifestOptionsFromEnv({})).toThrow("OPENGENI_TEAMS_APP_ID");
    const env = {
      OPENGENI_TEAMS_APP_ID: options.appId,
      OPENGENI_TEAMS_BOT_CLIENT_ID: options.botId,
      OPENGENI_PUBLIC_BASE_URL: options.publicBaseUrl,
      OPENGENI_TEAMS_WEBSITE_URL: options.websiteUrl,
      OPENGENI_TEAMS_PRIVACY_URL: options.privacyUrl,
      OPENGENI_TEAMS_TERMS_URL: options.termsOfUseUrl,
      OPENGENI_TEAMS_BOT_CLIENT_SECRET: "must-never-enter-package",
      OPENGENI_TEAMS_BOT_ALLOWED_TENANT_IDS: "private-review-tenant",
    };
    const wire = JSON.stringify(buildTeamsAppManifest(teamsManifestOptionsFromEnv(env)));
    expect(wire).not.toContain(env.OPENGENI_TEAMS_BOT_CLIENT_SECRET);
    expect(wire).not.toContain(env.OPENGENI_TEAMS_BOT_ALLOWED_TENANT_IDS);
  });

  test("names the publisher, configurable, with Opengeni's partner ID by default", () => {
    const manifest = buildTeamsAppManifest(options);
    expect(manifest.developer).toMatchObject({ name: "Opengeni", mpnId: "7181379" });
    const custom = buildTeamsAppManifest({ ...options, developerName: "Example AS", mpnId: "42" });
    expect(custom.developer).toMatchObject({ name: "Example AS", mpnId: "42" });
    expect(
      buildTeamsAppManifest({ ...options, developerName: " Example AS " }).developer.name,
    ).toBe("Example AS");
    expect(buildTeamsAppManifest({ ...options, mpnId: null }).developer).not.toHaveProperty(
      "mpnId",
    );
    for (const developerName of ["", "  ", "x".repeat(33)])
      expect(() => buildTeamsAppManifest({ ...options, developerName })).toThrow("developerName");
    for (const mpnId of ["", "MPN-1", "12345678901"])
      expect(() => buildTeamsAppManifest({ ...options, mpnId })).toThrow("mpnId");

    const env = {
      OPENGENI_TEAMS_APP_ID: options.appId,
      OPENGENI_TEAMS_BOT_CLIENT_ID: options.botId,
      OPENGENI_PUBLIC_BASE_URL: options.publicBaseUrl,
      OPENGENI_TEAMS_WEBSITE_URL: options.websiteUrl,
      OPENGENI_TEAMS_PRIVACY_URL: options.privacyUrl,
      OPENGENI_TEAMS_TERMS_URL: options.termsOfUseUrl,
    };
    expect(teamsManifestOptionsFromEnv(env)).toMatchObject({
      developerName: undefined,
      mpnId: undefined,
    });
    expect(
      teamsManifestOptionsFromEnv({
        ...env,
        OPENGENI_TEAMS_DEVELOPER_NAME: " Example AS ",
        OPENGENI_TEAMS_MPN_ID: "42",
      }),
    ).toMatchObject({ developerName: "Example AS", mpnId: "42" });
    expect(teamsManifestOptionsFromEnv({ ...env, OPENGENI_TEAMS_MPN_ID: "none" }).mpnId).toBeNull();
    expect(
      teamsManifestOptionsFromEnv({ ...env, OPENGENI_TEAMS_MPN_ID: "" }).mpnId,
    ).toBeUndefined();
  });

  test("uses the short name as the full name unless a full name is set", () => {
    expect(buildTeamsAppManifest(options).name).toEqual({ short: "Opengeni", full: "Opengeni" });
    expect(buildTeamsAppManifest({ ...options, appName: "Example" }).name).toEqual({
      short: "Example",
      full: "Example",
    });
    expect(buildTeamsAppManifest({ ...options, appFullName: "Opengeni Assistant" }).name).toEqual({
      short: "Opengeni",
      full: "Opengeni Assistant",
    });
    expect(
      buildTeamsAppManifest({ ...options, appFullName: "x".repeat(100) }).name.full,
    ).toHaveLength(100);
    expect(buildTeamsAppManifest({ ...options, appName: " Example " }).name).toEqual({
      short: "Example",
      full: "Example",
    });
    expect(buildTeamsAppManifest({ ...options, appFullName: " Example " }).name.full).toBe(
      "Example",
    );
    for (const appFullName of ["", "  ", "x".repeat(101)])
      expect(() => buildTeamsAppManifest({ ...options, appFullName })).toThrow("appFullName");

    const env = {
      OPENGENI_TEAMS_APP_ID: options.appId,
      OPENGENI_TEAMS_BOT_CLIENT_ID: options.botId,
      OPENGENI_PUBLIC_BASE_URL: options.publicBaseUrl,
      OPENGENI_TEAMS_WEBSITE_URL: options.websiteUrl,
      OPENGENI_TEAMS_PRIVACY_URL: options.privacyUrl,
      OPENGENI_TEAMS_TERMS_URL: options.termsOfUseUrl,
    };
    for (const OPENGENI_TEAMS_APP_FULL_NAME of [undefined, "", "  "])
      expect(
        teamsManifestOptionsFromEnv({ ...env, OPENGENI_TEAMS_APP_FULL_NAME }).appFullName,
      ).toBeUndefined();
    expect(
      buildTeamsAppManifest(
        teamsManifestOptionsFromEnv({
          ...env,
          OPENGENI_TEAMS_APP_NAME: "Opengeni",
          OPENGENI_TEAMS_APP_FULL_NAME: " Opengeni Assistant ",
        }),
      ).name,
    ).toEqual({ short: "Opengeni", full: "Opengeni Assistant" });
  });

  test("describes the app, its AI, its requirements and its limits within Store limits", () => {
    for (const variant of [
      options,
      { ...options, groupChats: true },
      { ...options, channels: true, groupChats: true, conversationContext: true },
    ]) {
      const { short, full } = buildTeamsAppManifest(variant).description;
      expect(short.length).toBeLessThanOrEqual(80);
      expect(full.length).toBeLessThanOrEqual(4000);
      expect(short).toContain("Microsoft Teams");
      expect(short).not.toContain("Opengeni");
      expect(short).not.toMatch(/\bapp\b/i);
      expect(full).not.toContain(short);
      // The first mention of Teams is "Microsoft Teams".
      expect(full.indexOf("Teams")).toBe(full.indexOf("Microsoft Teams") + "Microsoft ".length);
      expect(full).toContain("AI");
      expect(full).toContain("Opengeni account");
      expect(full).toContain("Limitations:");
      expect(full).toContain('"help"');
      // A way to sign up, and the one-time admin setup, are in the description.
      expect(full).toContain("\nSign up for Opengeni: https://pilot.example.com/?mode=signup\n");
      expect(full).toContain("an administrator must first connect");
      expect(full).toContain("Opengeni account in that organization");
      expect(full).not.toContain("workspace");
      expect(full).toContain("thumbs down");
    }
    expect(buildTeamsAppManifest({ ...options, groupChats: true }).description.full).toContain(
      "every participant must have linked an Opengeni account in that organization",
    );
    expect(buildTeamsAppManifest(options).description.full).not.toContain("group chat");
    expect(buildTeamsAppManifest(options).description.full).toContain(
      "works in one-on-one chats and reads text messages only",
    );
    const channelsOnly = buildTeamsAppManifest({ ...options, channels: true }).description.full;
    expect(channelsOnly).toContain("mention Opengeni in a channel where it is enabled");
    expect(channelsOnly).not.toContain("group chat");
    expect(channelsOnly).not.toContain("works in one-on-one chats");
  });

  test("links sign-up, get started, help and contact, and the guide for admins", () => {
    const guide = "https://docs.opengeni.ai/guides/microsoft-teams";
    const manifest = buildTeamsAppManifest(options);
    expect(manifest.publisherDocsUrl).toBe(guide);
    expect(manifest.description.full.split("\n\n")[1]).toBe(
      [
        "Sign up for Opengeni: https://pilot.example.com/?mode=signup",
        `Get started (connect your organization and link your account): ${guide}#connect-your-organization`,
        `Help and commands: ${guide}`,
        "Contact support: support@opengeni.ai",
      ].join("\n"),
    );
    const own = buildTeamsAppManifest({
      ...options,
      docsUrl: "https://example.com/teams",
      signupUrl: "https://example.com/join?from=teams",
      supportEmail: null,
    });
    expect(own.publisherDocsUrl).toBe("https://example.com/teams");
    expect(own.description.full).toEndWith(
      [
        "Sign up for Opengeni: https://example.com/join?from=teams",
        "Get started (connect your organization and link your account): https://example.com/teams#connect-your-organization",
        "Help and commands: https://example.com/teams",
        "Contact support: https://example.com/teams#support",
      ].join("\n"),
    );
    for (const bad of [
      { docsUrl: "http://example.com/teams" },
      { docsUrl: "https://example.com/teams#x" },
      { signupUrl: "https://user:pw@example.com/" },
      { signupUrl: "https://example.com/#signup" },
      { supportEmail: "not an email" },
    ])
      expect(() => buildTeamsAppManifest({ ...options, ...bad })).toThrow();
    const env = {
      OPENGENI_TEAMS_APP_ID: options.appId,
      OPENGENI_TEAMS_BOT_CLIENT_ID: options.botId,
      OPENGENI_PUBLIC_BASE_URL: options.publicBaseUrl,
      OPENGENI_TEAMS_WEBSITE_URL: options.websiteUrl,
      OPENGENI_TEAMS_PRIVACY_URL: options.privacyUrl,
      OPENGENI_TEAMS_TERMS_URL: options.termsOfUseUrl,
    };
    expect(teamsManifestOptionsFromEnv(env)).toMatchObject({
      webBaseUrl: undefined,
      docsUrl: undefined,
      signupUrl: undefined,
      supportEmail: undefined,
    });
    // Sign-up opens the web app, which may live apart from the API.
    const split = teamsManifestOptionsFromEnv({
      ...env,
      OPENGENI_PUBLIC_BASE_URL: "https://api.example.test",
      OPENGENI_WEB_BASE_URL: "https://app.example.test",
    });
    expect(buildTeamsAppManifest(split).description.full).toContain(
      "Sign up for Opengeni: https://app.example.test/?mode=signup\n",
    );
    // A local web URL only matters when it makes the default sign-up link.
    const local = { ...split, webBaseUrl: "http://127.0.0.1:3000" };
    expect(() => buildTeamsAppManifest(local)).toThrow("webBaseUrl");
    expect(
      buildTeamsAppManifest({ ...local, signupUrl: "https://example.com/join" }).description.full,
    ).toContain("Sign up for Opengeni: https://example.com/join\n");
    expect(
      teamsManifestOptionsFromEnv({
        ...env,
        OPENGENI_TEAMS_DOCS_URL: " https://example.com/teams ",
        OPENGENI_TEAMS_SIGNUP_URL: "https://example.com/join",
        OPENGENI_TEAMS_SUPPORT_EMAIL: "None",
      }),
    ).toMatchObject({
      docsUrl: "https://example.com/teams",
      signupUrl: "https://example.com/join",
      supportEmail: null,
    });
  });

  test("names the bot by the app name and the service, accounts and workspace Opengeni", () => {
    const appName = "Opengeni Assistant";
    const manifest = buildTeamsAppManifest({
      ...options,
      appName,
      channels: true,
      groupChats: true,
      conversationContext: true,
    });
    const { full } = manifest.description;
    expect(full).toStartWith(`${appName} is an AI agent that works with Microsoft Teams.`);
    for (const phrase of [
      `Chat with ${appName} one-on-one, or mention ${appName} in a channel or group chat`,
      `${appName} replies in the same conversation`,
      `mention ${appName} with it`,
      `The first time you message ${appName}, it asks`,
      `${appName} also reads recent messages`,
      `${appName} reads text messages only`,
    ])
      expect(full).toContain(phrase);
    for (const phrase of [
      "tools your organization has connected to Opengeni.",
      "Microsoft Teams to Opengeni,",
      "you need an Opengeni account",
      "to your Opengeni account.",
      "open Opengeni in your web browser",
    ])
      expect(full).toContain(phrase);
    expect(full.length).toBeLessThanOrEqual(4000);
    expect(manifest.description.short).not.toContain("Opengeni");
    const [personal, shared] = manifest.bots[0]!.commandLists;
    expect(personal!.commands.map((command) => command.description)).toEqual([
      `See what ${appName} can do, its commands and its limits`,
      "Link your Teams account to your Opengeni account",
      "Disconnect your Teams account from Opengeni",
      `Ask ${appName} to research something and report back`,
      `Ask ${appName} to write or improve a message`,
      `Ask ${appName} to break work into steps`,
    ]);
    expect(shared!.commands).toEqual([
      { title: "help", description: `See what ${appName} can do in this conversation` },
    ]);
  });

  test("lists help, account commands and prompt starters for personal chats", () => {
    const personal = buildTeamsAppManifest(options).bots[0]!.commandLists;
    expect(personal).toHaveLength(1);
    expect(personal[0]!.scopes).toEqual(["personal"]);
    expect(personal[0]!.commands.map((command) => command.title)).toEqual([
      "help",
      "link",
      "unlink",
      "Research a topic",
      "Draft a message",
      "Plan a project",
    ]);
    const shared = buildTeamsAppManifest({ ...options, groupChats: true }).bots[0]!.commandLists;
    expect(shared[1]).toEqual({
      scopes: ["groupChat"],
      commands: [{ title: "help", description: "See what Opengeni can do in this conversation" }],
    });
    // Help answers a mention in a channel too.
    expect(
      buildTeamsAppManifest({ ...options, channels: true, groupChats: true }).bots[0]!
        .commandLists[1]!.scopes,
    ).toEqual(["team", "groupChat"]);
    // The v1.25 schema accepts only these scope spellings (not "groupchat").
    const bot = buildTeamsAppManifest({ ...options, groupChats: true }).bots[0]!;
    for (const scope of [...bot.scopes, ...bot.commandLists.flatMap((list) => list.scopes)])
      expect(["team", "personal", "groupChat", "copilot"]).toContain(scope);
    // Kept within Teams' documented display limits (stricter than the 1.25
    // schema): 10 commands per list, titles of 32 characters, descriptions of 128.
    for (const list of shared) {
      expect(list.commands.length).toBeLessThanOrEqual(10);
      for (const command of list.commands) {
        expect(command.title.length).toBeLessThanOrEqual(32);
        expect(command.description.length).toBeLessThanOrEqual(128);
      }
    }
  });

  test("builds real correctly sized brand PNGs and refuses overwriting a package", async () => {
    const parent = await mkdtemp(join(tmpdir(), "opengeni-teams-package-"));
    const output = join(parent, "package");
    try {
      await writeTeamsAppPackage(options, output);
      expect(JSON.parse(await readFile(join(output, "manifest.json"), "utf8")).id).toBe(
        options.appId,
      );
      const color = await sharp(join(output, "color.png")).metadata();
      expect([color.format, color.width, color.height]).toEqual(["png", 192, 192]);
      const outline = await sharp(join(output, "outline.png"))
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      expect([outline.info.width, outline.info.height, outline.info.channels]).toEqual([32, 32, 4]);
      let visible = 0;
      let transparent = 0;
      for (let offset = 0; offset < outline.data.length; offset += 4) {
        const alpha = outline.data[offset + 3];
        if (alpha === 0) transparent++;
        else {
          visible++;
          expect([...outline.data.subarray(offset, offset + 3)]).toEqual([255, 255, 255]);
        }
      }
      expect(visible).toBeGreaterThan(0);
      expect(transparent).toBeGreaterThan(0);
      await expect(writeTeamsAppPackage(options, output)).rejects.toThrow();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});
