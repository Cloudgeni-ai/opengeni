import { useMemo, useState } from "react";
import { Toaster } from "sonner";
import { SectionVariantProvider } from "@opengeni/react/ui/section";

import { CloudIdentitiesSettings } from "@/components/settings/cloud-identities-page";
import type { CloudIdentityCloud } from "@/lib/cloud-identities-route";

type Fixture = Record<string, unknown> & {
  id: string;
  cloud: CloudIdentityCloud;
  name: string;
  named: boolean;
  default: boolean;
  enabled: boolean;
};

/**
 * Local-only fixture for Settings > Cloud identities. `?cloud=aws|azure|gcp`
 * opens a cloud's default identity, `&identity=<id>|new` another one or a new
 * one; `&verify=fail` makes verify fail; `&paused=1` pauses Azure admin;
 * `&single=1` keeps one Azure identity. No cloud calls.
 */
export function CloudIdentitiesPreview() {
  const [params] = useState(() => new URLSearchParams(window.location.search));
  const [cloud, setCloud] = useState(params.get("cloud") as CloudIdentityCloud | null);
  const [identity, setIdentity] = useState(params.get("identity") ?? undefined);
  const workspaceId = "8c1f9a52-3b7e-4d1a-9f0e-2a6b5c4d3e21";
  const issuer =
    "https://app.opengeni.ai/v1/organizations/5f3e2a10-7c4b-4e8d-a1f2-9b8c7d6e5f40/identity";
  const timestamp = "2026-12-10T10:00:00.000Z";
  const client = useMemo(() => {
    const azure = (id: string, name: string, clientId: string, isDefault: boolean): Fixture => ({
      id,
      cloud: "azure",
      name,
      named: true,
      default: isDefault,
      tenantId: "4b2a1c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
      clientId,
      subscriptionId: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
      enabled: true,
      audience: "api://AzureADTokenExchange",
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    const aws = (id: string, name: string, role: string, isDefault: boolean): Fixture => ({
      id,
      cloud: "aws",
      name,
      named: name !== "AWS",
      default: isDefault,
      workspaceId,
      roleArn: `arn:aws:iam::123456789012:role/${role}`,
      externalId: "opengeni-0123456789abcdef0123456789abcdef",
      region: "eu-north-1",
      durationSeconds: null,
      federation: "web_identity",
      enabled: true,
      audience: "sts.amazonaws.com",
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    // `&mix=1`: AWS 2, Azure 1, Google Cloud 0.
    let identities: Fixture[] =
      params.get("mix") === "1"
        ? [
            aws(
              "a0b1c2d3-0000-4000-8000-000000000001",
              "AWS read-only",
              "opengeni-read-only",
              true,
            ),
            aws("a0b1c2d3-0000-4000-8000-000000000002", "AWS deploy", "opengeni-deploy", false),
            azure(
              "c1a2b3c4-0000-4000-8000-000000000001",
              "Azure",
              "9e8d7c6b-5a4f-4e3d-2c1b-0a9f8e7d6c5b",
              true,
            ),
          ].map((entry) => (entry.name === "Azure" ? { ...entry, named: false } : entry))
        : [
            {
              id: "a0b1c2d3-0000-4000-8000-000000000001",
              cloud: "aws",
              name: "AWS",
              named: false,
              default: true,
              workspaceId,
              roleArn: "arn:aws:iam::123456789012:role/opengeni-agent",
              externalId: "opengeni-0123456789abcdef0123456789abcdef",
              region: "eu-north-1",
              durationSeconds: null,
              federation: "web_identity",
              enabled: true,
              audience: "sts.amazonaws.com",
              createdAt: timestamp,
              updatedAt: timestamp,
            },
            azure(
              "c1a2b3c4-0000-4000-8000-000000000001",
              "Azure read-only",
              "9e8d7c6b-5a4f-4e3d-2c1b-0a9f8e7d6c5b",
              true,
            ),
            ...(params.get("single") === "1"
              ? []
              : [
                  {
                    ...azure(
                      "c1a2b3c4-0000-4000-8000-000000000002",
                      "Azure admin",
                      "2f3e4d5c-6b7a-4c8d-9e0f-1a2b3c4d5e6f",
                      false,
                    ),
                    enabled: params.get("paused") !== "1",
                  },
                ]),
          ];
    const view = () => {
      const fallback = (target: CloudIdentityCloud) => {
        const found = identities.find((entry) => entry.cloud === target && entry.default);
        if (!found) return null;
        const {
          id: _id,
          cloud: _cloud,
          name: _name,
          named: _named,
          default: _default,
          ...rest
        } = found;
        return rest;
      };
      return {
        issuer,
        jwksUri: `${issuer}/jwks.json`,
        subject: `workspace:${workspaceId}`,
        issuerReady: true,
        awsExternalIdEnabled: false,
        aws: fallback("aws"),
        azure: fallback("azure"),
        gcp: fallback("gcp"),
        identities,
      };
    };
    const cloudNames = { aws: "AWS", azure: "Azure", gcp: "Google Cloud" } as const;
    return {
      async requestJson(method: string, path: string, body?: Record<string, unknown>) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        const parts = path.split("/cloud-identities")[1]?.split("/").filter(Boolean) ?? [];
        const [target, id, action] = parts as [CloudIdentityCloud?, string?, string?];
        if (method === "GET") return view();
        if (method === "POST" && (id === "verify" || action === "verify")) {
          return params.get("verify") === "fail"
            ? {
                ok: false,
                message: `Azure refused Opengeni's token: AADSTS700213: No matching federated identity record found for presented assertion subject 'workspace:${workspaceId}'.`,
                brief:
                  "Azure refused the workspace's token (AADSTS700213). Add a federated credential with the values above.",
              }
            : { ok: true, message: null };
        }
        const { name, default: makeDefault, expectedUpdatedAt: _expected, ...fields } = body ?? {};
        if (method === "POST" && target) {
          const newId = crypto.randomUUID();
          const first = !identities.some((entry) => entry.cloud === target);
          if (makeDefault) {
            identities = identities.map((entry) =>
              entry.cloud === target ? { ...entry, default: false } : entry,
            );
          }
          identities = [
            ...identities,
            {
              ...fields,
              id: newId,
              cloud: target,
              name: (name as string | undefined) || cloudNames[target],
              named: Boolean(name),
              default: first || makeDefault === true,
              enabled: true,
              audience: target === "azure" ? "api://AzureADTokenExchange" : "sts.amazonaws.com",
              createdAt: timestamp,
              updatedAt: timestamp,
            },
          ];
          return { ...view(), identityId: newId };
        }
        if (method === "PUT" && target && id) {
          identities = identities.map((entry) => {
            if (entry.cloud !== target) return entry;
            if (entry.id !== id) return makeDefault ? { ...entry, default: false } : entry;
            return {
              ...entry,
              ...fields,
              ...(name !== undefined
                ? { name: (name as string | null) || cloudNames[target], named: Boolean(name) }
                : {}),
              ...(makeDefault ? { default: true } : {}),
            };
          });
          return view();
        }
        if (method === "DELETE" && target && id) {
          identities = identities.filter((entry) => entry.id !== id);
          return null;
        }
        return null;
      },
    };
  }, [issuer, params, workspaceId]);
  return (
    <div className="mx-auto w-full max-w-[960px] px-8 py-8 max-sm:px-4">
      {cloud ? null : (
        <header className="mb-6">
          {/* The settings shell's header, as Settings > Cloud identities shows it. */}
          <h1 className="m-0 text-xl leading-7 font-semibold text-fg">Cloud identities</h1>
          <p className="m-0 mt-1 text-sm text-fg-muted">
            Agents in Platform work in your AWS, Azure and Google Cloud accounts as these
            identities, with no keys stored.
          </p>
        </header>
      )}
      {/* The settings shell groups its sections the same way. */}
      <SectionVariantProvider variant="group">
        <CloudIdentitiesSettings
          client={client as never}
          workspaceId={workspaceId}
          cloud={cloud ?? undefined}
          identity={identity}
          onOpen={(next, nextIdentity) => {
            setCloud(next ?? null);
            setIdentity(nextIdentity);
          }}
        />
      </SectionVariantProvider>
      <Toaster />
    </div>
  );
}
