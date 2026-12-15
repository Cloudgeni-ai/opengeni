import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  buildGitHubAppManifest,
  authorizeGitHubAppUser,
  authorizeGitHubInstallationBinding,
  createGitHubAppInstallationRepositoryLookup,
  createGitHubAppInstallationTokenWithExpiry,
  createGitHubAppInstallationTokenWithSigningSettings,
  createSignedState,
  discoverGitHubInstallationBindingCandidates,
  envLinesFromGitHubManifestConversion,
  githubAppSettingsFromManifestConversion,
  findInaccessibleGitHubAppInstallationRepositories,
  getGitHubAppInstallationSummary,
  githubAppBotIdentity,
  githubAppBotIdentityWarnings,
  GITHUB_APP_BOT_IDENTITY_UNAVAILABLE_WARNING,
  githubOAuthAuthorizeUrl,
  listGitHubAppRepositories,
  findGitHubAppRepositoryBranch,
  isGitBranchName,
  listGitHubAppRepositoryBranches,
  normalizeGitHubAppPrivateKey,
  openPersonalGitHubGitBrokerClaims,
  personalGitHubGitBrokerRouteId,
  listGitHubAppWebhookDeliveries,
  redeliverGitHubAppWebhookDelivery,
  sealPersonalGitHubGitBrokerClaims,
  verifyPublicGitHubRepositoryRef,
  verifySignedState,
  type GitHubAppWebhookDeliveryAttempt,
} from "../src";

const pkcs8PrivateKeyHeader = `-----BEGIN ${"PRIVATE KEY"}-----`;
const pkcs8PrivateKeyFooter = `-----END ${"PRIVATE KEY"}-----`;

describe("GitHub app manifest helpers", () => {
  test("signs and verifies bounded state", () => {
    const state = createSignedState("secret", 1000);
    expect(verifySignedState(state, "secret", 1100)).toBe(true);
    expect(verifySignedState(state, "other", 1100)).toBe(false);
    expect(verifySignedState(state, "secret", 5000)).toBe(false);
  });

  test("subscribes public deployments to the GitHub events automations use", () => {
    const local = buildGitHubAppManifest({
      appName: "Local",
      baseUrl: "http://127.0.0.1:8000",
      public: false,
      includeCiPermissions: true,
    });
    expect(local.hook_attributes).toBeUndefined();
    expect(local.default_events).toBeUndefined();
    expect(local.request_oauth_on_install).toBe(true);
    expect(local.default_permissions).toMatchObject({ members: "read", issues: "write" });
    expect(local.callback_urls).toEqual(["http://127.0.0.1:8000/v1/github/oauth/callback"]);

    const hosted = buildGitHubAppManifest({
      appName: "Hosted",
      baseUrl: "https://agents.example.com",
      public: false,
      includeCiPermissions: true,
    });
    expect(hosted.hook_attributes).toEqual({
      url: "https://agents.example.com/v1/webhooks/github",
      active: true,
    });
    expect(hosted.default_events).toEqual([
      "issues",
      "issue_comment",
      "pull_request",
      "pull_request_review",
      "pull_request_review_comment",
      "push",
      "release",
      "repository",
      "check_run",
      "check_suite",
      "workflow_run",
    ]);
    expect(hosted.request_oauth_on_install).toBe(true);
    expect(hosted.callback_urls).toEqual(["https://agents.example.com/v1/github/oauth/callback"]);

    const setupCallback = buildGitHubAppManifest({
      appName: "Hosted setup",
      baseUrl: "https://agents.example.com",
      public: false,
      includeCiPermissions: true,
      setupUrl: "https://agents.example.com/v1/github/setup",
    });
    expect(setupCallback.request_oauth_on_install).toBe(false);
    expect(setupCallback.setup_on_update).toBe(true);
  });

  test("points the App's webhook at the webhook address when the console is not public", () => {
    const split = buildGitHubAppManifest({
      appName: "Private console",
      baseUrl: "https://console.internal.example.com",
      public: false,
      includeCiPermissions: false,
      setupUrl: "https://console.internal.example.com/v1/github/setup",
      webhookBaseUrl: "https://hooks.example.com:8443/",
    });
    expect(split.hook_attributes).toEqual({
      url: "https://hooks.example.com:8443/v1/webhooks/github",
      active: true,
    });
    expect(split.callback_urls).toEqual([
      "https://console.internal.example.com/v1/github/oauth/callback",
    ]);
    expect(split.setup_url).toBe("https://console.internal.example.com/v1/github/setup");

    const localConsolePublicHooks = buildGitHubAppManifest({
      appName: "Local console",
      baseUrl: "http://127.0.0.1:8000",
      public: false,
      includeCiPermissions: false,
      webhookBaseUrl: "https://hooks.example.com",
    });
    expect(localConsolePublicHooks.hook_attributes).toEqual({
      url: "https://hooks.example.com/v1/webhooks/github",
      active: true,
    });

    const blankWebhookBase = buildGitHubAppManifest({
      appName: "Blank",
      baseUrl: "https://agents.example.com",
      public: false,
      includeCiPermissions: false,
      webhookBaseUrl: " ",
    });
    expect(blankWebhookBase.hook_attributes).toEqual({
      url: "https://agents.example.com/v1/webhooks/github",
      active: true,
    });
  });

  test("renders env lines with escaped private key", () => {
    const lines = envLinesFromGitHubManifestConversion({
      id: 1,
      client_id: "client",
      client_secret: "secret",
      slug: "opengeni",
      webhook_secret: "hook",
      pem: "-----BEGIN-----\nkey\n-----END-----\n",
    });
    expect(lines).toContain("OPENGENI_GITHUB_APP_ID=1");
    expect(lines.at(-1)).toContain("\\n");
  });

  test("names a manifest App's settings for a runtime Secret, with the key as is", () => {
    expect(
      githubAppSettingsFromManifestConversion({
        id: 1,
        client_id: "client",
        client_secret: "secret",
        slug: "opengeni",
        webhook_secret: "hook",
        pem: "-----BEGIN-----\nkey\n-----END-----\n",
      }),
    ).toEqual({
      OPENGENI_GITHUB_APP_ID: "1",
      OPENGENI_GITHUB_CLIENT_ID: "client",
      OPENGENI_GITHUB_CLIENT_SECRET: "secret",
      OPENGENI_GITHUB_APP_SLUG: "opengeni",
      OPENGENI_GITHUB_WEBHOOK_SECRET: "hook",
      OPENGENI_GITHUB_APP_PRIVATE_KEY: "-----BEGIN-----\nkey\n-----END-----\n",
    });
  });

  test("builds GitHub OAuth authorization URLs for installation binding", () => {
    const url = new URL(
      githubOAuthAuthorizeUrl({
        clientId: "client-id",
        state: "signed-state",
        redirectUri: "https://staging.app.opengeni.ai/v1/github/oauth/callback",
      }),
    );
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("client-id");
    expect(url.searchParams.get("state")).toBe("signed-state");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://staging.app.opengeni.ai/v1/github/oauth/callback",
    );
  });

  test("discovers existing installations with the user's repository permission bits", async () => {
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url === "https://github.com/login/oauth/access_token") {
        return Response.json({ access_token: "github-user-token" });
      }
      if (url.startsWith("https://api.github.com/user/installations?")) {
        return Response.json({
          installations: [
            {
              id: 42,
              account: { id: 7, login: "acme", type: "Organization" },
              suspended_at: null,
            },
          ],
        });
      }
      if (url.startsWith("https://api.github.com/user/installations/42/repositories?")) {
        return Response.json({
          repositories: [
            {
              id: 1001,
              full_name: "acme/admin-repo",
              name: "admin-repo",
              private: true,
              html_url: "https://github.com/acme/admin-repo",
              clone_url: "https://github.com/acme/admin-repo.git",
              default_branch: "main",
              permissions: { admin: true, maintain: true, push: true, triage: true, pull: true },
            },
            {
              id: 1002,
              full_name: "acme/read-repo",
              name: "read-repo",
              private: true,
              html_url: "https://github.com/acme/read-repo",
              clone_url: "https://github.com/acme/read-repo.git",
              default_branch: "main",
              permissions: {
                admin: false,
                maintain: false,
                push: false,
                triage: false,
                pull: true,
              },
            },
          ],
        });
      }
      return new Response("unexpected GitHub request", { status: 500 });
    }) as typeof fetch;
    try {
      const installations = await authorizeGitHubAppUser(
        {
          githubClientId: "client-id",
          githubClientSecret: "client-secret",
        } as any,
        { code: "oauth-code" },
      );
      expect(installations).toHaveLength(1);
      expect(installations[0]).toMatchObject({
        installationId: 42,
        accountLogin: "acme",
        suspended: false,
      });
      expect(
        installations[0]?.repositories.map((repository) => ({
          id: repository.id,
          admin: repository.permissions.admin,
        })),
      ).toEqual([
        { id: 1001, admin: true },
        { id: 1002, admin: false },
      ]);
      expect(requests).toHaveLength(3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("derives GitHub App bot identity for git commits", () => {
    const identity = githubAppBotIdentity({
      githubAppId: "12345",
      githubAppSlug: "opengeni",
    } as any);
    expect(identity).toEqual({
      name: "opengeni[bot]",
      email: "12345+opengeni[bot]@users.noreply.github.com",
    });
  });

  test("warns only when a configured workspace App cannot supply stable git identity", () => {
    expect(githubAppBotIdentityWarnings({} as any)).toEqual([]);
    expect(
      githubAppBotIdentityWarnings({
        githubClientId: "configured-client",
      } as any),
    ).toEqual([GITHUB_APP_BOT_IDENTITY_UNAVAILABLE_WARNING]);
    expect(
      githubAppBotIdentityWarnings({
        githubClientId: "configured-client",
        githubAppId: "12345",
        githubAppSlug: "opengeni",
      } as any),
    ).toEqual([]);
    expect(
      githubAppBotIdentityWarnings({
        githubClientId: "configured-client",
        gitAuthorName: "Opengeni",
        gitAuthorEmail: "bot@opengeni.dev",
      } as any),
    ).toEqual([]);
    expect(
      githubAppBotIdentityWarnings({
        githubClientId: "configured-client",
        gitAuthorName: "Opengeni",
      } as any),
    ).toEqual([GITHUB_APP_BOT_IDENTITY_UNAVAILABLE_WARNING]);
  });

  test("proves exact personal-account ownership with a fresh GitHub user authorization", async () => {
    await withAuthorityGitHub(
      { accountType: "User", accountId: 501, actorId: 501 },
      async (requests) => {
        const proof = await authorizeGitHubInstallationBinding(authoritySettings(), {
          code: "fresh-code",
          installationId: 42,
        });
        expect(proof).toMatchObject({
          actorId: 501,
          actorLogin: "actor",
          authorityKind: "personal_owner",
          installation: { installationId: 42, accountId: 501, suspended: false },
        });
        expect(proof.repositories.map((repository) => repository.id)).toEqual([1001]);
        expect(requests.filter((url) => url.includes("/user/memberships/orgs/"))).toEqual([]);
      },
    );
  });

  test("discovers only existing installations with exact owner authority", async () => {
    await withAuthorityGitHub(
      { accountType: "Organization", membershipRole: "admin", membershipState: "active" },
      async (requests) => {
        const candidates = await discoverGitHubInstallationBindingCandidates(authoritySettings(), {
          code: "fresh-code",
        });
        expect(candidates).toEqual([
          {
            authorityKind: "organization_owner",
            installation: {
              installationId: 42,
              accountId: 700,
              accountLogin: "acme",
              accountType: "Organization",
              suspended: false,
            },
          },
        ]);
        expect(
          requests.filter((url) => url === "https://api.github.com/user/memberships/orgs/acme"),
        ).toHaveLength(1);
        expect(requests.some((url) => url.includes("/access_tokens"))).toBe(false);
      },
    );
  });

  test("does not treat repository visibility as organization ownership", async () => {
    await withAuthorityGitHub(
      { accountType: "Organization", membershipRole: "member", membershipState: "active" },
      async () => {
        expect(
          await discoverGitHubInstallationBindingCandidates(authoritySettings(), {
            code: "fresh-code",
          }),
        ).toEqual([]);
      },
    );
  });

  test("keeps hidden organization membership out of discovery without granting authority", async () => {
    await withAuthorityGitHub({ accountType: "Organization", membershipStatus: 403 }, async () => {
      expect(
        await discoverGitHubInstallationBindingCandidates(authoritySettings(), {
          code: "fresh-code",
        }),
      ).toEqual([]);
    });
  });

  test("proves active organization ownership where GitHub exposes membership authority", async () => {
    await withAuthorityGitHub(
      { accountType: "Organization", membershipRole: "admin", membershipState: "active" },
      async (requests) => {
        const proof = await authorizeGitHubInstallationBinding(authoritySettings(), {
          code: "fresh-code",
          installationId: 42,
        });
        expect(proof.authorityKind).toBe("organization_owner");
        const membershipUrl = "https://api.github.com/user/memberships/orgs/acme";
        expect(requests.filter((url) => url === membershipUrl)).toHaveLength(2);
        expect(requests.lastIndexOf(membershipUrl)).toBeGreaterThan(
          requests.findIndex((url) =>
            url.startsWith("https://api.github.com/installation/repositories?"),
          ),
        );
      },
    );
  });

  test.each([
    [
      "revoked",
      [
        { role: "admin", state: "active" },
        { role: "member", state: "active" },
      ],
      "authority_denied",
    ],
    ["unavailable", [{ role: "admin", state: "active" }, { status: 403 }], "authority_unavailable"],
  ] as const)(
    "fails closed when organization-owner authority becomes %s before commit",
    async (_label, membershipChecks, reason) => {
      await withAuthorityGitHub(
        { accountType: "Organization", membershipChecks: [...membershipChecks] },
        async () => {
          await expect(
            authorizeGitHubInstallationBinding(authoritySettings(), {
              code: "fresh-code",
              installationId: 42,
            }),
          ).rejects.toMatchObject({ reason });
        },
      );
    },
  );

  test.each([
    ["non-owner repository administrator", "member", "active"],
    ["ordinary collaborator", "member", "active"],
    ["GitHub App Manager without organization ownership", "member", "active"],
    ["stale organization owner", "admin", "pending"],
  ])(
    "denies %s without inferring authority from repository access",
    async (_label, role, state) => {
      await withAuthorityGitHub(
        { accountType: "Organization", membershipRole: role, membershipState: state },
        async () => {
          await expect(
            authorizeGitHubInstallationBinding(authoritySettings(), {
              code: "fresh-code",
              installationId: 42,
            }),
          ).rejects.toMatchObject({ reason: "authority_denied" });
        },
      );
    },
  );

  test("fails closed when GitHub policy or token permissions hide owner membership", async () => {
    await withAuthorityGitHub({ accountType: "Organization", membershipStatus: 403 }, async () => {
      await expect(
        authorizeGitHubInstallationBinding(authoritySettings(), {
          code: "fresh-code",
          installationId: 42,
        }),
      ).rejects.toMatchObject({ reason: "authority_unavailable", status: 403 });
    });
  });

  test.each([
    ["suspended", { suspended: true }, "installation_suspended"],
    ["deleted", { deleted: true }, "installation_missing"],
    ["empty", { repositories: [] }, "repository_access_empty"],
  ])("fails closed for %s installations", async (_label, patch, reason) => {
    await withAuthorityGitHub(patch, async () => {
      await expect(
        authorizeGitHubInstallationBinding(authoritySettings(), {
          code: "fresh-code",
          installationId: 42,
        }),
      ).rejects.toMatchObject({ reason });
    });
  });

  test("normalizes GitHub App RSA private keys to PKCS#8 for JWT signing", () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pkcs1 = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const normalized = normalizeGitHubAppPrivateKey(pkcs1.replace(/\n/g, "\\n"));
    expect(normalized).toStartWith(pkcs8PrivateKeyHeader);
    expect(normalized).toContain(pkcs8PrivateKeyFooter);
  });

  test("returns GitHub's installation-token expiry for host-managed renewal", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ token: "ghs_test", expires_at: "2026-07-14T11:00:00Z" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    try {
      const result = await createGitHubAppInstallationTokenWithExpiry(
        {
          githubAppId: "12345",
          githubClientId: "client",
          githubClientSecret: "secret",
          githubAppSlug: "opengeni",
          githubAppPrivateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        } as any,
        { installationId: 123, repositoryIds: [456] },
      );
      expect(result).toEqual({ token: "ghs_test", expiresAt: "2026-07-14T11:00:00Z" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a refused webhook redelivery names its error kind and HTTP status", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const settings = {
      githubAppId: "98765",
      githubAppPrivateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    };
    const refusing = (async () =>
      new Response(JSON.stringify({ message: "Validation Failed" }), {
        status: 422,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    await expect(
      redeliverGitHubAppWebhookDelivery(settings as any, "42", refusing),
    ).rejects.toMatchObject({ name: "GitHubAppApiError", status: 422 });
  });

  test("webhook delivery attempt ids past 2^53 stay exact from listing to redelivery", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const settings = {
      githubAppId: "98765",
      githubAppPrivateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    };
    // GitHub's body as sent: bare integers a JavaScript number rounds.
    const body = `[{"id":3859604931728113737,"guid":"0b1c","delivered_at":"2026-12-14T17:15:00Z",
      "redelivery":false,"duration":0.31,"status":"Bad Gateway","status_code":502,
      "event":"push","action":null,"installation_id":12345,"repository_id":67890,
      "throttled_at":null},
      {"id" : 3859604931728113001 ,"guid":"\\"id\\": 1","delivered_at":"2026-12-14T17:14:00Z",
      "redelivery":true,"status_code":200,"event":"push"}]`;
    const requested: string[] = [];
    const github = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      requested.push(`${init?.method ?? "GET"} ${url.pathname}`);
      return url.pathname === "/app/hook/deliveries"
        ? new Response(body, { status: 200, headers: { "Content-Type": "application/json" } })
        : new Response(null, { status: 202 });
    }) as unknown as typeof fetch;
    const page = await listGitHubAppWebhookDeliveries(settings as any, {}, github);
    expect(page.attempts.map((attempt) => [attempt.attemptId, attempt.guid])).toEqual([
      ["3859604931728113737", "0b1c"],
      ["3859604931728113001", '"id": 1'],
    ]);
    // The deprecated number field stays a number for existing callers.
    expect(typeof page.attempts[0]!.id).toBe("number");
    await redeliverGitHubAppWebhookDelivery(settings as any, page.attempts[0]!.attemptId, github);
    expect(requested.at(-1)).toBe("POST /app/hook/deliveries/3859604931728113737/attempts");
    await redeliverGitHubAppWebhookDelivery(settings as any, 42, github);
    expect(requested.at(-1)).toBe("POST /app/hook/deliveries/42/attempts");
    await expect(
      redeliverGitHubAppWebhookDelivery(settings as any, "1e21", github),
    ).rejects.toMatchObject({ name: "GitHubAppApiError" });
    await expect(
      redeliverGitHubAppWebhookDelivery(settings as any, Number("3859604931728113737"), github),
    ).rejects.toMatchObject({ name: "GitHubAppApiError" });
    expect(requested.at(-1)).toBe("POST /app/hook/deliveries/42/attempts");
    // An attempt built without `attemptId`, as before it existed, still type-checks.
    const built: GitHubAppWebhookDeliveryAttempt = {
      id: 42,
      guid: "0b1d",
      deliveredAt: new Date(),
      redelivery: false,
      statusCode: 502,
      event: "push",
    };
    await redeliverGitHubAppWebhookDelivery(settings as any, built.attemptId ?? built.id, github);
    expect(requested.at(-1)).toBe("POST /app/hook/deliveries/42/attempts");
  });

  test("keeps platform-App configuration strict while allowing a separate signing-only App", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const signingSettings = {
      githubAppId: "98765",
      githubAppPrivateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    };
    await expect(
      createGitHubAppInstallationTokenWithExpiry(signingSettings as any, {
        installationId: 123,
        repositoryIds: [456],
      }),
    ).rejects.toMatchObject({
      missing: expect.arrayContaining([
        "OPENGENI_GITHUB_CLIENT_ID",
        "OPENGENI_GITHUB_CLIENT_SECRET",
        "OPENGENI_GITHUB_APP_SLUG",
      ]),
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json(
        { token: "ghs_scoped", expires_at: "2026-07-14T11:00:00Z" },
        { status: 201 },
      )) as typeof fetch;
    try {
      await expect(
        createGitHubAppInstallationTokenWithSigningSettings(signingSettings, {
          installationId: 123,
          repositoryIds: [456],
        }),
      ).resolves.toEqual({ token: "ghs_scoped", expiresAt: "2026-07-14T11:00:00Z" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("narrows an installation token to the requested permissions", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

    let tokenRequest: Record<string, unknown> | null = null;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_input, init) => {
      tokenRequest = JSON.parse(String(init?.body));
      return Response.json(
        { token: "ghs_narrow", expires_at: "2026-08-26T12:00:00Z" },
        { status: 201 },
      );
    }) as typeof fetch;
    try {
      await createGitHubAppInstallationTokenWithSigningSettings(
        {
          githubAppId: "98765",
          githubAppPrivateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        },
        {
          installationId: 123,
          repositoryIds: [456],
          permissions: { contents: "read", pull_requests: "write" },
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(tokenRequest).toEqual({
      repository_ids: [456],
      permissions: { contents: "read", pull_requests: "write" },
    });
  });

  test("refuses every unscoped or ambiguous exported installation-token mint", async () => {
    await expect(
      createGitHubAppInstallationTokenWithExpiry(authoritySettings(), {
        installationId: 123,
      } as { installationId: number; repositoryIds: number[] }),
    ).rejects.toThrow("explicit, unique repository allowlist");
    for (const repositoryIds of [[], [456, 456], [0], [Number.MAX_SAFE_INTEGER + 1]]) {
      await expect(
        createGitHubAppInstallationTokenWithExpiry(authoritySettings(), {
          installationId: 123,
          repositoryIds,
        }),
      ).rejects.toThrow("explicit, unique repository allowlist");
    }
  });
});

describe("personal GitHub Git broker bearer", () => {
  const baseClaims = () => {
    const authority = {
      version: 1 as const,
      accountId: "account-1",
      workspaceId: "workspace-1",
      sessionId: "session-1",
      rootSessionId: "root-1",
      turnId: "turn-1",
      attemptId: "attempt-1",
      executionGeneration: 2,
      originWorkspaceId: "origin-workspace-1",
      connectionId: "connection-1",
      connectionAuthorityGeneration: 3,
      ownerSubjectId: "subject-1",
      credentialBindingId: "binding-1",
      selectionGeneration: 4,
    };
    const repository = {
      repositoryId: "1234",
      fullName: "open-geni/private-repo",
      canonicalUrl: "https://github.com/open-geni/private-repo",
      ref: "main",
      access: "write" as const,
      selectionGeneration: 4,
    };
    const claims = {
      ...authority,
      nonce: "renewal-nonce-a",
      issuedAt: 1_000,
      expiresAt: 1_300,
    };
    return {
      claims,
      routeId: personalGitHubGitBrokerRouteId("broker-secret", {
        ...authority,
        repository,
      }),
    };
  };

  test("encrypts exact authority and rejects tampering, wrong secrets, and expiry", () => {
    const { claims } = baseClaims();
    const token = sealPersonalGitHubGitBrokerClaims("broker-secret", claims);
    expect(token).not.toContain(claims.connectionId);
    expect(token.length).toBeLessThan(2_048);
    expect(openPersonalGitHubGitBrokerClaims("broker-secret", token, 1_001)).toEqual(claims);
    expect(openPersonalGitHubGitBrokerClaims("wrong-secret", token, 1_001)).toBeNull();
    expect(openPersonalGitHubGitBrokerClaims("broker-secret", `${token}x`, 1_001)).toBeNull();
    expect(openPersonalGitHubGitBrokerClaims("broker-secret", token, 1_300)).toBeNull();
  });

  test("keeps broker routes stable across bearer renewal and fences authority changes", () => {
    const first = baseClaims();
    const renewed = {
      claims: { ...first.claims, nonce: "renewal-nonce-b", issuedAt: 1_100, expiresAt: 1_400 },
      routeId: first.routeId,
    };
    expect(renewed.routeId).toBe(first.routeId);
    const changedAttemptRoute = personalGitHubGitBrokerRouteId("broker-secret", {
      ...first.claims,
      attemptId: "attempt-2",
      repository: {
        repositoryId: "1234",
        fullName: "open-geni/private-repo",
        canonicalUrl: "https://github.com/open-geni/private-repo",
        ref: "main",
        access: "write",
        selectionGeneration: 4,
      },
    });
    expect(changedAttemptRoute).not.toBe(first.routeId);
  });
});

function authoritySettings() {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    githubAppId: "12345",
    githubClientId: "client-id",
    githubClientSecret: "client-secret",
    githubAppSlug: "opengeni",
    githubAppPrivateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  } as any;
}

async function withAuthorityGitHub(
  input: {
    accountType?: "User" | "Organization";
    accountId?: number;
    actorId?: number;
    membershipRole?: string;
    membershipState?: string;
    membershipStatus?: number;
    membershipChecks?: Array<{ role?: string; state?: string; status?: number }>;
    suspended?: boolean;
    deleted?: boolean;
    repositories?: Array<Record<string, unknown>>;
  },
  run: (requests: string[]) => Promise<void>,
): Promise<void> {
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  let membershipCheck = 0;
  const accountId = input.accountId ?? 700;
  const accountType = input.accountType ?? "Organization";
  const account = { id: accountId, login: "acme", type: accountType };
  globalThis.fetch = (async (request: RequestInfo | URL) => {
    const url = String(request);
    requests.push(url);
    if (url === "https://github.com/login/oauth/access_token") {
      return Response.json({ access_token: "user-access" });
    }
    if (url === "https://api.github.com/user") {
      return Response.json({ id: input.actorId ?? 900, login: "actor" });
    }
    if (url.startsWith("https://api.github.com/user/installations?")) {
      return Response.json({
        installations: [{ id: 42, account, suspended_at: input.suspended ? "now" : null }],
      });
    }
    if (url.startsWith("https://api.github.com/app/installations?")) {
      return Response.json(
        input.deleted ? [] : [{ id: 42, account, suspended_at: input.suspended ? "now" : null }],
      );
    }
    if (url === "https://api.github.com/user/memberships/orgs/acme") {
      const current = input.membershipChecks?.[membershipCheck++];
      const status = current?.status ?? input.membershipStatus;
      if (status) {
        return Response.json({ message: "membership unavailable" }, { status });
      }
      return Response.json({
        role: current?.role ?? input.membershipRole ?? "admin",
        state: current?.state ?? input.membershipState ?? "active",
        organization: { id: accountId, login: "acme" },
      });
    }
    if (url === "https://api.github.com/app/installations/42/access_tokens") {
      return Response.json({ token: "installation-access", expires_at: "2026-07-28T10:00:00Z" });
    }
    if (url.startsWith("https://api.github.com/installation/repositories?")) {
      return Response.json({
        repositories: input.repositories ?? [
          { id: 1001, full_name: "acme/repo", name: "repo", default_branch: "main" },
        ],
      });
    }
    return Response.json({ message: `unexpected request ${url}` }, { status: 500 });
  }) as typeof fetch;
  try {
    await run(requests);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

describe("GitHub App installation repository lookup", () => {
  const signingSettings = () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    return {
      githubAppId: "12345",
      githubClientId: "client",
      githubClientSecret: "secret",
      githubAppSlug: "opengeni",
      githubAppPrivateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    } as any;
  };

  test("mints one server-side installation token per installation and resolves repositories by name", async () => {
    const requests: Array<{
      method: string;
      url: string;
      authorization: string | null;
      body: string | null;
    }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}));
      requests.push({
        method: init?.method ?? "GET",
        url,
        authorization: headers.get("authorization"),
        body: typeof init?.body === "string" ? init.body : null,
      });
      if (url.endsWith("/app/installations/123/access_tokens")) {
        return Response.json(
          { token: "ghs_lookup", expires_at: "2026-07-14T11:00:00Z" },
          { status: 201 },
        );
      }
      if (url.endsWith("/repos/acme/app")) {
        return Response.json({
          id: 456,
          full_name: "acme/app",
          name: "app",
          private: false,
          html_url: "https://github.com/acme/app",
          clone_url: "https://github.com/acme/app.git",
          default_branch: "main",
          owner: { login: "acme", type: "Organization" },
        });
      }
      if (url.endsWith("/repos/acme/missing")) {
        return Response.json({ message: "Not Found" }, { status: 404 });
      }
      return Response.json({ message: "Forbidden" }, { status: 403 });
    }) as typeof fetch;
    try {
      const lookup = createGitHubAppInstallationRepositoryLookup(signingSettings());
      await expect(
        lookup({ installationId: 123, owner: "acme", name: "app" }),
      ).resolves.toMatchObject({ id: 456, installationId: 123, fullName: "acme/app" });
      await expect(
        lookup({ installationId: 123, owner: "acme", name: "missing" }),
      ).resolves.toBeNull();
      await expect(
        lookup({ installationId: 123, owner: "acme", name: "forbidden" }),
      ).rejects.toThrow("GitHub API 403");
      // Path-shaped names never reach GitHub.
      await expect(
        lookup({ installationId: 123, owner: "acme", name: "../app" }),
      ).resolves.toBeNull();
      const mints = requests.filter((request) => request.method === "POST");
      expect(mints).toHaveLength(1);
      // The lookup token is metadata-read only and never repository-scoped; it
      // exists to read one repository id and is never sent to a sandbox.
      expect(JSON.parse(mints[0]!.body ?? "{}")).toEqual({ permissions: { metadata: "read" } });
      expect(
        requests
          .filter((request) => request.method === "GET")
          .map((request) => request.authorization),
      ).toEqual(["Bearer ghs_lookup", "Bearer ghs_lookup", "Bearer ghs_lookup"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("reports archived and size only when GitHub reported them", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/app/installations/123/access_tokens")) {
        return Response.json(
          { token: "ghs_lookup", expires_at: "2026-07-14T11:00:00Z" },
          { status: 201 },
        );
      }
      const base = {
        private: true,
        default_branch: "main",
        owner: { login: "acme", type: "Organization" },
      };
      if (url.endsWith("/repos/acme/empty")) {
        return Response.json({
          ...base,
          id: 1,
          full_name: "acme/empty",
          name: "empty",
          archived: true,
          size: 0,
        });
      }
      if (url.endsWith("/repos/acme/bare")) {
        return Response.json({ ...base, id: 2, full_name: "acme/bare", name: "bare" });
      }
      return Response.json({ message: "Not Found" }, { status: 404 });
    }) as typeof fetch;
    try {
      const lookup = createGitHubAppInstallationRepositoryLookup(signingSettings());
      await expect(
        lookup({ installationId: 123, owner: "acme", name: "empty" }),
      ).resolves.toMatchObject({ archived: true, sizeKb: 0 });
      const bare = await lookup({ installationId: 123, owner: "acme", name: "bare" });
      expect(bare).not.toHaveProperty("archived");
      expect(bare).not.toHaveProperty("sizeKb");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("lists a bounded branch page with one exact repository-scoped token", async () => {
    const requests: Array<{
      method: string;
      url: string;
      authorization: string | null;
      body: string | null;
      redirect: RequestRedirect | undefined;
    }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}));
      requests.push({
        method: init?.method ?? "GET",
        url,
        authorization: headers.get("authorization"),
        body: typeof init?.body === "string" ? init.body : null,
        redirect: init?.redirect,
      });
      if (url.endsWith("/app/installations/123/access_tokens")) {
        return Response.json(
          { token: "ghs_branches", expires_at: "2026-09-01T13:00:00Z" },
          { status: 201 },
        );
      }
      if (url.endsWith("/repositories/456")) {
        return Response.json({
          id: 456,
          full_name: "acme/app",
          default_branch: "main",
        });
      }
      if (url.startsWith("https://api.github.com/repos/acme/app/branches?")) {
        return Response.json([{ name: "feature/picker" }, { name: "main" }]);
      }
      return Response.json({ message: "unexpected request" }, { status: 500 });
    }) as typeof fetch;
    try {
      await expect(
        listGitHubAppRepositoryBranches(signingSettings(), {
          installationId: 123,
          repositoryId: 456,
          page: 2,
          limit: 2,
        }),
      ).resolves.toEqual({
        installationId: 123,
        repositoryId: 456,
        defaultBranch: "main",
        branches: ["feature/picker", "main"],
        nextPage: 3,
      });
      expect(JSON.parse(requests[0]!.body ?? "{}")).toEqual({
        repository_ids: [456],
        permissions: { contents: "read", metadata: "read" },
      });
      expect(requests.slice(1).map((request) => request.authorization)).toEqual([
        "Bearer ghs_branches",
        "Bearer ghs_branches",
      ]);
      expect(requests.every((request) => request.redirect === "manual")).toBe(true);
      const branchUrl = new URL(requests[2]!.url);
      expect(branchUrl.searchParams.get("page")).toBe("2");
      expect(branchUrl.searchParams.get("per_page")).toBe("2");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("finds the longest candidate that is a branch, by name, with one scoped token", async () => {
    const requests: Array<{ url: string; authorization: string | null; body: string | null }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const headers = new Headers(init?.headers ?? {});
      requests.push({
        url,
        authorization: headers.get("authorization"),
        body: typeof init?.body === "string" ? init.body : null,
      });
      if (url.endsWith("/app/installations/123/access_tokens")) {
        return Response.json(
          { token: "ghs_branch", expires_at: "2026-09-01T13:00:00Z" },
          { status: 201 },
        );
      }
      if (url.endsWith("/repositories/456")) {
        return Response.json({ id: 456, full_name: "acme/app", default_branch: "main" });
      }
      const branch = url.startsWith("https://api.github.com/repos/acme/app/branches/")
        ? decodeURIComponent(url.slice("https://api.github.com/repos/acme/app/branches/".length))
        : null;
      if (branch === "release" || branch === "release/2026") return Response.json({ name: branch });
      if (branch !== null) return Response.json({ message: "Branch not found" }, { status: 404 });
      return Response.json({ message: "unexpected request" }, { status: 500 });
    }) as typeof fetch;
    try {
      const find = (candidates: string[]) =>
        findGitHubAppRepositoryBranch(signingSettings(), {
          installationId: 123,
          repositoryId: 456,
          candidates,
        });
      await expect(find(["release", "release/2026", "release/2026/docs"])).resolves.toBe(
        "release/2026",
      );
      await expect(find(["nope", "nope/src"])).resolves.toBeNull();
      expect(JSON.parse(requests[0]!.body ?? "{}")).toEqual({
        repository_ids: [456],
        permissions: { contents: "read", metadata: "read" },
      });
      expect(
        requests
          .filter((request) => !request.url.includes("/access_tokens"))
          .every((request) => request.authorization === "Bearer ghs_branch"),
      ).toBe(true);
      // Each part of a branch name is encoded on its own; the slash stays.
      expect(requests.some((request) => request.url.endsWith("/branches/release/2026"))).toBe(true);
      await expect(find([])).rejects.toThrow("bounded exact repository input");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // Regression (round-2 review): a send that stopped waiting left up to 20
  // branch lookups running against GitHub.
  test("the caller's signal stops the branch lookups' GitHub requests", async () => {
    const originalFetch = globalThis.fetch;
    const branchSignals: AbortSignal[] = [];
    const abort = new AbortController();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/app/installations/123/access_tokens")) {
        return Response.json(
          { token: "ghs_branch", expires_at: "2026-09-01T13:00:00Z" },
          { status: 201 },
        );
      }
      if (url.endsWith("/repositories/456")) {
        return Response.json({ id: 456, full_name: "acme/app", default_branch: "main" });
      }
      // A branch request that only ends when its signal does.
      const signal = init?.signal;
      if (!signal) throw new Error("branch request without a signal");
      branchSignals.push(signal);
      if (branchSignals.length === 2) abort.abort();
      return await new Promise<Response>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }) as typeof fetch;
    try {
      await expect(
        findGitHubAppRepositoryBranch(signingSettings(), {
          installationId: 123,
          repositoryId: 456,
          candidates: ["release", "release/2026"],
          signal: abort.signal,
        }),
      ).rejects.toThrow("GitHub repository branch request failed");
      expect(branchSignals).toHaveLength(2);
      expect(branchSignals.every((signal) => signal.aborted)).toBe(true);
      // Already stopped: no GitHub request at all.
      const before = branchSignals.length;
      await expect(
        findGitHubAppRepositoryBranch(signingSettings(), {
          installationId: 123,
          repositoryId: 456,
          candidates: ["release"],
          signal: abort.signal,
        }),
      ).rejects.toThrow("stopped");
      expect(branchSignals).toHaveLength(before);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // Regression (workspace review): a send that stopped waiting left the
  // lookup's token mint running against GitHub.
  test("the caller's signal stops the lookup's token mint too", async () => {
    const originalFetch = globalThis.fetch;
    const abort = new AbortController();
    let mintSignal: AbortSignal | undefined;
    let other = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.endsWith("/app/installations/123/access_tokens")) {
        other += 1;
        return Response.json({ message: "unexpected request" }, { status: 500 });
      }
      // A mint that only ends when its signal does, stopped while in flight.
      const signal = init?.signal ?? undefined;
      if (!signal) throw new Error("mint request without a signal");
      mintSignal = signal;
      queueMicrotask(() => abort.abort());
      return await new Promise<Response>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }) as typeof fetch;
    try {
      await expect(
        findGitHubAppRepositoryBranch(signingSettings(), {
          installationId: 123,
          repositoryId: 456,
          candidates: ["release"],
          signal: abort.signal,
        }),
      ).rejects.toBeDefined();
      expect(mintSignal?.aborted).toBe(true);
      expect(other).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // Regression (round-3 review): a `/tree/a/../../../../user` link resolved
  // to another GitHub API path, which received the installation token.
  test("a candidate git does not accept as a branch never reaches a request", async () => {
    const originalFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      urls.push(url);
      if (url.endsWith("/app/installations/123/access_tokens")) {
        return Response.json(
          { token: "ghs_branch", expires_at: "2026-09-01T13:00:00Z" },
          { status: 201 },
        );
      }
      if (url.endsWith("/repositories/456")) {
        return Response.json({ id: 456, full_name: "acme/app", default_branch: "main" });
      }
      if (url === "https://api.github.com/repos/acme/app/branches/a")
        return Response.json({ name: "a" });
      return Response.json({ message: "Not Found" }, { status: 404 });
    }) as typeof fetch;
    try {
      const find = (candidates: string[]) =>
        findGitHubAppRepositoryBranch(signingSettings(), {
          installationId: 123,
          repositoryId: 456,
          candidates,
        });
      await expect(find(["a", "a/../../../../user", "a/./b", "a/.hidden"])).resolves.toBe("a");
      // A control character in one candidate skips only that one.
      await expect(find(["a", "a/docs\n", "", "a\u0000"])).resolves.toBe("a");
      // Only invalid names: no token is minted and nothing is requested.
      const before = urls.length;
      await expect(find(["..", "a/..", "x.lock", "a/b.lock/c"])).resolves.toBeNull();
      expect(urls).toHaveLength(before);
      for (const url of urls) expect(new URL(url).pathname).not.toMatch(/^\/users?(\/|$)/);
      expect(urls.filter((url) => url.includes("/branches/"))).toEqual([
        "https://api.github.com/repos/acme/app/branches/a",
        "https://api.github.com/repos/acme/app/branches/a",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("git branch names", () => {
    for (const name of ["main", "release/2026", "feature/a.b", "v1.2", "jdoe_acme/fix"])
      expect(isGitBranchName(name)).toBe(true);
    for (const name of [
      ".",
      "..",
      "a/../b",
      "a/./b",
      ".hidden",
      "a/.hidden",
      "a..b",
      "x.lock",
      "a/b.lock/c",
      "a//b",
      "/a",
      "a/",
      "a.",
      "@",
      "a@{1}",
      "a b",
      "a:b",
      "a\\b",
      "-a",
    ])
      expect(isGitBranchName(name)).toBe(false);
  });

  test("bounds branch-provider error bodies before surfacing a stable failure", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/app/installations/123/access_tokens")) {
        return Response.json(
          { token: "ghs_branches", expires_at: "2026-09-01T13:00:00Z" },
          { status: 201 },
        );
      }
      if (url.endsWith("/repositories/456")) {
        return new Response("provider detail ".repeat(8_000), { status: 502 });
      }
      return Response.json({ message: "unexpected request" }, { status: 500 });
    }) as typeof fetch;
    try {
      await expect(
        listGitHubAppRepositoryBranches(signingSettings(), {
          installationId: 123,
          repositoryId: 456,
          page: 1,
          limit: 100,
        }),
      ).rejects.toMatchObject({ message: "GitHub API 502", status: 502 });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("bounds the branch flow's installation-token success body", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/app/installations/123/access_tokens")) {
        return Response.json({
          token: "ghs_branches",
          padding: "x".repeat(70 * 1024),
        });
      }
      return Response.json({ message: "unexpected request" }, { status: 500 });
    }) as typeof fetch;
    try {
      await expect(
        listGitHubAppRepositoryBranches(signingSettings(), {
          installationId: 123,
          repositoryId: 456,
          page: 1,
          limit: 100,
        }),
      ).rejects.toThrow("GitHub returned an invalid installation token payload");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("verifies an exact public repository and arbitrary GitHub ref anonymously", async () => {
    const requests: Array<{
      url: string;
      authorization: string | null;
      redirect?: RequestRedirect;
    }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      requests.push({
        url,
        authorization: new Headers(init?.headers).get("authorization"),
        redirect: init?.redirect,
      });
      if (url.endsWith("/repos/Cloudgeni-ai/opengeni")) {
        return Response.json({
          id: 123,
          full_name: "Cloudgeni-ai/opengeni",
          private: false,
          default_branch: "main",
        });
      }
      if (url.endsWith("/commits/refs%2Ftags%2Fv1.0.0%5E%7Bcommit%7D")) {
        return Response.json({ sha: "a".repeat(40) });
      }
      return Response.json({ message: "not found" }, { status: 404 });
    }) as typeof fetch;
    await expect(
      verifyPublicGitHubRepositoryRef(
        {
          repository: {
            owner: "Cloudgeni-ai",
            name: "opengeni",
            fullName: "Cloudgeni-ai/opengeni",
            canonicalUrl: "https://github.com/Cloudgeni-ai/opengeni",
            cloneUrl: "https://github.com/Cloudgeni-ai/opengeni.git",
          },
          ref: "refs/tags/v1.0.0^{commit}",
        },
        fetchImpl,
      ),
    ).resolves.toEqual({
      owner: "Cloudgeni-ai",
      name: "opengeni",
      fullName: "Cloudgeni-ai/opengeni",
      canonicalUrl: "https://github.com/Cloudgeni-ai/opengeni",
      cloneUrl: "https://github.com/Cloudgeni-ai/opengeni.git",
      defaultBranch: "main",
      ref: "refs/tags/v1.0.0^{commit}",
      commitSha: "a".repeat(40),
    });
    expect(requests).toHaveLength(2);
    expect(requests.every((request) => request.authorization === null)).toBe(true);
    expect(requests.every((request) => request.redirect === "manual")).toBe(true);
  });

  test("fails closed for private, missing-ref, redirected, or oversized public GitHub responses", async () => {
    const repository = {
      owner: "acme",
      name: "app",
      fullName: "acme/app",
      canonicalUrl: "https://github.com/acme/app",
      cloneUrl: "https://github.com/acme/app.git",
    };
    await expect(
      verifyPublicGitHubRepositoryRef({ repository, ref: "main" }, (async () =>
        Response.json({ message: "not found" }, { status: 404 })) as typeof fetch),
    ).rejects.toMatchObject({ code: "unavailable" });
    await expect(
      verifyPublicGitHubRepositoryRef(
        { repository, ref: "main" },
        (async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://evil.test" },
          })) as typeof fetch,
      ),
    ).rejects.toMatchObject({ code: "provider_unavailable" });
    await expect(
      verifyPublicGitHubRepositoryRef(
        { repository, ref: "main" },
        (async () => new Response("x".repeat(140 * 1024))) as typeof fetch,
      ),
    ).rejects.toMatchObject({ code: "provider_unavailable" });
  });

  test("refuses to build a lookup without GitHub App credentials", () => {
    expect(() => createGitHubAppInstallationRepositoryLookup({ githubAppId: "1" } as any)).toThrow(
      "GitHub App is not configured",
    );
  });
});

describe("findInaccessibleGitHubAppInstallationRepositories", () => {
  async function withTokenMint(
    respond: (
      repositoryIds: number[],
    ) => { status: number; body?: unknown } | Promise<{ status: number; body?: unknown }>,
    run: (bodies: number[][]) => Promise<void>,
  ): Promise<void> {
    const originalFetch = globalThis.fetch;
    const bodies: number[][] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.endsWith("/app/installations/77/access_tokens")) {
        throw new Error(`unexpected request ${url}`);
      }
      const body = JSON.parse(String(init?.body)) as {
        repository_ids: number[];
        permissions: Record<string, string>;
      };
      // Only a metadata-read probe token; never contents or write access.
      expect(body.permissions).toEqual({ metadata: "read" });
      bodies.push(body.repository_ids);
      const { status, body: payload } = await respond(body.repository_ids);
      return new Response(JSON.stringify(payload ?? { message: "refused" }), { status });
    }) as typeof fetch;
    try {
      await run(bodies);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
  const ok = { status: 201, body: { token: "probe", expires_at: "2099-01-01T00:00:00Z" } };

  test("one inaccessible repository does not eagerly dispatch the entire fallback frontier", async () => {
    let active = 0,
      peak = 0;
    const ids = Array.from({ length: 128 }, (_, index) => index + 1);
    await withTokenMint(
      async (selected) => {
        if (selected.length > 1) return { status: 422 };
        peak = Math.max(peak, ++active);
        await Bun.sleep(2);
        active--;
        return selected[0] === 2 ? { status: 422 } : ok;
      },
      async () => {
        expect(
          await findInaccessibleGitHubAppInstallationRepositories(authoritySettings(), {
            installationId: 77,
            repositoryIds: ids,
          }),
        ).toEqual([2]);
        expect(active).toBe(0);
        expect(peak).toBeLessThanOrEqual(8);
      },
    );
  });

  test("cancelling a refused-list fallback stops queued probes and joins admitted requests", async () => {
    const owner = new AbortController();
    let started = 0,
      active = 0;
    await withTokenMint(
      async (ids) => {
        if (ids.length > 1) return { status: 422 };
        started++;
        active++;
        if (started === 8) owner.abort(new Error("turn paused"));
        await Bun.sleep(2);
        active--;
        return ok;
      },
      async () => {
        await expect(
          findInaccessibleGitHubAppInstallationRepositories(authoritySettings(), {
            installationId: 77,
            repositoryIds: Array.from({ length: 128 }, (_, i) => i + 1),
            signal: owner.signal,
          }),
        ).rejects.toThrow("turn paused");
        expect(started).toBeLessThanOrEqual(8);
        expect(active).toBe(0);
      },
    );
  });

  test("one scoped probe answers when every repository is still reachable", async () => {
    await withTokenMint(
      () => ok,
      async (bodies) => {
        expect(
          await findInaccessibleGitHubAppInstallationRepositories(authoritySettings(), {
            installationId: 77,
            repositoryIds: [1, 2],
          }),
        ).toEqual([]);
        expect(bodies).toEqual([[1, 2]]);
      },
    );
  });

  test("a refused list is split so only the unreachable repository is reported", async () => {
    await withTokenMint(
      (ids) => (ids.includes(2) ? { status: 422 } : ok),
      async (bodies) => {
        expect(
          await findInaccessibleGitHubAppInstallationRepositories(authoritySettings(), {
            installationId: 77,
            repositoryIds: [1, 2, 3],
          }),
        ).toEqual([2]);
        expect(bodies[0]).toEqual([1, 2, 3]);
        expect(bodies.slice(1).sort()).toEqual([[1], [2], [3]]);
      },
    );
  });

  test("a missing installation makes every repository unreachable", async () => {
    await withTokenMint(
      () => ({ status: 404 }),
      async () => {
        expect(
          await findInaccessibleGitHubAppInstallationRepositories(authoritySettings(), {
            installationId: 77,
            repositoryIds: [1, 2],
          }),
        ).toEqual([1, 2]);
      },
    );
  });

  test("an outage proves nothing about a repository and throws", async () => {
    await withTokenMint(
      () => ({ status: 503 }),
      async () => {
        await expect(
          findInaccessibleGitHubAppInstallationRepositories(authoritySettings(), {
            installationId: 77,
            repositoryIds: [1],
          }),
        ).rejects.toThrow();
      },
    );
  });
});

describe("one installation of the deployment's App", () => {
  async function withInstallations(
    installations: Record<number, { suspended?: boolean; repositories: number[] }>,
    run: (requests: string[]) => Promise<void>,
  ): Promise<void> {
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    const account = { id: 700, login: "acme", type: "Organization" };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      const single = /\/app\/installations\/(\d+)$/.exec(url);
      if (single) {
        const installation = installations[Number(single[1])];
        if (!installation) return Response.json({ message: "Not Found" }, { status: 404 });
        return Response.json({
          id: Number(single[1]),
          account,
          suspended_at: installation.suspended ? "now" : null,
        });
      }
      const mint = /\/app\/installations\/(\d+)\/access_tokens$/.exec(url);
      if (mint) {
        return Response.json(
          { token: `token-${mint[1]}`, expires_at: "2099-01-01T00:00:00Z" },
          { status: 201 },
        );
      }
      return Response.json({ message: `unexpected request ${url}` }, { status: 500 });
    }) as typeof fetch;
    try {
      await run(requests);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  test("is read by id, never by paging through every installation", async () => {
    await withInstallations(
      { 42: { repositories: [] }, 43: { suspended: true, repositories: [] } },
      async (requests) => {
        expect(await getGitHubAppInstallationSummary(authoritySettings(), 42)).toEqual({
          installationId: 42,
          accountId: 700,
          accountLogin: "acme",
          accountType: "Organization",
          suspended: false,
        });
        expect(await getGitHubAppInstallationSummary(authoritySettings(), 43)).toMatchObject({
          suspended: true,
        });
        // GitHub does not know the installation: it is gone, not an outage.
        expect(await getGitHubAppInstallationSummary(authoritySettings(), 44)).toBeNull();
        expect(requests.every((url) => !url.includes("/app/installations?"))).toBe(true);
      },
    );
  });

  test("lists a named installation's repositories with one installation token", async () => {
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    const account = { id: 700, login: "acme", type: "Organization" };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith("/app/installations/42")) {
        return Response.json({ id: 42, account, suspended_at: null });
      }
      if (url.endsWith("/app/installations/43")) {
        return Response.json({ message: "Not Found" }, { status: 404 });
      }
      if (url.endsWith("/app/installations/42/access_tokens")) {
        return Response.json(
          { token: "token-42", expires_at: "2099-01-01T00:00:00Z" },
          { status: 201 },
        );
      }
      if (url.startsWith("https://api.github.com/installation/repositories?")) {
        return Response.json({
          repositories: [
            { id: 1001, full_name: "acme/repo", name: "repo", default_branch: "main" },
          ],
        });
      }
      return Response.json({ message: `unexpected request ${url}` }, { status: 500 });
    }) as typeof fetch;
    try {
      const repositories = await listGitHubAppRepositories(authoritySettings(), {
        installationIds: [42, 43],
      });
      expect(repositories.map((repository) => [repository.installationId, repository.id])).toEqual([
        [42, 1001],
      ]);
      expect(requests.filter((url) => url.endsWith("/access_tokens"))).toHaveLength(1);
      expect(requests.every((url) => !url.includes("/app/installations?"))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("lists installations and their later pages concurrently, with the same result", async () => {
    const originalFetch = globalThis.fetch;
    const totals = new Map([
      [42, 350],
      [43, 120],
    ]);
    let inFlight = 0;
    let maxInFlight = 0;
    const pageReads: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await Bun.sleep(15);
        const installation = /^\/app\/installations\/(\d+)$/.exec(url.pathname);
        if (installation) {
          const id = Number(installation[1]);
          return Response.json({
            id,
            account: { id: 700 + id, login: `org${id}`, type: "Organization" },
            suspended_at: null,
          });
        }
        const token = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
        if (token) {
          return Response.json(
            { token: `token-${token[1]}`, expires_at: "2099-01-01T00:00:00Z" },
            { status: 201 },
          );
        }
        if (url.pathname === "/installation/repositories") {
          const auth = new Headers(init?.headers).get("authorization") ?? "";
          const id = Number(/token-(\d+)/.exec(auth)?.[1]);
          const total = totals.get(id)!;
          const page = Number(url.searchParams.get("page"));
          pageReads.push(`${id}:${page}`);
          const start = (page - 1) * 100;
          const count = Math.max(0, Math.min(100, total - start));
          return Response.json({
            total_count: total,
            repositories: Array.from({ length: count }, (_, index) => ({
              id: id * 10_000 + start + index,
              full_name: `org${id}/repo-${String(start + index).padStart(4, "0")}`,
              name: `repo-${start + index}`,
              default_branch: "main",
            })),
          });
        }
        return Response.json({ message: `unexpected request ${url}` }, { status: 500 });
      } finally {
        inFlight -= 1;
      }
    }) as typeof fetch;
    try {
      const repositories = await listGitHubAppRepositories(authoritySettings(), {
        installationIds: [42, 43],
      });
      expect(repositories).toHaveLength(470);
      expect(new Set(repositories.map((repository) => repository.id)).size).toBe(470);
      expect(repositories.map((repository) => repository.fullName)).toEqual(
        [...repositories.map((repository) => repository.fullName)].sort((a, b) =>
          a.localeCompare(b),
        ),
      );
      // Each page is read once; nothing past the last page.
      expect([...pageReads].sort()).toEqual(["42:1", "42:2", "42:3", "42:4", "43:1", "43:2"]);
      // Sequential listing never has more than one request in flight.
      expect(maxInFlight).toBeGreaterThanOrEqual(3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("listing every installation shares one cap on requests in flight", async () => {
    const originalFetch = globalThis.fetch;
    const ids = Array.from({ length: 20 }, (_, index) => 100 + index);
    let inFlight = 0;
    let maxInFlight = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await Bun.sleep(10);
        if (url.pathname === "/app/installations") {
          return Response.json(
            ids.map((id) => ({
              id,
              account: { id: 700 + id, login: `org${id}`, type: "Organization" },
              suspended_at: null,
            })),
          );
        }
        const token = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
        if (token) {
          return Response.json(
            { token: `token-${token[1]}`, expires_at: "2099-01-01T00:00:00Z" },
            { status: 201 },
          );
        }
        if (url.pathname === "/installation/repositories") {
          const auth = new Headers(init?.headers).get("authorization") ?? "";
          const id = Number(/token-(\d+)/.exec(auth)?.[1]);
          const page = Number(url.searchParams.get("page"));
          const start = (page - 1) * 100;
          const count = Math.max(0, Math.min(100, 250 - start));
          return Response.json({
            total_count: 250,
            repositories: Array.from({ length: count }, (_, index) => ({
              id: id * 10_000 + start + index,
              full_name: `org${id}/repo-${String(start + index).padStart(4, "0")}`,
              name: `repo-${start + index}`,
              default_branch: "main",
            })),
          });
        }
        return Response.json({ message: `unexpected request ${url}` }, { status: 500 });
      } finally {
        inFlight -= 1;
      }
    }) as typeof fetch;
    try {
      const repositories = await listGitHubAppRepositories(authoritySettings());
      expect(repositories).toHaveLength(20 * 250);
      expect(repositories.map((repository) => repository.fullName)).toEqual(
        ids.flatMap((id) =>
          Array.from(
            { length: 250 },
            (_, index) => `org${id}/repo-${String(index).padStart(4, "0")}`,
          ),
        ),
      );
      // 20 installations with 3 pages each, yet never more than 8 requests at once.
      expect(maxInFlight).toBeLessThanOrEqual(8);
      expect(maxInFlight).toBeGreaterThanOrEqual(3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
